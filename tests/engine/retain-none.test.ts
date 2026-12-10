import assert from "node:assert/strict";
import { test } from "node:test";
import { legalCuts, mainPlanningEstimate, maintain, type MaintenanceInput, type ModelRequest } from "../../src/engine/index.js";
import { maintenanceCalibrationRecord } from "../../src/engine/calibration.js";
import { extractionContext } from "../../src/engine/request.js";
import { answer, assistant, input, noChange, sourceRecords, tool, user } from "./fixtures.js";

const toolCall = () => assistant("call", [{ type: "toolCall", id: "x", name: "read", arguments: {} }]);
const memoryPatch = { ...noChange, add: [{ key: "paused", text: "Resume verification against protocol version 3." }],
  priority: ["paused"], required: ["paused"] };

async function flushInput(): Promise<MaintenanceInput> {
  const value = await input();
  value.retention = "none";
  return value;
}

test("retain-none admits a single visible entry with empty kept eligibility and forecasts F + M", async () => {
  const value = await flushInput();
  value.active = [user("only", "An enduring constraint")];
  value.eligibleKeptEntryIds = [];
  value.eligibleUsageEntryIds = [];
  value.config.main.extraInputTokens = 321;
  assert.deepEqual(legalCuts(value.active), []);
  const result = await maintain(value, async request => {
    assert.deepEqual(sourceRecords(request.context).map(({ region, entryId }) => [region, entryId]), [["B", "only"]]);
    assert.match(request.context.systemPrompt!, /All active history is retiring in B and K is empty \(0 conversation messages remain in main context after commit\)/);
    assert.match(request.context.systemPrompt!, /Enduring session state, active or paused obligations, decisive constraints, and recovery pointers needed after commit must be self-contained in M/);
    assert(!request.context.systemPrompt!.includes("/nunc flush"), "programmatic retain-none does not get the CLI supplement");
    return answer({ ...memoryPatch, add: [{ key: "paused", text: "Preserve the session constraint." }] }, request.model);
  });
  assert(result.ok, result.ok ? "" : result.message);
  assert.equal(result.observations.retention, "none");
  assert.equal(result.observations.requests, 1);
  assert.equal(result.candidate.firstKeptEntryId, null);
  assert.deepEqual(result.candidate.kept, []);
  assert.deepEqual(result.candidate.retiredEntryIds, ["only"]);
  assert.deepEqual(result.candidate.memory.slots.map(slot => slot.text), ["Preserve the session constraint."]);
  assert.deepEqual(result.observations.required, { declared: ["paused"], retainedSlotIds: ["s1"], failed: false });
  const a = result.observations.accounting;
  assert(a?.planning);
  assert.equal(a.keepTarget, 0);
  assert.equal(a.keptTokens, 0);
  assert.equal(a.planning.kept.tokens, 0);
  const after = mainPlanningEstimate(value.fixed, result.candidate.memory.slots, [], value.model, value.config.imageTokens, 321);
  assert.deepEqual(a.planning.after, after);
  assert.equal(a.mainAfterTokens, after.tokens);
  assert.equal(a.growthTokens, a.effectiveTrigger - after.tokens);
  assert(!Object.hasOwn(a, "suggestedReserveTokens"));
  assert(result.observations.maintenanceCalibration, "absence of a checkpoint record must not discard response usage");
  assert.equal(maintenanceCalibrationRecord(value, result), undefined);

  delete value.retention;
  const rolling = await maintain(value, async () => assert.fail("rolling still needs an interior cut"));
  assert(!rolling.ok);
  assert.equal(rolling.code, "CAPACITY");
  assert.equal(rolling.observations.retention, "rolling");
  assert.equal(rolling.observations.requests, 0);
});

test("retain-none validates the entire active window and both eligibility scopes before dispatch", async t => {
  const reject = async (configure: (value: MaintenanceInput) => void, code: "CONFIG" | "INPUT" | "UNSUPPORTED_INPUT", retention = "none") => {
    const value = await flushInput();
    configure(value);
    const result = await maintain(value, async () => assert.fail("invalid input must not reach transport"));
    assert(!result.ok);
    assert.equal(result.code, code);
    assert.equal(result.observations.retention, retention);
    assert.equal(result.observations.requests, 0);
    assert.equal(result.fallbackCandidate, undefined);
  };
  await t.test("mode vocabulary and target exclusivity", async () => {
    for (const invalid of [null, "other", ""]) await reject(value => Object.assign(value, { retention: invalid }), "CONFIG", "rolling");
    await reject(value => { value.target = { model: value.model, config: value.config }; }, "CONFIG");
  });
  await t.test("entry, block and association validation", async () => {
    await reject(value => { value.active = []; }, "INPUT");
    await reject(value => { value.active = [user("  ", "Blank ID")]; }, "INPUT");
    await reject(value => { value.active.push(user(value.active[0]!.entryId, "Duplicate ID")); }, "INPUT");
    await reject(value => Object.assign(value.active[0]!, { sourceRole: "compaction" }), "INPUT");
    await reject(value => { value.active[0]!.messages = []; }, "INPUT");
    await reject(value => Object.assign(value.active[0]!.messages[0]!, { content: [{ type: "text", text: 42 }] }), "INPUT");
    await reject(value => { value.active.push(toolCall()); }, "INPUT");
    await reject(value => { value.active.push(tool("body", "x", "orphan")); }, "INPUT");
    await reject(value => { value.active.push(toolCall(), tool("body", "x", "mismatch", "other")); }, "INPUT");
  });
  await t.test("host eligibility arrays must contain unique active IDs", async () => {
    for (const field of ["eligibleKeptEntryIds", "eligibleUsageEntryIds"]) {
      for (const value of ["old", ["missing"], ["old", "old"], [1], Array(1)]) {
        await reject(input => Object.assign(input, { [field]: value }), "INPUT");
      }
    }
  });
});

test("a completed tool turn retires whole, even when a proposed cleanup targets an otherwise eligible body", async () => {
  const value = await flushInput();
  const turn = user("turn", "Read the protocol");
  turn.messages.push(...toolCall().messages, ...tool("body", "x", "Protocol version 3. ".repeat(30)).messages,
    ...assistant("done", [{ type: "text", text: "Done." }]).messages);
  value.active = [turn];
  const ref = { entryId: turn.entryId, messageIndex: 2 };
  value.cleanupCandidateScope = [ref];
  assert.deepEqual(legalCuts(value.active), []);
  assert.equal(extractionContext(value, 0, 8192, value.active, []).semanticCandidateScope.length, 1, "the body would qualify in K");
  const built = extractionContext(value, value.active.length, 8192, value.active, []);
  assert.deepEqual(built.semanticCandidateScope, []);
  assert(!JSON.stringify(built.messages).includes('"cleanupCandidates"'));
  const before = structuredClone(value.active);
  const result = await maintain(value, async request => {
    const records = sourceRecords(request.context);
    assert.deepEqual(records.map(r => [r.entryId, r.region, r.messages.map(m => m.role)]), [["turn", "B", ["user", "assistant", "toolResult", "assistant"]]]);
    assert(!JSON.stringify(request.context.messages).includes('"cleanupCandidates"'));
    return answer({ ...memoryPatch, toolResultEdits: [{ ...ref, action: "omit", memoryRefs: ["paused"] }] }, request.model);
  });
  assert(result.ok, result.ok ? "" : result.message);
  assert.deepEqual(result.candidate.toolResultCleanup?.applied, []);
  assert.deepEqual(result.candidate.toolResultCleanup?.persisted, []);
  assert.deepEqual(result.candidate.toolResultCleanup?.skipped.map(({ reason }) => reason), ["not_in_candidate_scope"]);
  assert.deepEqual(result.candidate.retiredEntryIds, ["turn"]);
  assert.deepEqual(value.active, before);
});

test("native images require support on Role B, not the main model", async () => {
  const value = await flushInput();
  const image = { type: "image" as const, data: "AA==", mimeType: "image/png" };
  value.active = [{ entryId: "image", sourceRole: "user", messages: [{ role: "user", timestamp: 0, content: [image] }] }];
  value.extraction = { model: { ...value.model, id: "role-b", input: ["text"] }, budget: value.config.extraction };
  const unsupported = await maintain(value, async () => assert.fail("must not strip or send the image"));
  assert(!unsupported.ok);
  assert.equal(unsupported.code, "UNSUPPORTED_INPUT");
  assert.equal(unsupported.observations.retention, "none");
  assert.equal(unsupported.observations.requests, 0);
  value.extraction.model.input.push("image");
  value.model.input = ["text"];
  const result = await maintain(value, async request => {
    assert.equal(request.model.id, "role-b");
    assert(request.context.messages.some(m => Array.isArray(m.content) && m.content.some(b => b.type === "image" && b.data === image.data)));
    return answer(noChange, request.model);
  });
  assert(result.ok, result.ok ? "" : result.message);
});

test("retain-none uses Role B full mode and never recommends rolling reserve or returns a mechanical fallback", async () => {
  const value = await flushInput();
  const text = "Complete retiring body. ".repeat(550);
  value.active = [user("old", "Read"), toolCall(), tool("body", "x", text), user("last", "Done")];
  value.extraction = { model: { ...value.model, id: "role-b" }, budget: { ...value.config.extraction, toolResults: "full", inputLimit: 12000 } };
  const complete = async (request: ModelRequest) => {
    assert.equal(request.model.id, "role-b");
    const body = sourceRecords(request.context).find(r => r.entryId === "body");
    assert.equal(body?.region, "B");
    const message = body?.messages[0];
    assert(message?.role === "toolResult" && message.content[0]?.type === "text");
    assert.equal(message.content[0].text, text);
    return answer(memoryPatch, request.model);
  };
  const success = await maintain(value, complete);
  assert(success.ok, success.ok ? "" : success.message);
  assert.deepEqual(success.observations.omissions, []);
  assert.equal(success.observations.accounting?.normalHeadroomSufficient, false);
  assert(!Object.hasOwn(success.observations.accounting!, "suggestedReserveTokens"));
  const failed = await maintain(value, async request => ({ ...await complete(request), content: [{ type: "text", text: "not JSON" }] }));
  assert(!failed.ok);
  assert.equal(failed.code, "RESPONSE");
  assert.equal(failed.observations.retention, "none");
  assert.equal(failed.observations.requests, 1);
  assert(failed.observations.accounting);
  assert(!Object.hasOwn(failed.observations.accounting, "suggestedReserveTokens"));
  assert.equal(failed.fallbackCandidate, undefined);
  value.config.memory.hardMaxTokens = 1;
  const requiredTooLarge = await maintain(value, complete);
  assert(!requiredTooLarge.ok);
  assert.equal(requiredTooLarge.code, "CAPACITY");
  assert.equal(requiredTooLarge.observations.requests, 1);
  assert.equal(requiredTooLarge.observations.required?.failed, true);
  assert.equal(requiredTooLarge.fallbackCandidate, undefined);

  value.retention = "rolling";
  delete value.config.memory.hardMaxTokens;
  const rolling = await maintain(value, async request => ({ ...answer(noChange, request.model), content: [{ type: "text", text: "not JSON" }] }));
  assert(!rolling.ok && rolling.fallbackCandidate);
  assert.equal(rolling.observations.retention, "rolling");
  assert(rolling.observations.accounting?.suggestedReserveTokens);
  assert.equal(rolling.fallbackCandidate.firstKeptEntryId, rolling.fallbackCandidate.kept[0]?.entryId);

  value.retention = "none";
  value.extraction.budget.inputLimit = success.observations.accounting!.fullExtractionTokens + value.extraction.budget.safetyTokens - 1;
  const tooLarge = await maintain(value, async () => assert.fail("full Role B must not downgrade to reduced"));
  assert(!tooLarge.ok);
  assert.equal(tooLarge.code, "CAPACITY");
  assert.equal(tooLarge.observations.requests, 0);
  assert.deepEqual(tooLarge.observations.omissions, []);
});

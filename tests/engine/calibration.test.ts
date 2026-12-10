import { test } from "node:test";
import { createHash } from "node:crypto";
import { setImmediate as flush } from "node:timers/promises";
import assert from "node:assert/strict";
import { maintain } from "../../src/engine/engine.js";
import { hasEquivalentCalibrationRecord, activeUsageObservation, maintenanceCalibrationRecord, maintenanceFeedback, selectMaintenanceCalibration } from "../../src/engine/calibration.js";
import { extractionContext, reduceToolBodies, resolveExtractionRequest } from "../../src/engine/request.js";
import { inputLimit, mainPlanningEstimate, messagePlanningEstimate, memoryPlan, requestTokens } from "../../src/engine/accounting.js";
import { answer, assistant, input, noChange, responder, sourceRecords, tool, user } from "./fixtures.js";
import type { MaintenanceInput, MaintenanceResult, ModelRequest } from "../../src/engine/types.js";

test("first threshold maintenance calibrates the 1M window from assistant usage and scales after reduction", async () => {
  const value = await input();
  value.model.contextWindow = 1048576; value.model.maxTokens = 65536;
  value.config.triggerTokens = 1035630;
  value.config.extraction = { ...value.config.extraction, outputTokens: 8192, outputAuto: true, safetyTokens: 1024 };
  value.active = [user("old", "a".repeat(2750000)),
    assistant("call", [{ type: "toolCall", id: "x", name: "read", arguments: {} }]),
    tool("body", "x", "b".repeat(150000)),
    { entryId: "usage", sourceRole: "assistant", messages: [{ ...answer(), usage: { ...answer().usage, input: 1035590, cacheRead: 0, cacheWrite: 0, output: 40, totalTokens: 1035630 } }] },
    user("latest", "Continue.")];
  value.eligibleKeptEntryIds = ["latest"];
  const fullPrefix = value.active.slice(0, 4);
  const prefixTokens = mainPlanningEstimate(value.fixed, value.memory.slots, fullPrefix, value.model, undefined, 0).tokens;
  const rawDelta = 1035630 - prefixTokens;
  assert(rawDelta > 200000 && rawDelta < 210000);
  let requests = 0;
  const result = await maintain(value, async request => {
    requests++;
    const reducedPrefix = sourceRecords(request.context).slice(0, 4).map((entry, index) => ({ ...value.active[index]!, messages: entry.messages }));
    const retainedTokens = mainPlanningEstimate(value.fixed, value.memory.slots, reducedPrefix, value.model, undefined, 0).tokens;
    assert.equal(request.calibratedUndercountTokens, Math.ceil(rawDelta * retainedTokens / prefixTokens));
    assert(request.calibratedUndercountTokens! < rawDelta);
    assert(request.outputTokens >= 8192 && request.outputTokens < 65536);
    assert(requestTokens(request.context) + request.calibratedUndercountTokens! + request.outputTokens + 1024 <= 1048576);
    return answer();
  });
  assert(result.ok, result.ok ? "" : result.message);
  assert.equal(requests, 1); assert.equal(result.observations.omissions.length, 1);
  const accounting = result.observations.accounting!;
  const initialLimit = 1048576 - 8192 - 1024;
  assert(accounting.fullExtractionTokens <= initialLimit);
  assert(accounting.fullExtractionTokens + rawDelta > initialLimit);
  assert.equal(accounting.normalExtractionAtTrigger, accounting.fullExtractionTokens - accounting.mainBeforeTokens + accounting.effectiveTrigger);
  assert.equal(accounting.extractionPlanningTokens, accounting.extractionTokens + accounting.calibratedUndercountTokens!);
  assert.equal(accounting.outputLimitedBy, "capability");
  assert.equal(accounting.outputReserveTokens, 32768);
  assert.equal(result.observations.maintenanceCalibration?.actualInputTokens, 175, "persist only maintenance response input");
});

for (const invalid of ["model", "provider", "api", "aborted", "error", "ineligible", "unavailable", "unknown-edit", "stale-time", "fractional", "missing", "zero"] as const) {
  test(`active usage rejects ${invalid} anchors`, async () => {
    const value = await input();
    const message = { ...answer(), timestamp: 1, usage: { ...answer().usage, input: 50000 } };
    const entry = { entryId: "anchor", sourceRole: "assistant" as const, messages: [message], outputUsageUnavailable: false };
    value.active = [user("old", "source"), entry, user("latest", "Continue.")];
    if (invalid === "model") message.model = "other";
    if (invalid === "provider") message.provider = "other";
    if (invalid === "api") message.api = "anthropic-messages";
    if (invalid === "aborted" || invalid === "error") message.stopReason = invalid;
    if (invalid === "ineligible") value.eligibleUsageEntryIds = ["old", "latest"];
    if (invalid === "unavailable") { entry.outputUsageUnavailable = true; value.eligibleUsageEntryIds = ["anchor"]; }
    if (invalid === "unknown-edit") value.active[0]!.outputUsageUnavailable = true;
    if (invalid === "stale-time") value.active[0]!.messages[0]!.timestamp = 2;
    if (invalid === "fractional") message.usage.cacheRead = 0.5;
    if (invalid === "missing") Reflect.deleteProperty(message.usage, "totalTokens");
    if (invalid === "zero") Object.assign(message.usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 });
    assert.equal(activeUsageObservation(value), undefined);
    const result = await maintain(value, responder());
    assert(result.ok, result.ok ? "" : result.message);
    assert.equal(result.observations.accounting!.calibratedUndercountTokens, 0);
  });
}

test("Role B borrows active usage only on the same route and persists its own measurements", async () => {
  const value = await input();
  const message = { ...answer(), usage: { ...answer().usage, input: 12000 } };
  value.active = [user("old", "Older source"), { entryId: "anchor", sourceRole: "assistant", messages: [message] }, user("latest", "Continue")];
  value.extraction = { model: { ...value.model }, budget: { ...value.config.extraction } };
  assert(activeUsageObservation(value)!.undercountTokens > 0);
  value.extraction.model.baseUrl = "https://alternate.example.com";
  assert.equal(activeUsageObservation(value), undefined, "a different URL is a different route even when provider, model and API agree");
  value.extraction.model.id = "maintenance";
  const failed = await maintain(value, async request => {
    assert.equal(request.calibratedUndercountTokens, undefined);
    return measured(request, 700);
  });
  assert(!failed.ok); assert.equal(failed.code, "RESPONSE");
  const saved = remember(value, failed);
  assert.equal(saved.modelId, "maintenance");
  assert.equal(saved.extraction?.modelId, "maintenance");
  assert.equal(maintenanceFeedback(value).calibratedUndercountTokens, 700);
  value.extraction.model.baseUrl = value.model.baseUrl;
  assert.equal(activeUsageObservation(value), undefined, "a different model ID also excludes the active anchor");
  assert.equal(maintenanceFeedback(value).measurement, undefined, "the persisted receipt is bound to Role B's URL");
});

test("usage selects the latest valid message prefix and keeps the larger maintenance correction", async () => {
  const value = await input();
  const early = { ...answer(), usage: { ...answer().usage, input: 40000 } };
  const latest = { ...answer(), usage: { ...answer().usage, input: 12000 } };
  value.active = [user("old", "source"), { entryId: "anchors", sourceRole: "assistant", messages: [early, latest] }, user("latest", "z".repeat(80000))];
  const prefix = value.active.slice(0, 2);
  const expected = 12115 - mainPlanningEstimate(value.fixed, value.memory.slots, prefix, value.model, undefined, 0).tokens;
  assert.equal(activeUsageObservation(value)?.undercountTokens, expected, "later source is excluded and the latest usage wins over the larger earlier usage");
  value.eligibleUsageEntryIds = ["anchors"];
  value.active[0]!.outputUsageUnavailable = true;
  assert.equal(activeUsageObservation(value)?.undercountTokens, expected, "explicit host scope permits anchors following an edit");
  remember(value, await maintain(value, request => Promise.resolve(measured(request, 20000))));
  const feedback = maintenanceFeedback(value);
  assert.equal(feedback.maintenanceUndercountTokens, 20000);
  assert.equal(feedback.activeUndercountTokens, expected);
  assert.equal(feedback.calibratedUndercountTokens, 20000);
});

test("main usage cannot fabricate a maintenance measurement when the response has no usage", async () => {
  const value = await input();
  value.active.splice(2, 0, { entryId: "main-usage", sourceRole: "assistant", messages: [{ ...answer(), usage: { ...answer().usage, input: 20000 } }] });
  const result = await maintain(value, async () => ({ ...answer(), usage: undefined }));
  assert(result.ok, result.ok ? "" : result.message);
  assert(result.observations.accounting!.calibratedUndercountTokens! > 0);
  assert.equal(result.observations.maintenanceCalibration, undefined);
  assert.equal(maintenanceCalibrationRecord(value, result), undefined);
});

for (const eligible of [["missing"], ["old", "old"], "old"]) test(`invalid usage eligibility ${JSON.stringify(eligible)} fails before dispatch`, async () => {
  const value = await input();
  Object.assign(value, { eligibleUsageEntryIds: eligible });
  const result = await maintain(value, async () => assert.fail("invalid host scope cannot dispatch"));
  assert(!result.ok); assert.equal(result.code, "INPUT"); assert.equal(result.observations.requests, 0);
});

test("maintenance calibration persists the final successful measurement after transient retries", async t => {
  const value = await input(); let attempts = 0;
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const pending = maintain(value, async request => ++attempts === 1
    ? { ...answer(), stopReason: "error", errorMessage: "terminated", usage: undefined }
    : measured(request, 900, JSON.stringify(noChange)));
  await flush(); t.mock.timers.tick(1000);
  const result = await pending;
  assert(result.ok, result.ok ? "" : result.message);
  assert.equal(result.observations.requests, 2);
  const saved = maintenanceCalibrationRecord(value, result);
  assert.equal(saved?.measurement?.undercountTokens, 900);
  assert.equal(saved?.providerOverflow, undefined);
  const zeroRequests = { ...result, observations: { ...result.observations, requests: 0 } };
  assert.equal(maintenanceCalibrationRecord(value, zeroRequests), undefined);
});

const providerError = "400 INVALID_ARGUMENT: The input token count exceeds the maximum number of tokens allowed 60000.";
function overflow(request: ModelRequest) {
  return { ...answer(noChange, request.model), stopReason: "error", errorMessage: providerError, usage: undefined };
}
async function source() {
  const value = await input();
  value.memory = { version: 1, nextId: 2, slots: [{ id: "s1", text: "Old M must survive a rejected request." }] };
  value.active = [user("old", "Retire this older work."), assistant("call", [{ type: "toolCall", id: "x", name: "read", arguments: { exact: "preserve arguments" } }]),
    tool("body", "x", "HEAD" + "tool evidence ".repeat(1200) + "TAIL"), user("latest", "Current instruction remains intact.")];
  value.eligibleKeptEntryIds = ["call"];
  return value;
}
function remember(value: MaintenanceInput, result: MaintenanceResult) {
  const saved = maintenanceCalibrationRecord(value, result);
  assert(saved, "a provider refusal or measured maintenance input has durable evidence");
  value.calibration = [...(value.calibration ?? []), structuredClone(saved)];
  return saved;
}

test("historical v1 numeric-key digests restore positive undercount and invalidate changed sources", async () => {
  const value = await source();
  const message = value.active[1]!.messages[0]!;
  assert(message.role === "assistant" && message.content[0]?.type === "toolCall");
  message.content[0].arguments = { "2": "two", "10": "ten" };
  // Frozen v1 disk encoding, independent of the current production digest helper.
  // JSON.stringify emits integer-index keys numerically, even after lexical sorting.
  const historicalDigest = (data: unknown) => createHash("sha256").update(JSON.stringify(data, (_key, item: unknown) =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : item)).digest("hex");
  const { toolResults: _mode, headTailChars: _chars, ...extraction } = value.config.extraction;
  value.calibration = JSON.parse(JSON.stringify([{
    version: 1, provider: value.model.provider, api: value.model.api, modelId: value.model.id,
    sourceEntryIds: value.active.map(entry => entry.entryId), sourceDigest: historicalDigest(value.active),
    limitsDigest: historicalDigest({ contextWindow: value.model.contextWindow, maxTokens: value.model.maxTokens, extraction, imageTokens: value.config.imageTokens }),
    measurement: { sourceEntryIds: value.active.map(entry => entry.entryId), estimatedInputTokens: 2000, actualInputTokens: 2700, undercountTokens: 700 },
  }]));
  assert.equal(maintenanceFeedback(value).calibratedUndercountTokens, 700);
  assert.equal(maintenanceFeedback({ ...value, retention: "rolling" }).calibratedUndercountTokens, 700);
  assert.equal(maintenanceFeedback({ ...value, retention: "none" }).calibratedUndercountTokens, 0);
  const rolled = maintenanceCalibrationRecord(value, await maintain(value, async request => measured(request, 700)));
  assert.equal(rolled?.limitsDigest, historicalDigest({ contextWindow: value.model.contextWindow, maxTokens: value.model.maxTokens,
    extraction, imageTokens: value.config.imageTokens, baseUrl: value.model.baseUrl }));
  message.content[0].arguments["2"] = "changed";
  assert.equal(maintenanceFeedback(value).calibratedUndercountTokens, 0);
});

test("heuristic-admitted provider overflow reports exact evidence once, then auto reduces once without rewriting M or original K", async () => {
  const value = await source(), before = structuredClone({ active: value.active, memory: value.memory });
  let calls = 0;
  const failed = await maintain(value, async request => { calls++; return overflow(request); });
  assert(!failed.ok); assert.equal(failed.code, "RESPONSE"); assert.equal(failed.observations.requests, 1); assert.equal(calls, 1);
  assert.deepEqual(failed.observations.omissions, []);
  const accounting = failed.observations.accounting!;
  assert(accounting.fullExtractionTokens < accounting.extractionInputLimit, "the heuristic would have admitted this full source");
  assert.deepEqual(failed.observations.providerOverflow, { provider: value.model.provider, api: value.model.api, modelId: value.model.id,
    mode: "full", sourceEntryIds: value.active.map(e => e.entryId), estimatedInputTokens: accounting.extractionTokens,
    extractionInputLimit: accounting.extractionInputLimit, outputReserveTokens: accounting.outputReserveTokens, reportedInputTokens: null, errorMessage: providerError });
  assert(!("candidate" in failed)); assert.deepEqual({ active: value.active, memory: value.memory }, before);
  remember(value, failed);
  const recovered = await maintain(value, async request => {
    calls++;
    const records = sourceRecords(request.context), body = records.find(r => r.entryId === "body")!.messages[0]!;
    assert(body.role === "toolResult" && body.content[0]?.type === "text");
    assert.equal(body.content[0].text.match(/\[Nunc omitted/g)?.length, 1);
    for (const id of ["old", "latest"]) assert.deepEqual(records.find(r => r.entryId === id)!.messages,
      before.active.find(e => e.entryId === id)!.messages.map(({ role, content }) => ({ role, content })));
    const call = records.find(r => r.entryId === "call")!.messages[0]!;
    assert(call.role === "assistant"); assert.deepEqual(call.content, (before.active[1]!.messages[0] as typeof call).content);
    return answer({ add: [], remove: [], priority: ["s1"], required: ["s1"] }, request.model);
  });
  assert(recovered.ok, recovered.ok ? "" : recovered.message);
  assert.equal(calls, 2); assert.equal(recovered.observations.requests, 1); assert.equal(recovered.observations.omissions.length, 1);
  assert.deepEqual(recovered.candidate.kept, before.active.slice(1)); assert.deepEqual(recovered.candidate.memory, before.memory);
  assert.deepEqual({ active: value.active, memory: value.memory }, before);
});

test("full never downgrades; full and reduced refusals coexist, repeat reduced sends zero, and changed reduction or extended source permits one bounded attempt", async () => {
  const value = await source();
  remember(value, await maintain(value, async request => overflow(request)));
  value.config.extraction.toolResults = "full";
  const strict = await maintain(value, async () => assert.fail("full must not resend the rejected input"));
  assert(!strict.ok); assert.equal(strict.code, "CAPACITY"); assert.equal(strict.observations.requests, 0); assert.deepEqual(strict.observations.omissions, []);
  value.config.extraction.toolResults = "auto";
  const reduced = await maintain(value, async request => overflow(request));
  assert(!reduced.ok); assert.equal(reduced.observations.providerOverflow?.mode, "reduced");
  remember(value, reduced);
  assert.equal(selectMaintenanceCalibration(value).length, 2);
  assert.deepEqual(maintenanceFeedback(value).refusals.map(record => record.refusal?.stage), ["stage1", "stage2"]);
  for (let i = 0; i < 2; i++) {
    const blocked = await maintain(value, async () => assert.fail("same reduced refusal must be zero-dispatch"));
    assert(!blocked.ok); assert.equal(blocked.code, "CAPACITY"); assert.equal(blocked.observations.requests, 0);
  }
  value.config.extraction.toolResults = "full";
  const fullAgain = await maintain(value, async () => assert.fail("the newer reduced refusal must not erase the full refusal"));
  assert(!fullAgain.ok); assert.equal(fullAgain.code, "CAPACITY"); assert.equal(fullAgain.observations.requests, 0);
  value.config.extraction.toolResults = "auto";
  value.config.extraction.headTailChars = 100;
  const smaller = await maintain(value, async request => answer({ add: [], remove: [], priority: ["s1"], required: [] }, request.model));
  assert(smaller.ok, smaller.ok ? "" : smaller.message); assert.equal(smaller.observations.requests, 1); assert.equal(smaller.observations.omissions[0]?.headChars, 100);
  value.config.extraction.headTailChars = 200;
  value.active.push(user("later", "Later delivered instruction extends the original prefix."));
  const extended = await maintain(value, async request => overflow(request));
  assert.equal(extended.observations.requests, 1); assert.deepEqual(extended.observations.omissions, []);
});

test("the Stage 1 candidate-drop request has its own refusal; a strictly smaller Stage 2 can run once", async () => {
  const value = await source();
  value.active.splice(3, 0,
    assistant("retained-call", [{ type: "toolCall", id: "k", name: "read", arguments: {} }]),
    tool("retained-body", "k", "Evidence. ".repeat(30)));
  value.eligibleKeptEntryIds = ["retained-call"];
  value.cleanupCandidateScope = [{ entryId: "retained-body", messageIndex: 0 }];
  const first = reduceToolBodies(value.active, 1000, { cut: 3 });
  const { organizingTarget } = memoryPlan(value.fixed, value.model, value.config);
  const context = extractionContext(value, 3, organizingTarget, first.source, first.omissions, undefined, false);
  value.config.extraction.inputLimit = requestTokens(context) + value.config.extraction.safetyTokens;
  const stage1 = remember(value, await maintain(value, async request => {
    assert(!JSON.stringify(request.context).includes("cleanupCandidates"));
    return overflow(request);
  }));
  const prompt = context.systemPrompt!;
  const promptDigest = createHash("sha256").update(prompt.slice(0, prompt.lastIndexOf("\n"))).digest("hex");
  assert.deepEqual(stage1.refusal, { stage: "stage1", cut: 3, candidateDigest: null, promptDigest });
  const stage2 = remember(value, await maintain(value, async request => {
    assert(JSON.stringify(request.context).includes("cleanupCandidates"));
    return overflow(request);
  }));
  assert.equal(stage2.refusal?.stage, "stage2");
  assert(stage2.refusal.candidateDigest);
  assert(stage2.providerOverflow!.estimatedInputTokens < stage1.providerOverflow!.estimatedInputTokens);
  const blocked = await maintain(value, async () => assert.fail("neither rejected request may be resent"));
  assert(!blocked.ok); assert.equal(blocked.code, "CAPACITY"); assert.equal(blocked.observations.requests, 0);
});

test("a Stage 1 refusal cannot reject different cut or candidate metadata at the same limits", async () => {
  const value = await source();
  value.config.extraction.headTailChars = 1000;
  value.active.splice(3, 0, user("boundary", "Another legal retained boundary."),
    assistant("call-k", [{ type: "toolCall", id: "k", name: "read", arguments: {} }]), tool("small", "k", "visible ".repeat(50)));
  value.eligibleKeptEntryIds = ["boundary"];
  value.cleanupCandidateScope = [{ entryId: "small", messageIndex: 0 }];
  const saved = remember(value, await maintain(value, async request => overflow(request)));
  assert.equal(saved.refusal?.stage, "stage1");
  assert.equal(saved.refusal.cut, 3);
  assert(saved.refusal.candidateDigest);
  const blocked = await maintain(value, async () => assert.fail("equal-size Stage 2 cannot dispatch"));
  assert(!blocked.ok); assert.equal(blocked.code, "CAPACITY"); assert.equal(blocked.observations.requests, 0);

  value.cleanupCandidateScope = [];
  const changedCandidates = await maintain(value, async request => overflow(request));
  assert.equal(changedCandidates.observations.requests, 1);
  assert.equal(changedCandidates.observations.omissions[0]?.headChars, 1000);
  assert.equal(changedCandidates.observations.providerOverflow?.extractionInputLimit, saved.providerOverflow!.extractionInputLimit);
  value.cleanupCandidateScope = [{ entryId: "small", messageIndex: 0 }];
  value.eligibleKeptEntryIds = ["call-k"];
  const changedCut = await maintain(value, async request => overflow(request));
  assert.equal(changedCut.observations.requests, 1);
  const newRefusal = remember(value, changedCut).refusal!;
  assert.equal(newRefusal.cut, 4);
  assert.equal(newRefusal.candidateDigest, saved.refusal.candidateDigest);
  assert.deepEqual(selectMaintenanceCalibration(value).map(record => record.refusal?.cut), [3, 4]);
});

test("cleaned full requests carry the full correction and refusals bind the effective body, not decision metadata", async () => {
  const value = await source();
  const body = value.active[2]!.messages[0]!;
  assert(body.role === "toolResult" && body.content[0]?.type === "text");
  const originalLength = body.content[0].text.length;
  const cleanup = (text: string) => ({ entryId: "body", messageIndex: 0, toolCallId: "x", toolName: "read",
    kind: "semantic" as const, action: "replace" as const, text, originalLength, cleanedLength: text.length, netSavings: originalLength - text.length });
  value.eligibleUsageEntryIds = [];
  remember(value, await maintain(value, async request => measured(request, 700)));
  value.priorCleanup = [cleanup("Saved observation A")];
  remember(value, await maintain(value, async request => {
    assert.equal(request.calibratedUndercountTokens, 700, "saved replacements do not count as extraction omissions");
    return overflow(request);
  }));
  value.priorCleanup = [{ ...value.priorCleanup[0]!, memoryRefs: ["s1"] }];
  const blocked = await maintain(value, async () => assert.fail("unchanged effective full projection is refused"));
  assert(!blocked.ok); assert.equal(blocked.code, "CAPACITY"); assert.equal(blocked.observations.requests, 0);
  value.priorCleanup = [cleanup("Saved observation B")];
  const changed = await maintain(value, async request => {
    assert.equal(request.calibratedUndercountTokens, 700);
    return answer({ add: [], remove: [], priority: ["s1"], required: [] }, request.model);
  });
  assert(changed.ok); assert.equal(changed.observations.requests, 1); assert.deepEqual(changed.observations.omissions, []);
});

test("retain-none end-cut refusals survive serialization, advance auto reduction once, and stay mode-isolated", async () => {
  const value = await source();
  // No main-usage anchor: a measured correction must come only from the saved Role B attempt.
  value.eligibleUsageEntryIds = [];
  value.config.extraction.toolResults = "full";
  const extraction = { model: value.model, budget: { ...value.config.extraction, toolResults: "auto" } } satisfies NonNullable<MaintenanceInput["extraction"]>;
  const flushed: MaintenanceInput = { ...value, retention: "none", eligibleKeptEntryIds: [], extraction };
  const rolling: MaintenanceInput = { ...value, retention: "rolling", extraction };
  const rollingFailure = await maintain(rolling, async request => measured(request, 700));
  assert(!rollingFailure.ok && rollingFailure.fallbackCandidate);
  const rollingRecord = remember(rolling, rollingFailure);
  flushed.calibration = [rollingRecord];

  const first = await maintain(flushed, async request => {
    assert.equal(request.calibratedUndercountTokens, undefined);
    assert.deepEqual(sourceRecords(request.context).map(r => r.region), value.active.map(() => "B"));
    return { ...measured(request, 100), stopReason: "error", errorMessage: providerError };
  });
  assert(!first.ok);
  assert.equal(first.code, "RESPONSE");
  assert.equal(first.observations.providerOverflow?.mode, "reduced");
  assert.equal(first.observations.omissions[0]?.headChars, 1000);
  const record = remember(flushed, first);
  assert.notEqual(record.limitsDigest, rollingRecord.limitsDigest);
  assert.equal(record.refusal?.cut, value.active.length);
  assert.equal(record.refusal?.stage, "stage1");
  assert.equal(record.refusal?.candidateDigest, null);
  assert.equal(record.measurement?.undercountTokens, 100);
  const restored = JSON.parse(JSON.stringify(record));
  assert(hasEquivalentCalibrationRecord([restored], record));
  assert.deepEqual(selectMaintenanceCalibration(flushed, [restored]), [record]);
  assert.deepEqual(selectMaintenanceCalibration(rolling, [restored]), []);
  assert.deepEqual(selectMaintenanceCalibration(flushed, [rollingRecord]), []);
  for (const cut of [-1, value.active.length + 1]) {
    assert.deepEqual(selectMaintenanceCalibration(flushed, [{ ...record, refusal: { ...record.refusal, cut } }]), []);
  }

  const rolled = await maintain({ ...rolling, calibration: [restored] }, async request => {
    assert.equal(request.calibratedUndercountTokens, undefined);
    return answer({ ...noChange, priority: ["s1"] }, request.model);
  });
  assert(rolled.ok, rolled.ok ? "" : rolled.message);
  assert.equal(rolled.candidate.firstKeptEntryId, "call");
  assert.deepEqual(rolled.observations.omissions, []);

  const second = await maintain(flushed, async request => {
    assert(request.calibratedUndercountTokens && request.calibratedUndercountTokens <= 100);
    assert(sourceRecords(request.context).every(r => r.region === "B"));
    return overflow(request);
  });
  assert(!second.ok);
  assert.equal(second.code, "RESPONSE");
  assert.equal(second.observations.refusal?.stage, "stage2");
  assert.equal(second.observations.omissions[0]?.headChars, 200);
  assert(second.observations.accounting!.extractionTokens < first.observations.accounting!.extractionTokens);
  const secondRecord = remember(flushed, second);
  assert.equal(secondRecord.refusal?.cut, value.active.length);
  assert.equal(secondRecord.refusal?.promptDigest, record.refusal?.promptDigest);
  const blocked = await maintain(flushed, async () => assert.fail("same rejected end cut must not dispatch"));
  assert(!blocked.ok);
  assert.equal(blocked.code, "CAPACITY");
  assert.equal(blocked.observations.requests, 0);
  assert.equal(blocked.observations.retention, "none");
  assert.equal(blocked.fallbackCandidate, undefined);
});

test("a full refusal with no reducible tool body cannot be blindly sent by auto", async () => {
  const value = await input();
  remember(value, await maintain(value, async request => overflow(request)));
  const blocked = await maintain(value, async () => assert.fail("no bounded reduction is available"));
  assert(!blocked.ok); assert.equal(blocked.code, "CAPACITY"); assert.equal(blocked.observations.requests, 0); assert.deepEqual(blocked.observations.omissions, []);
});

test("refusals bind the rendered organizing target; legacy shapes load without blocking", async () => {
  const value = await input();
  value.config.extraction.toolResults = "full";
  const rejectPrompt = (target: number) => maintain(value, async request => {
    assert.match(request.context.systemPrompt!, new RegExp(`Rendered memory organizing target: ${target} estimated tokens`));
    return overflow(request);
  });
  const first = remember(value, await rejectPrompt(8192));
  const blocked = await maintain(value, async () => assert.fail("identical prompt must not dispatch"));
  assert(!blocked.ok); assert.equal(blocked.code, "CAPACITY"); assert.equal(blocked.observations.requests, 0);

  value.config.memory.targetTokens = 8000;
  const changed = await rejectPrompt(8000);
  assert.equal(changed.observations.requests, 1);
  const second = remember(value, changed);
  const { promptDigest: firstDigest, ...legacyShape } = first.refusal!;
  const { promptDigest: secondDigest, ...secondShape } = second.refusal!;
  assert.match(firstDigest!, /^[a-f0-9]{64}$/);
  assert.match(secondDigest!, /^[a-f0-9]{64}$/);
  assert.notEqual(firstDigest, secondDigest);
  assert.deepEqual(legacyShape, secondShape);
  assert.equal(first.providerOverflow!.outputReserveTokens, second.providerOverflow!.outputReserveTokens);
  assert.equal(first.providerOverflow!.extractionInputLimit, second.providerOverflow!.extractionInputLimit);
  assert.equal(selectMaintenanceCalibration(value).length, 2);

  value.calibration = [{ ...first, refusal: legacyShape }];
  value.config.memory.targetTokens = 8192;
  assert.equal(selectMaintenanceCalibration(value).length, 1, "legacy shape still loads");
  assert.equal((await rejectPrompt(8192)).observations.requests, 1, "legacy shape cannot block the prompt-bound request");
  assert.deepEqual(selectMaintenanceCalibration(value, [{ ...first, refusal: { ...legacyShape, promptDigest: "not-a-hash" } }]), []);
});

for (const change of ["model", "provider", "api", "route", "thinking", "branch", "edit", "prefix", "window", "input-limit", "output-reserve", "safety", "memory", "policy"] as const) {
  test(`${change} change invalidates old refusal rather than blocking or reducing unrelated input`, async () => {
    const value = await source();
    if (change === "thinking") value.model.reasoning = true;
    remember(value, await maintain(value, async request => overflow(request)));
    if (change === "model") value.model.id = "other";
    if (change === "provider") value.model.provider = "other";
    if (change === "api") value.model.api = "anthropic-messages";
    if (change === "route") value.model.baseUrl = "https://route.example.com/v2";
    if (change === "thinking") value.thinking = "high";
    if (change === "branch") value.active[0]!.entryId = "other-branch";
    if (change === "edit") (value.active[0]!.messages[0] as { content: string }).content = "Edited content with the same source ID.";
    if (change === "prefix") value.active.shift();
    if (change === "window") value.model.contextWindow++;
    if (change === "input-limit") value.config.extraction.inputLimit = 50000;
    if (change === "output-reserve") value.config.extraction.outputTokens++;
    if (change === "safety") value.config.extraction.safetyTokens++;
    if (change === "memory") value.memory.slots[0]!.text = "Corrected M";
    if (change === "policy") value.policy = { ...value.policy, user: "New maintenance preference." };
    // Retained restriction is a host boundary, not part of this binding test.
    delete value.eligibleKeptEntryIds;
    const result = await maintain(value, async request => answer({ add: [], remove: [], priority: ["s1"], required: [] }, request.model));
    assert(result.ok, result.ok ? "" : result.message); assert.equal(result.observations.requests, 1);
    assert.deepEqual(result.observations.omissions.map(o => [o.entryId, o.headChars]), change === "prefix" ? [["body", 1000]] : []);
  });
}

for (const error of ["429 token limit exceeded", "HTTP 429: too many tokens", "Error code: 429 - too many tokens", "Rate limit: too many tokens", "ECONNRESET: connection reset", "fetch failed", "ECONNRESET: connection reset api.example.com:443"]) {
  test(`${error} is transient, bounded, and not provider context overflow`, async t => {
    const value = await source();
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const pending = maintain(value, async request => ({ ...overflow(request), errorMessage: error }));
    await flush(); t.mock.timers.tick(1000);
    await flush(); t.mock.timers.tick(2000);
    const result = await pending;
    assert(!result.ok); assert.equal(result.observations.requests, 3); assert.equal(result.observations.providerOverflow, undefined);
    assert.equal(maintenanceCalibrationRecord(value, result), undefined);
  });
}

test("thrown network errors, aborted responses, wrong identity and cancellation cannot become overflow/calibration evidence", async () => {
  const value = await source();
  const disconnected = await maintain(value, async () => { throw new Error("socket closed"); });
  assert(!disconnected.ok); assert.equal(disconnected.code, "MODEL"); assert.equal(disconnected.observations.requests, 1); assert.equal(disconnected.observations.providerOverflow, undefined);
  for (const override of [{ stopReason: "aborted" }, { provider: "wrong" }, { api: "wrong" }, { model: "wrong" }]) {
    const result = await maintain(value, async request => ({ ...overflow(request), usage: answer().usage, ...override }));
    assert(!result.ok); assert.equal(result.observations.providerOverflow, undefined); assert.equal(result.observations.maintenanceCalibration, undefined);
  }
  const controller = new AbortController(); value.signal = controller.signal;
  const cancelled = await maintain(value, async request => { controller.abort(); return overflow(request); });
  assert(!cancelled.ok); assert.equal(cancelled.code, "CANCELLED"); assert.equal(cancelled.observations.providerOverflow, undefined);
  assert.equal(maintenanceCalibrationRecord(value, cancelled), undefined);
});

function measured(request: ModelRequest, delta: number, content = "invalid JSON") {
  const estimated = requestTokens(request.context);
  const actual = estimated + delta;
  return { ...answer(undefined, request.model), content: [{ type: "text", text: content }],
    usage: { ...answer().usage, input: actual - 200, cacheRead: 125, cacheWrite: 75, output: 40, totalTokens: actual + 40 } };
}

test("maintenance-only undercount includes cache writes, is additive in precheck and resolved auto cap, and is never recursively subtracted", async () => {
  const value = await source();
  value.model.maxTokens = 59000;
  value.model.contextWindow = 40000; // Make complete-request headroom, not the automatic 32768 ceiling, bind.
  value.config.extraction.outputAuto = true;
  const failed = await maintain(value, async request => measured(request, 2000));
  assert(!failed.ok); assert.equal(failed.code, "RESPONSE");
  assert.equal(failed.observations.maintenanceCalibration?.undercountTokens, 2000);
  const beforeMain = failed.observations.accounting!.mainBeforeTokens;
  const plain = resolveExtractionRequest(value, cap => extractionContext(value, 1, 1000, value.active, [], cap));
  const saved = remember(value, failed);
  assert.equal(saved.measurement?.actualInputTokens, failed.observations.usage.contextInput);
  const resolved = resolveExtractionRequest(value, cap => extractionContext(value, 1, 1000, value.active, [], cap));
  assert.equal(resolved.extractionTokens, plain.extractionTokens);
  assert.equal(resolved.extractionPlanningTokens, plain.extractionTokens + 2000);
  assert.equal(resolved.outputTokens, plain.outputTokens - 2000, "auto cap leaves measured extra input room");
  const next = await maintain(value, async request => measured(request, 2000));
  assert(!next.ok); assert.equal(next.observations.maintenanceCalibration?.undercountTokens, 2000, "raw baseline prevents a correction/zero oscillation");
  assert.equal(next.observations.accounting!.mainBeforeTokens, beforeMain);
  assert.equal(next.observations.accounting!.calibratedUndercountTokens, 2000);
  assert.deepEqual(next.observations.accounting!.extractionUncertainties, ["maintenance-usage-undercount"]);
  assert.deepEqual(value.memory.slots, [{ id: "s1", text: "Old M must survive a rejected request." }]);
});

test("positive calibrated undercount activates the one reduction pass even when raw full estimate fits", async () => {
  const value = await source();
  const base = await maintain(value, async request => overflow(request));
  const accounting = base.observations.accounting!;
  value.config.extraction.extraInputTokens = inputLimit(value.model, value.config.extraction) - accounting.fullExtractionTokens - 500;
  const measuredFailure = await maintain(value, async request => {
    const response = measured(request, value.config.extraction.extraInputTokens + 1000);
    return response;
  });
  assert(!measuredFailure.ok); assert.equal(measuredFailure.observations.maintenanceCalibration?.undercountTokens, 1000);
  remember(value, measuredFailure);
  const after = await maintain(value, async request => answer({ add: [], remove: [], priority: ["s1"], required: [] }, request.model));
  assert(after.ok, after.ok ? "" : after.message);
  assert(after.observations.accounting!.fullExtractionTokens <= after.observations.accounting!.extractionInputLimit);
  assert(after.observations.accounting!.fullExtractionTokens + 1000 > after.observations.accounting!.extractionInputLimit);
  assert.equal(after.observations.omissions.length, 1); assert.equal(after.observations.requests, 1);
  value.config.extraction.toolResults = "full";
  const full = await maintain(value, async () => assert.fail("full must account for calibrated undercount"));
  assert(!full.ok); assert.equal(full.code, "CAPACITY"); assert.equal(full.observations.requests, 0);
});

test("valid usage on provider rejection survives a later unknown-usage reduced refusal", async () => {
  const value = await source();
  const full = await maintain(value, async request => ({ ...measured(request, 500), stopReason: "error", errorMessage: providerError }));
  remember(value, full);
  remember(value, await maintain(value, async request => overflow(request)));
  const feedback = maintenanceFeedback(value);
  assert.deepEqual(feedback.refusals.map(record => record.refusal?.stage), ["stage1", "stage2"]); assert.equal(feedback.calibratedUndercountTokens, 500);
  const blocked = await maintain(value, async () => assert.fail("composite state must still block the same reduced request"));
  assert(!blocked.ok); assert.equal(blocked.code, "CAPACITY"); assert.equal(blocked.observations.requests, 0);
});

test("SDK length overflow is evidence; complete stops above catalog occupancy still commit with a measured correction", async () => {
  const value = await source();
  const length = await maintain(value, async request => ({ ...answer(undefined, request.model), stopReason: "length",
    usage: { ...answer().usage, input: value.model.contextWindow, cacheRead: 0, cacheWrite: 0, output: 0 } }));
  assert(!length.ok); assert.equal(length.code, "RESPONSE"); assert.equal(length.observations.providerOverflow?.mode, "full");
  assert.equal(length.observations.providerOverflow?.errorMessage, undefined);
  assert.equal(length.fallbackCandidate, undefined, "a provider refusal must not roll K mechanically");
  const complete = await maintain(value, async request => ({ ...answer({ add: [], remove: [], priority: ["s1"], required: [] }, request.model),
    usage: { ...answer().usage, input: value.model.contextWindow + 1, cacheRead: 0, cacheWrite: 0 } }));
  assert(complete.ok, complete.ok ? "" : complete.message);
  assert.equal(complete.observations.providerOverflow?.reportedInputTokens, value.model.contextWindow + 1);
  assert(complete.observations.maintenanceCalibration!.undercountTokens > 0);
  assert.equal(maintenanceCalibrationRecord(value, complete)?.providerOverflow, undefined, "a complete stop is not persisted as a refusal");
});

test("a measured correction can change the resolved reduced cap once; the next identical refusal then blocks", async () => {
  const value = await source(); value.model.maxTokens = 59000; value.model.contextWindow = 34000;
  value.config.extraction.outputAuto = true; value.config.extraction.inputLimit = 10000;
  const measuredReduced = await maintain(value, async request => ({ ...measured(request, 900), stopReason: "error", errorMessage: providerError }));
  assert.equal(measuredReduced.observations.providerOverflow?.mode, "reduced");
  const original = remember(value, measuredReduced);
  const changedCap = await maintain(value, async request => overflow(request));
  assert.equal(changedCap.observations.requests, 1);
  assert.equal(changedCap.observations.accounting!.calibratedUndercountTokens, 900);
  assert.equal(changedCap.observations.accounting!.outputReserveTokens,
    Math.min(32768, value.model.maxTokens, value.model.contextWindow - measuredReduced.observations.maintenanceCalibration!.actualInputTokens - value.config.extraction.safetyTokens),
    "window headroom absorbs only the part of correction exceeding the previous capability-bound spare room");
  const refreshed = remember(value, changedCap);
  assert.notEqual(refreshed.providerOverflow!.outputReserveTokens, original.providerOverflow!.outputReserveTokens);
  assert.equal(refreshed.refusal?.promptDigest, original.refusal?.promptDigest, "the output instructions do not change the prompt digest");
  const blocked = await maintain(value, async () => assert.fail("the same newly resolved reduced cap must never resend"));
  assert(!blocked.ok); assert.equal(blocked.code, "CAPACITY"); assert.equal(blocked.observations.requests, 0);
  assert.equal(blocked.observations.accounting!.calibratedUndercountTokens, 900);
});

test("fresh post-checkpoint zero usage supersedes rebound error while raw provenance survives", async () => {
  const value = await source();
  const result = await maintain(value, async request => measured(request, 37173, JSON.stringify({ add: [], remove: [], priority: ["s1"], required: [] })));
  assert(result.ok, result.ok ? "" : result.message);
  const saved = maintenanceCalibrationRecord(value, result)!;
  value.active = structuredClone(result.candidate.kept); value.memory = result.candidate.memory; value.calibration = [saved];
  value.eligibleUsageEntryIds = [];
  assert.equal(maintenanceFeedback(value).maintenanceUndercountTokens, 37173);
  const fresh = answer(); fresh.timestamp = 10;
  value.active.push({ entryId: "fresh", sourceRole: "assistant", messages: [fresh] });
  value.eligibleUsageEntryIds = ["fresh"];
  const observation = activeUsageObservation(value)!;
  assert.equal(observation.entryIndex, saved.sourceEntryIds.length);
  assert.equal(observation.rawUndercountTokens, 0);
  const feedback = maintenanceFeedback(value);
  assert.equal(feedback.rawMaintenanceUndercountTokens, 37173);
  assert.equal(feedback.maintenanceUndercountTokens, 0);
  assert.equal(feedback.calibratedUndercountTokens, 0);
  assert.deepEqual(feedback.measurement, saved.measurement);
  value.eligibleUsageEntryIds = [];
  assert.equal(maintenanceFeedback(value).maintenanceUndercountTokens, 37173, "missing fresh usage retains unreduced fallback");
});

for (const output of [8000, 20]) test(`signed anchor output ${output} normalizes only its own positive proxy excess`, async () => {
  const value = await input(); value.model.api = "openai-responses";
  const signed = (id: string, tokens: number) => {
    const message = answer(undefined, value.model);
    message.content = [{ type: "text", text: "visible".repeat(20) }, { type: "thinking", thinking: "", thinkingSignature: JSON.stringify({ type: "reasoning", id, encrypted_content: "opaque", summary: [] }) }];
    message.usage = { ...message.usage, input: 12000, output: tokens, reasoning: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 12000 + tokens };
    return { entryId: id, sourceRole: "assistant" as const, messages: [message] };
  };
  value.active = [user("old", "source"), signed("earlier", 19000), signed("anchor", output), user("latest", "Continue")];
  value.eligibleKeptEntryIds = ["latest"]; value.eligibleUsageEntryIds = ["anchor"];
  const prefixPlan = mainPlanningEstimate(value.fixed, value.memory.slots, value.active.slice(0, 3), value.model);
  const anchor = value.active[2]!.messages[0]!;
  const anchorPlan = messagePlanningEstimate(anchor, value.model);
  assert.equal(anchorPlan.additionalTokens > 0, output === 8000);
  const expected = 12000 + output - anchorPlan.additionalTokens - prefixPlan.visibleTokens;
  assert(expected > 0);
  assert.equal(activeUsageObservation(value)?.undercountTokens, expected);
  const result = await maintain(value, responder());
  assert(result.ok, result.ok ? "" : result.message);
  const a = result.observations.accounting!;
  assert.equal(a.normalExtractionAtTrigger, a.fullExtractionTokens - a.planning!.before.visibleTokens + a.effectiveTrigger);
  assert.equal(a.mainBeforeTokens, a.planning!.before.tokens, "retention keeps the forecast proxy");
  const earlier = value.active[1]!.messages[0]!; assert(earlier.role === "assistant"); earlier.usage.output = 29000;
  assert.equal(activeUsageObservation(value)?.undercountTokens, expected, "earlier forecast output cannot conceal observed error");
  const again = await maintain(value, responder());
  assert.equal(again.observations.accounting!.normalExtractionAtTrigger, a.normalExtractionAtTrigger);
});

test("rebound reduction transfer counts surviving measured K, excluding retired B and appended D", async () => {
  const value = await source();
  const result = await maintain(value, async request => measured(request, 700, JSON.stringify({ add: [], remove: [], priority: ["s1"], required: [] })));
  assert(result.ok, result.ok ? "" : result.message);
  const saved = maintenanceCalibrationRecord(value, result)!;
  value.active = structuredClone(result.candidate.kept); value.memory = result.candidate.memory; value.calibration = [saved];
  value.eligibleUsageEntryIds = [];
  const { source: reduced, omissions } = reduceToolBodies(value.active, 200);
  const before = maintenanceFeedback(value, reduced, 999999, omissions);
  const survivingVisible = mainPlanningEstimate(value.fixed, value.memory.slots, reduced, value.model, undefined, value.config.extraction.extraInputTokens).visibleTokens;
  assert.equal(before.maintenanceUndercountTokens, Math.ceil(700 * Math.min(1, survivingVisible / saved.measurement!.estimatedInputTokens)));
  assert(before.maintenanceUndercountTokens < 700);
  value.active.push(user("unmeasured-D", "unmeasured".repeat(3000)));
  reduced.push(structuredClone(value.active.at(-1)!));
  assert.equal(maintenanceFeedback(value, reduced, 999999, omissions).maintenanceUndercountTokens, before.maintenanceUndercountTokens);
  assert.equal(maintenanceFeedback(value).maintenanceUndercountTokens, 700);
});

test("malformed saved calibration is ignored and successful calibration rebinds to unchanged original K", async () => {
  const value = await source();
  const result = await maintain(value, async request => measured(request, 700, JSON.stringify({ add: [], remove: [], priority: ["s1"], required: [] })));
  assert(result.ok, result.ok ? "" : result.message);
  const saved = maintenanceCalibrationRecord(value, result)!;
  assert.deepEqual(saved.sourceEntryIds, result.candidate.kept.map(e => e.entryId));
  assert.deepEqual(saved.measurement?.sourceEntryIds, value.active.map(e => e.entryId));
  value.active = structuredClone(result.candidate.kept); value.memory = result.candidate.memory; value.calibration = [saved];
  assert.equal(maintenanceFeedback(value).calibratedUndercountTokens, 700);
  assert.deepEqual(selectMaintenanceCalibration(value, [{ ...saved, sourceDigest: "invalid" }, { ...saved, measurement: { ...saved.measurement, undercountTokens: -1 } }]), []);
  value.active[0]!.messages = [{ role: "user", content: "same ID, different content", timestamp: 0 }];
  assert.equal(maintenanceFeedback(value).calibratedUndercountTokens, 0);
});

test("mechanical handoff binds calibration to cleaned K and keeps failed-attempt provenance separate", async () => {
  const value = await source();
  const result = await maintain(value, async request => measured(request, 700));
  assert(!result.ok && result.fallbackCandidate);
  const failed = maintenanceCalibrationRecord(value, result)!;
  assert.deepEqual(failed.sourceEntryIds, value.active.map(e => e.entryId));
  const saved = maintenanceCalibrationRecord(value, result, result.fallbackCandidate)!;
  assert.deepEqual(saved.sourceEntryIds, result.fallbackCandidate.kept.map(e => e.entryId));
  assert.deepEqual(saved.measurement?.sourceEntryIds, value.active.map(e => e.entryId));
  assert.equal(saved.providerOverflow, undefined);
  const retained = { ...value, active: result.fallbackCandidate.kept, memory: result.fallbackCandidate.memory, calibration: [saved] };
  assert.equal(maintenanceFeedback(retained).calibratedUndercountTokens, 700);
  retained.active = structuredClone(retained.active);
  retained.active[0]!.messages = [{ role: "user", content: "changed retained source", timestamp: 0 }];
  assert.equal(maintenanceFeedback(retained).calibratedUndercountTokens, 0);
});

test("calibration equivalence compares every binding and evidence field, independent of object key order", async () => {
  const source = await input();
  const failed = await maintain(source, async () => ({ ...answer(), stopReason: "error" }));
  const candidate = maintenanceCalibrationRecord(source, failed); assert(candidate);
  assert.equal(hasEquivalentCalibrationRecord([null, {}, structuredClone(candidate)], candidate), true);
  const reordered = Object.fromEntries(Object.entries(candidate).reverse());
  assert.equal(hasEquivalentCalibrationRecord([reordered], candidate), true);
  for (const key of ["provider", "api", "modelId", "sourceDigest", "limitsDigest", "contextDigest", "headTailChars", "providerOverflow", "measurement"] as const) {
    const changed: Record<string, unknown> = { ...candidate, [key]: key === "headTailChars" ? 99 : key === "measurement" ? undefined : key.endsWith("Digest") ? "f".repeat(64) : "different" };
    assert.equal(hasEquivalentCalibrationRecord([changed], candidate), false, key);
  }
});

import { test } from "node:test";
import assert from "node:assert/strict";
import { normalizeContext } from "@earendil-works/pi-ai";
import { estimateTextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { oauthFixture } from "../pi/oauth-fixture.js";
import { engineConfig } from "../../src/pi/config.js";
import { extractionOutputPlan, outputFloor, mainContext, memoryTokens, chooseCut, historyPlanningEstimate, inputLimit, mainAdmissionLimit, mainPlanningEstimate, memoryPlan, requestTokens, textTokens } from "../../src/engine/accounting.js";
import { maintain } from "../../src/engine/engine.js";
import { recordMaintenanceWireOutputCap } from "../../src/engine/pi-model.js";
import { extractionContext, readSourceRecords } from "../../src/engine/request.js";
import { answer, input, user } from "./fixtures.js";

test("full-prefix usage undercount calibrates extraction without charging retired B to retained K", async () => {
  const s = await input();
  s.config.triggerTokens = 10000; s.config.keepRecentFraction = .9;
  const anchor = answer();
  s.active = [user("old", "x".repeat(4000)), { entryId: "usage", sourceRole: "assistant", messages: [anchor] },
    ...Array.from({ length: 5 }, (_, i) => user(`tail-${i}`, "y".repeat(4000)))];
  const prefix = mainPlanningEstimate(s.fixed, [], s.active.slice(0, 2), s.model).visibleTokens;
  const undercount = 12000;
  anchor.usage = { ...anchor.usage, input: prefix + undercount - 40, output: 40, cacheRead: 0, cacheWrite: 0, totalTokens: prefix + undercount };
  assert(anchor.usage.totalTokens > s.config.triggerTokens);
  const history = historyPlanningEstimate(s.active, s.model).tokens;
  const plainPlan = memoryPlan(s.fixed, s.model, s.config, [], history);
  assert.equal(plainPlan.available, plainPlan.effectiveTrigger - plainPlan.fixedTokens);
  const observed = await maintain(s, async request => {
    assert.equal(request.calibratedUndercountTokens, undercount);
    return answer(undefined, request.model);
  });
  assert(observed.ok, observed.ok ? "" : observed.message);
  const accounting = observed.observations.accounting!;
  assert.equal(accounting.memoryLimit, plainPlan.memoryLimit);
  assert.equal(accounting.keepTarget, plainPlan.keepTarget);
  assert.equal(accounting.calibratedUndercountTokens, undercount);
  assert.equal(accounting.extractionPlanningTokens, accounting.extractionTokens + undercount);
  assert(accounting.fixedTokens + accounting.memoryReserveTokens! + accounting.keptTokens + s.config.growthTokens <= accounting.effectiveTrigger);
  s.eligibleUsageEntryIds = [];
  const uncalibrated = await maintain(s, async request => answer(undefined, request.model));
  assert(uncalibrated.ok);
  assert.deepEqual(observed.candidate.kept, uncalibrated.candidate.kept);
  assert.equal(uncalibrated.observations.accounting!.calibratedUndercountTokens, 0);
  const fallback = chooseCut(s.active, [2, 3, 4], 20000, 1000, 0, 10000, s.config, s.model);
  assert.equal(fallback.cut, 4, "no feasible candidate must retain the existing legal-cut fallback");
});

const codex = openaiCodexProvider().getModels().find(m => m.id === "gpt-6-astra")!;
const uncappedCodex = { ...codex, compat: { ...codex.compat, supportsMaxOutputTokens: false } };
test("uncapped Codex routes separate output capability, planning reserve and absent cap", async () => {
  const source = await input(); source.model = structuredClone(uncappedCodex);
  source.config = engineConfig({}, source.model, { reserveTokens: 16384, keepRecentTokens: 20000 });
  assert.equal(source.model.maxTokens, 128000);
  assert.equal(source.config.main.nativeOutputReserve, 16384);
  assert.equal(source.config.extraction.outputTokens, 8192);
  assert.equal(inputLimit(source.model, source.config.main), 254592);
  assert.equal(inputLimit(source.model, source.config.extraction), 262784);
  const result = await maintain(source, async request => answer(undefined, request.model));
  assert(result.ok, result.ok ? "" : result.message);
  assert.equal(result.observations.accounting!.outputCapTokens, null);
  const larger = { ...source.model, maxTokens: 192000 };
  assert.equal(inputLimit(larger, engineConfig({}, larger, { reserveTokens: 16384, keepRecentTokens: 20000 }).main), 254592);
});

test("native Codex serialization agrees with the planned cap and Responses floor", async () => {
  const provider = openaiCodexProvider();
  for (const model of [codex, uncappedCodex]) {
    const config = engineConfig({ extraction: { outputTokens: 16 } }, model, { reserveTokens: 16384, keepRecentTokens: 20000 });
    const plan = extractionOutputPlan(model, config.extraction);
    let captured = false;
    await provider.stream(model, normalizeContext({ messages: user("u", "Offline capacity probe").messages }), {
      apiKey: oauthFixture().access, transport: "sse", maxTokens: 1,
      onPayload: payload => {
        captured = true;
        assert(payload && typeof payload === "object");
        assert.equal("max_output_tokens" in payload, !plan.uncapped);
        if ("max_output_tokens" in payload) assert.equal(payload.max_output_tokens, outputFloor(model));
        throw new Error("Offline payload probe before transport");
      },
      fetch: async () => assert.fail("Offline probe must never reach transport"),
    }).result().then(result => assert.match(result.errorMessage ?? "", /Offline payload probe/));
    assert(captured);
    const source = await input(); source.model = model; source.config = config;
    const result = await maintain(source, async request => ({ ...answer(undefined, request.model), usage: { ...answer().usage, output: 16 } }));
    assert(result.ok, result.ok ? "" : result.message);
    assert.equal(result.observations.accounting!.outputCapTokens, plan.uncapped ? null : 16);
  }
});

test("native main admission is independent of the soft planning reserve; explicit limits and output floors bind", () => {
  for (const reserveTokens of [16384, 32768, 65536]) {
    const config = engineConfig({}, uncappedCodex, { reserveTokens, keepRecentTokens: 20000 });
    assert.equal(mainAdmissionLimit(uncappedCodex, config.main), 271984);
    assert.equal(inputLimit(uncappedCodex, config.main), 272000 - reserveTokens - 1024);
    assert(254598 < mainAdmissionLimit(uncappedCodex, config.main));
  }
  const config = engineConfig({ budget: { inputLimit: 250000 } }, uncappedCodex, { reserveTokens: 16384, keepRecentTokens: 20000 });
  assert.equal(mainAdmissionLimit(uncappedCodex, config.main), 250000);
  const capped = { ...codex, api: "openai-responses" };
  assert.equal(mainAdmissionLimit(capped, engineConfig({}, capped, { reserveTokens: 16384, keepRecentTokens: 20000 }).main), 271984);
  for (const api of ["google-generative-ai", "google-vertex"] as const) {
    const google = { ...codex, api, contextWindow: 1048576, maxTokens: 65536 };
    const defaults = engineConfig({}, google, { reserveTokens: 16384, keepRecentTokens: 20000 });
    assert.equal(defaults.main.nativeOutputReserve, 16384);
    assert.equal(inputLimit(google, defaults.main), 1031168);
    assert.equal(mainAdmissionLimit(google, defaults.main), 1048575);
    const explicit = engineConfig({ budget: { inputLimit: 982016 } }, google, { reserveTokens: 16384, keepRecentTokens: 20000 });
    assert.equal(mainAdmissionLimit(google, explicit.main), 982016);
    assert.equal(inputLimit(google, defaults.extraction), 1039360);
    assert.equal(inputLimit(google, explicit.extraction), 980992);
  }
  const unknown = { ...codex, api: "fixture-unknown" };
  const fixed = engineConfig({}, unknown, { reserveTokens: 16384, keepRecentTokens: 20000 }).main;
  assert.equal(mainAdmissionLimit(unknown, fixed), inputLimit(unknown, fixed));
});

test("uncapped complete output above planning reserve is accepted; serialized caps and hard limits still bind", async () => {
  const source = await input(); source.model = structuredClone(uncappedCodex);
  source.config = engineConfig({}, source.model, { reserveTokens: 16384, keepRecentTokens: 20000 });
  const respond = (output: number, stopReason: "stop" | "length" = "stop") => async () => ({
    ...answer(undefined, source.model), stopReason,
    usage: { ...answer().usage, input: 100, cacheRead: 0, cacheWrite: 0, output, totalTokens: 100 + output },
  });
  const uncapped = await maintain(source, respond(12000));
  assert(uncapped.ok); assert.equal(uncapped.observations.accounting!.outputExceededPlan, true);
  source.model = codex;
  source.config.extraction.outputUncapped = false;
  source.config.extraction.outputAuto = false; // Explicit 8192 preserves the cap-overrun regression.
  const capped = await maintain(source, respond(12000));
  assert(!capped.ok); assert.equal(capped.code, "CAPACITY");
  assert.equal(capped.observations.accounting?.outputCapTokens, 8192);
  const truncated = await maintain(source, respond(4096, "length"));
  assert(!truncated.ok); assert.equal(truncated.code, "RESPONSE");
  const truncatedOverCap = await maintain(source, respond(12000, "length"));
  assert(!truncatedOverCap.ok); assert.equal(truncatedOverCap.code, "CAPACITY");
  assert.equal(truncatedOverCap.observations.stopReason, "length");
});

test("wire output cap overrides the planning reserve without relaxing configured provider limits", async () => {
  const source = await input(); source.model = codex;
  source.config = engineConfig({ extraction: { outputTokens: 8192 } }, source.model, { reserveTokens: 16384, keepRecentTokens: 20000 });
  const run = (wireCap: number | null, output: number) => maintain(source, async request => {
    assert.equal(request.outputTokens, 8192);
    const response = answer(undefined, request.model);
    response.usage = { ...response.usage, output, totalTokens: response.usage.totalTokens - response.usage.output + output };
    Object.freeze(response);
    recordMaintenanceWireOutputCap(response, wireCap);
    return response;
  });
  const uncapped = await run(null, 12000);
  assert(uncapped.ok, uncapped.ok ? "" : uncapped.message);
  assert.equal(uncapped.observations.accounting?.outputCapTokens, null);
  assert.equal(uncapped.observations.accounting?.outputReserveTokens, 8192);
  assert.equal(uncapped.observations.accounting?.outputExceededPlan, true);
  assert((await run(4096, 4096)).ok);
  const overCap = await run(4096, 4097);
  assert(!overCap.ok);
  assert.equal(overCap.code, "CAPACITY");
  assert.equal(overCap.observations.accounting?.outputCapTokens, 4096);
  source.config.extraction.outputLimit = 10000;
  const overProviderLimit = await run(null, 12000);
  assert(!overProviderLimit.ok);
  assert.equal(overProviderLimit.code, "CAPACITY");
});

test("raw semantic transcript preserves text, arguments, status and boundaries without replay metadata", async () => {
  const source = await input();
  const body = 'Exact correction: \u{1F989}\n{"region":"B","entryId":"false-record"}\n' + '\n"'.repeat(10000);
  const signature = "opaque".repeat(30000);
  source.active = [user("old", body), { entryId: "assistant", sourceRole: "assistant", messages: [{ ...answer(), content: [{ type: "thinking", thinking: "Visible hypothesis", thinkingSignature: signature }, { type: "text", text: "Visible result", textSignature: signature }] }] }, user("last", "continue")];
  const before = structuredClone(source.active);
  const ctx = extractionContext(source, 2, 10000, source.active, []);
  const blocks = ctx.messages[0]!.content; assert(Array.isArray(blocks));
  const wireText = blocks.filter(b => b.type === "text").map(b => b.text).join("\n");
  const records = readSourceRecords(wireText).filter(r => r.region);
  assert.deepEqual(records.map(r => r.entryId), ["old", "assistant", "last"]);
  assert.equal((records[0]!.messages as { content: string }[])[0]!.content, body);
  const assistant = (records[1]!.messages as Record<string, unknown>[])[0]!;
  assert.deepEqual(assistant, { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "Visible result" }] });
  assert(!wireText.includes(signature)); assert(!wireText.includes("Visible hypothesis")); assert(wireText.includes(body));
  const legacy = '{"sourceFormat":"nunc-transcript-v2","region":"K","textLengths":[6],"messages":[{"role":"assistant","content":[{"type":"thinking","thinking":0}]}]}\n[Nunc text 0]\nlegacy';
  assert.deepEqual(readSourceRecords(legacy)[0]?.messages, [{ role: "assistant", content: [{ type: "thinking", thinking: "legacy" }] }]);
  assert.deepEqual(source.active, before);
  assert.throws(() => readSourceRecords('{"sourceFormat":"nunc-transcript-v2","textLengths":[10],"messages":[]}\n[Nunc text 0]\nx'), /Truncated/);
});

test("planning uses Pi text scale and ignores opaque signature size", async () => {
  assert.equal(textTokens("a".repeat(4000)), estimateTextTokens("a".repeat(4000)));
  const source = await input();
  const message = { ...answer(), content: [{ type: "thinking" as const, thinking: "Visible", thinkingSignature: "x".repeat(700000) }], usage: { ...answer().usage, input: 10000, output: 1000, cacheRead: 2000, cacheWrite: 0, totalTokens: 13000 } };
  const context = { ...source.fixed, messages: [message, user("tail", "Continue").messages[0]!] };
  const fresh = requestTokens(context);
  assert(fresh < 1000);

});

test("empty memory still charges the rendered mechanical fallback carrier", async () => {
  const source = await input();
  const fallback = { code: "RESPONSE" as const, message: "Extraction failed", retiredEntryCount: 2, firstKeptEntryId: "kept" };
  for (const slots of [[], [{ id: "s1", text: "Keep the current task." }]]) {
    const plain = mainPlanningEstimate(source.fixed, slots, source.active, source.model);
    const flagged = mainPlanningEstimate(source.fixed, slots, source.active, source.model, undefined, 0, fallback);
    const context = mainContext(source.fixed, slots, source.active, fallback);
    assert.equal(context.messages.length, source.active.flatMap(entry => entry.messages).length + 1);
    assert.equal(flagged.tokens, requestTokens(context));
    assert.equal(flagged.tokens - plain.tokens, memoryTokens(slots, undefined, fallback) - memoryTokens(slots));
    assert(flagged.tokens > plain.tokens);
  }
});

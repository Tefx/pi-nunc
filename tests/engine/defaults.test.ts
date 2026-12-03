import { test } from "node:test";
import type { Context } from "@earendil-works/pi-ai";
import assert from "node:assert/strict";
import { maintain } from "../../src/engine/engine.js";
import { chooseCut, extractionOutputPlan, inputLimit, memoryPlan, observeUsage, requestTokens } from "../../src/engine/accounting.js";
import { validateExtractionResponseCapacity } from "../../src/engine/index.js";
import { piComplete } from "../../src/engine/pi-model.js";
import { extractionContext, planExtractionRequest, reduceToolBodies, resolveExtractionRequest } from "../../src/engine/request.js";
import { engineConfig, parseConfig } from "../../src/pi/config.js";
import { answer, input, user } from "./fixtures.js";

async function automatic() {
  const source = await input(); source.model.maxTokens = 64000; source.model.contextWindow = 98304;
  source.config = engineConfig({}, source.model, { reserveTokens: 16384, keepRecentTokens: 8000 });
  return source;
}
test("omitted and explicit auto preserve defaults, explicit numeric remains fixed", async () => {
  const s = await automatic();
  assert.deepEqual(engineConfig(parseConfig({ extraction: { outputTokens: "auto" } }), s.model, { reserveTokens: 16384, keepRecentTokens: 8000 }), s.config);
  assert.equal(s.config.extraction.toolResults, "auto"); assert.equal(s.config.memory.targetTokens, 8192);
  assert.equal(s.config.memory.fraction, .1); assert.equal(s.config.memory.hardMaxTokens, undefined);
  assert.equal(s.config.keepRecentFraction, .5); assert.equal(s.config.growthTokens, 1024);
  const fixed = engineConfig(parseConfig({ extraction: { outputTokens: 8192, toolResults: "auto" } }), s.model, { reserveTokens: 16384, keepRecentTokens: 8000 });
  assert.equal(fixed.extraction.outputAuto, undefined); assert.equal(fixed.extraction.outputTokens, 8192); assert.equal(fixed.extraction.toolResults, "auto");
  assert.throws(() => parseConfig({ extraction: { outputTokens: "32768" } }));
});
test("complete frozen source, IDs, tools, media, wrapping and extras determine ample, limited and insufficient auto cap", async () => {
  for (const headroom of [50000, 17280, 8192, 8191]) {
    const s = await automatic();
    s.fixed.tools.push({ name: "extra", description: "definition".repeat(400), parameters: { type: "object" } });
    s.memory.slots = [{ id: "s1", text: "Material relation A belongs to B" }];
    s.active[2]!.messages = [{ role: "user", content: [{ type: "text", text: "continue" }, { type: "image", data: "AAAA", mimeType: "image/png" }], timestamp: 0 }];
    s.config.extraction.extraInputTokens = 411; s.config.imageTokens = 2048;
    s.config.triggerTokens = 10000; s.config.main.nativeOutputReserve = 1;
    const plan = memoryPlan(s.fixed, s.model, s.config, s.memory.slots);
    const context = extractionContext(s, 2, plan.organizingTarget, s.active, [], s.model.maxTokens);
    const completeInput = requestTokens(context, 2048) + 411;
    s.model.contextWindow = completeInput + 1024 + headroom;
    s.config.triggerTokens = Math.min(s.config.triggerTokens, s.model.contextWindow - 2048);
    let calls = 0;
    const result = await maintain(s, async request => {
      calls++;
      const tokens = requestTokens(request.context, 2048) + 411;
      assert.equal(request.outputTokens, Math.min(32768, s.model.maxTokens, s.model.contextWindow - tokens - 1024));
      assert.match(request.context.systemPrompt!, new RegExp(`Serialized output cap: ${String(request.outputTokens).padStart(5, "0")}`));
      return answer({ add: [], remove: [], priority: ["s1"], required: ["s1"] }, request.model);
    });
    if (headroom < 8192) { assert(!result.ok); assert.equal(result.code, "CAPACITY"); assert.equal(calls, 0); }
    else { assert(result.ok, result.ok ? "" : result.message); assert.equal(calls, 1); assert.equal(result.observations.accounting!.outputReserveTokens, Math.min(32768, s.model.maxTokens, headroom)); assert.equal(result.observations.omissions.length, 0); }
  }
});
test("maintenance validates explicit thinking after the automatic output cap resolves", async () => {
  const s = await input();
  s.model = { ...s.model, api: "google-generative-ai", provider: "google", id: "gemini-2.5-flash", reasoning: true,
    contextWindow: 25000, maxTokens: 65536 };
  s.active = [user("old", "Older task"), user("latest", "Continue")];
  s.config = engineConfig({}, s.model, { reserveTokens: 4000, keepRecentTokens: 0 });
  s.thinking = "high";
  const extraction = { model: s.model, budget: s.config.extraction };
  const rejected = await maintain({ ...s, extraction: { ...extraction, thinkingMode: "explicit" } },
    async () => assert.fail("an incompatible resolved cap must not invoke complete"));
  assert(!rejected.ok);
  assert.equal(rejected.code, "CONFIG");
  assert.equal(rejected.observations.requests, 0);
  assert.equal(rejected.observations.accounting?.outputDesiredTokens, 32768);
  const cap = rejected.observations.accounting!.outputReserveTokens;
  assert(cap >= 8192 && cap < 24576);

  const complete = piComplete({ complete: async (model, _context, options) => {
    assert.equal(options?.maxTokens, cap);
    assert(options && "thinking" in options);
    assert.deepEqual(options.thinking, { enabled: true, budgetTokens: cap - 1024 });
    return answer(undefined, model);
  } }, s.thinking);
  for (const inherited of [s, { ...s, extraction: { ...extraction, thinkingMode: "inherited" as const } }]) {
    const result = await maintain(inherited, complete);
    assert(result.ok, result.ok ? "" : result.message);
    assert.equal(result.observations.requests, 1);
  }
});

test("capability, independent input/output limits, explicit numbers and uncapped native route retain their meanings", async () => {
  const s = await automatic();
  const build = (cap: number) => extractionContext(s, 2, 8192, s.active, [], cap);
  let r = resolveExtractionRequest(s, build);
  assert.equal(r.outputTokens, 32768); assert.equal(r.outputDesiredTokens, 32768); assert.equal(r.outputLimitedBy, "capability");
  s.config.extraction.outputLimit = 48000;
  r = resolveExtractionRequest(s, build); assert.equal(r.outputTokens, 32768); assert.equal(r.outputLimitedBy, "capability");
  s.config.extraction.outputLimit = 4000;
  r = resolveExtractionRequest(s, build); assert.equal(r.outputTokens, 4000);
  delete s.config.extraction.outputLimit; s.config.extraction.outputAuto = false; s.config.extraction.outputTokens = 16000;
  r = resolveExtractionRequest(s, build); assert.equal(r.outputTokens, 16000);
  s.config.extraction.inputLimit = 10; assert.throws(() => resolveExtractionRequest(s, build), (e: unknown) => e instanceof Error && "code" in e && e.code === "CAPACITY");
  delete s.config.extraction.inputLimit; s.config.extraction.outputAuto = true; s.config.extraction.outputTokens = 8192;
  s.model.api = "openai-codex-responses";
  s.model.compat = {};
  r = resolveExtractionRequest(s, build);
  assert.equal(r.outputTokens, 32768);
  assert.equal(r.outputCapTokens, 32768, "Pi 1.7 Codex emits a native cap by default");
  for (const api of ["openai-codex-responses", "openai-responses"] as const) {
    s.model.api = api;
    s.model.compat = { supportsMaxOutputTokens: false };
    r = resolveExtractionRequest(s, build); assert.equal(r.outputTokens, 8192); assert.equal(r.outputCapTokens, null);
  }
  s.model.compat = {};
  s.config.extraction.outputUncapped = true; // Host observed an uncapped native route.
  r = resolveExtractionRequest(s, build); assert.equal(r.outputTokens, 8192); assert.equal(r.outputCapTokens, null);
});
test("six-digit model capability retains the bounded automatic cap and explicit output can exceed it", async () => {
  const s = await automatic(); s.model.maxTokens = 128000; s.model.contextWindow = 100000;
  s.config.extraction.extraInputTokens = 300;
  const build = (cap: number) => extractionContext(s, 2, 8192, s.active, [], cap);
  const before = structuredClone(s.active), r = resolveExtractionRequest(s, build);
  assert.equal(r.outputDesiredTokens, 32768); assert.equal(r.outputLimitedBy, "capability");
  assert.equal(r.outputTokens, 32768);
  s.config.extraction.outputAuto = false; s.config.extraction.outputTokens = 48000;
  assert.equal(resolveExtractionRequest(s, build).outputTokens, 48000);
  assert.equal(r.extractionTokens, requestTokens(r.context) + 300);
  assert(r.extractionTokens + r.outputTokens + s.config.extraction.safetyTokens <= s.model.contextWindow);
  assert.deepEqual(s.active, before);
});
test("resolving a measured request refreshes the reserve without rebuilding or recounting its messages", async () => {
  const s = await automatic();
  const model = { ...s.model, id: "maintenance", contextWindow: 25000 };
  const budget = { ...s.config.extraction, extraInputTokens: 260 };
  s.extraction = { model, budget };
  let builds = 0, counts = 0;
  const plan = planExtractionRequest(s, 2, 8192, s.active, inputLimit(model, extractionOutputPlan(model, budget).budget), {
    extractionContext: (...args) => { builds++; return extractionContext(...args); }, reduceToolBodies,
  }, (context, imageTokens) => { counts++; return requestTokens(context, imageTokens); });
  const resolved = resolveExtractionRequest(s, plan);
  assert.equal(resolved.context.messages, plan.context.messages);
  assert.equal(resolved.extractionTokens, requestTokens(resolved.context) + budget.extraInputTokens);
  assert.equal(resolved.outputLimitedBy, "window");
  assert.match(plan.context.systemPrompt!, /Serialized output cap: 32768 tokens/);
  assert(resolved.context.systemPrompt!.includes(`Serialized output cap: ${String(resolved.outputTokens).padStart(5, "0")} tokens`));
  assert.equal(builds, 1); assert.equal(counts, 1);
});

test("caller-added UI cleanup instruction is counted before resolving cap", async () => {
  const s = await automatic(); const normal = resolveExtractionRequest(s, cap => extractionContext(s, 2, 8192, s.active, [], cap));
  s.model.contextWindow = normal.extractionTokens + 1024 + 10000;
  let augmentedMessages: Context["messages"] | undefined;
  const extra = resolveExtractionRequest(s, cap => {
    const ctx = extractionContext(s, 2, 8192, s.active, [], cap);
    ctx.messages.push({ role: "user", content: "exact proposed M / cleanup only".repeat(100), timestamp: 0 }); augmentedMessages = ctx.messages; return ctx;
  });
  assert.equal(extra.context.messages, augmentedMessages);
  assert(extra.outputTokens < 10000); assert(extra.outputTokens >= 8192);
  assert.throws(() => validateExtractionResponseCapacity(s, extra, observeUsage({ ...answer().usage, output: extra.outputTokens + 1 })),
    { code: "CAPACITY" }, "UI cleanup uses its own serialized cap, even below the native model limit");
  assert.doesNotThrow(() => validateExtractionResponseCapacity(s, extra, observeUsage({ ...answer().usage, output: extra.outputTokens })));
});
test("nearest legal neighbor retains a larger contiguous suffix only with growth room", async () => {
  const s = await input(); s.active = [user("a", "x".repeat(400)), user("b", "x".repeat(400)), user("c", "x".repeat(400)), user("d", "x".repeat(400))];
  const lower = chooseCut(s.active, [1, 2, 3], 0, 0, 0, 10000, s.config);
  const next = chooseCut(s.active, [1, 2], 0, 0, 0, 10000, s.config);
  const midpoint = (lower.keptTokens + next.keptTokens) / 2;
  assert.equal(chooseCut(s.active, [1, 2, 3], 0, 0, midpoint + 1, 10000, s.config).cut, 2);
  assert.equal(chooseCut(s.active, [1, 2, 3], 0, 0, midpoint - 1, 10000, s.config).cut, 3);
  assert.equal(chooseCut(s.active, [1, 2, 3], 0, 0, midpoint + 1, next.keptTokens + s.config.growthTokens - 1, s.config).cut, 3);
});
test("auto length/partial JSON or cancellation never retries or produces a candidate", async () => {
  for (const kind of ["length", "partial", "cancel"]) {
    const s = await automatic(); const before = structuredClone({ memory: s.memory, active: s.active }); let calls = 0; const controller = new AbortController(); s.signal = controller.signal;
    const result = await maintain(s, async request => {
      calls++; if (kind === "cancel") controller.abort();
      return { ...answer(undefined, request.model), ...(kind === "length" ? { stopReason: "length" } : {}), ...(kind === "partial" ? { content: [{ type: "text", text: '{"add":[' }] } : {}) };
    });
    assert(!result.ok); assert.equal(calls, 1); assert.equal(result.observations.requests, 1);
    assert.deepEqual({ memory: s.memory, active: s.active }, before);
  }
});

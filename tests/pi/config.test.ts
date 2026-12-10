import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCurrentSystemPrompt } from "@earendil-works/pi-ai";
import { parseConfig, parseNuncSettings, engineConfig, loadSettingsManager, readConfig, resolveMemoryTools, resolveToolResultCleanup, validateNuncSettings } from "../../src/pi/config.js";
import { model, user, assistant, tool } from "../engine/fixtures.js";
import { clearSessionModelOverride, extractionBudget, getSessionModelOverride, mergeSettingsConfig, parseModelSelector,
  resolveExtractionModel, resolveExtractionSelection, setSessionModelOverride, type HostSettingsBinding } from "../../src/pi/index.js";
import { chooseCut, inputLimit, memoryPlan } from "../../src/engine/accounting.js";
import { legalCuts, validateConfig } from "../../src/engine/validation.js";
import { fixture, memoryPatch, preparedSurface } from "./fixtures.js";

for (const config of [null, [], { unknown: 1 }, { policyFile: "" }, { memory: { fraction: 1 } }, { memory: { fraction: -1 } }, { memory: { maxTokens: 0 } }, { memory: { targetTokens: 0 } }, { memory: { targetTokens: -1 } }, { memory: { targetTokens: 1.5 } }, { rolling: { keepRecentFraction: 0 } }, { rolling: { keepRecentFraction: 1 } }, { rolling: { keepRecentFraction: -0.1 } }, { rolling: { keepRecentFraction: 1.5 } }, { rolling: { keepRecentFraction: "0.5" } }, { extraction: { toolResults: "never" } }, { extraction: { outputTokens: 1.5 } }, { budget: { inputLimit: -1 } }, { budget: { extraMainInputTokens: -1 } }]) {
  test(`invalid configuration rejected: ${JSON.stringify(config)}`, () => assert.throws(() => parseConfig(config)));
}
test("extraction settings merge by leaf and share CLI schema validation", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "nunc-extraction-config-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const globalNunc = { memory: { fraction: 0.2, targetTokens: 1000 }, rolling: { keepRecentFraction: 0.6, targetTokens: 700 },
    model: "openrouter/openai/gpt-6.2-sol:low", models: ["session", "other/model"],
    extraction: { headTailChars: 300 }, budget: { safetyTokens: 512, growthTokens: 300 } };
  const projectNunc = { model: "session:medium", memory: { targetTokens: 500 }, rolling: { targetTokens: 400 }, budget: { growthTokens: 200 } };
  const layers = { globalNunc, projectNunc, projectTrusted: true };
  const combined = { memory: { fraction: 0.2, targetTokens: 500 }, rolling: { keepRecentFraction: 0.6, targetTokens: 400 },
    model: "session:medium", models: globalNunc.models, extraction: { headTailChars: 300 }, budget: { safetyTokens: 512, growthTokens: 200 } };
  assert.deepEqual(mergeSettingsConfig(parseNuncSettings(globalNunc), parseNuncSettings(projectNunc)), combined);
  assert.deepEqual(readConfig(undefined, cwd, layers).config, combined);
  assert.deepEqual(readConfig(undefined, cwd, { ...layers, projectTrusted: false }).config, globalNunc);
  for (const models of [[], ["session:low"]]) {
    assert.deepEqual(readConfig(undefined, cwd, { ...layers, projectNunc: { ...projectNunc, models } }).config, { ...combined, models });
  }
  assert.deepEqual(mergeSettingsConfig(parseNuncSettings(globalNunc), parseNuncSettings({ models: undefined, model: undefined })), globalNunc);
  const cli = { model: "other/model:max", models: [] };
  const file = join(cwd, "nunc.json");
  await writeFile(file, JSON.stringify(cli));
  assert.deepEqual(readConfig("nunc.json", cwd, layers).config, cli);
  for (const [key, selector] of [["model", "other/model"], ["thinking", "low"], ["retiringHeadTailChars", 20]] as const) {
    const rejected = { extraction: { [key]: selector } };
    const error = { code: "CONFIG", message: `Unknown extraction.${key}` };
    await writeFile(file, JSON.stringify(rejected));
    assert.throws(() => readConfig("nunc.json", cwd, layers), error);
    assert.throws(() => parseNuncSettings(rejected), error);
  }
});

test("model selector grammar preserves opaque colon IDs and normalizes surrounding whitespace", () => {
  assert.deepEqual(parseModelSelector(" session "), { kind: "session", canonical: "session" });
  for (const thinking of ["off", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    assert.deepEqual(parseModelSelector(` session:${thinking} `), { kind: "session", canonical: `session:${thinking}`, thinking });
  }
  assert.deepEqual(parseModelSelector(" openrouter / org/model:free:low "), {
    kind: "model", canonical: "openrouter/org/model:free:low", provider: "openrouter", rest: "org/model:free:low" });
  for (const value of [null, 4, "", "default", "bare", "/model", "provider/ ", "open ai/model", "openai/m odel",
    "openai/model: low", "openai/model:", "openai/:low", "openai/model::low", "session :low", "session:", "session:fast", "session:low:high"]) {
    assert.throws(() => parseModelSelector(value, "selection"), { code: "CONFIG", message: /Invalid selection/ });
    assert.throws(() => parseConfig({ model: value }), { code: "CONFIG", message: /Invalid nunc\.model/ });
    assert.throws(() => parseConfig({ models: ["session", value] }), { code: "CONFIG", message: /Invalid nunc\.models\[1\]/ });
  }
  for (const models of ["session", null, {}, new Array(1)]) assert.throws(() => parseConfig({ models }), { code: "CONFIG", message: /Invalid nunc\.models/ });
  const settings = { model: " session:low ", models: ["acme / model", "session", "acme/model", " acme / model:low ", "session "] };
  assert.deepEqual(parseConfig(settings), { model: "session:low", models: ["acme/model", "session", "acme/model:low"] });
  assert.equal(settings.model, " session:low ");
  assert.deepEqual(parseConfig({ models: [] }), { models: [] });
});

test("exact colon IDs win before the final thinking suffix is interpreted", () => {
  const free = { ...model, api: "openai-responses", provider: "openrouter", id: "org/model:free", reasoning: true };
  const bedrock = { ...model, api: "bedrock-converse-stream", provider: "amazon-bedrock", id: "anthropic.model-v1:0" };
  const ollama = { ...model, api: "openai-completions", provider: "ollama", id: "qwen3:32b" };
  const suffixId = { ...free, id: "org/model:free:high" };
  const ctx = { model, thinkingLevel: "off" as const, modelRegistry: { getAll: () => [free, bedrock, ollama, suffixId] } };
  for (const expected of [free, bedrock, ollama, suffixId]) {
    const selector = `${expected.provider}/${expected.id}`;
    assert.equal(resolveExtractionModel({ model: selector }, ctx), expected);
    const selection = resolveExtractionSelection({ model: selector }, ctx);
    assert.equal(selection.inherited, true);
    assert.equal(selection.configuredThinking, undefined);
  }
  const selected = resolveExtractionSelection({ model: "openrouter/org/model:free:low" }, ctx);
  assert.deepEqual(selected.model, free);
  assert.equal(selected.thinking, "low");
  assert.equal(selected.inherited, false);
  for (const resolve of [resolveExtractionModel, resolveExtractionSelection]) {
    const selector = "openrouter/org/model:free:fast";
    assert.throws(() => resolve({ model: selector }, ctx), { code: "CONFIG", message: `Invalid thinking level "fast" in model selector "${selector}"` });
    for (const missing of ["openrouter/unknown:fast", "openrouter/unknown:low"]) {
      assert.throws(() => resolve({ model: missing }, ctx), { code: "CONFIG", message: `Unknown extraction model: ${missing}` });
    }
  }
  const live = { ...ctx, model: free, modelRegistry: { getAll: () => [suffixId] } };
  assert.equal(resolveExtractionModel({ model: "openrouter/org/model:free" }, live), free);
  assert.equal(resolveExtractionModel({ model: "openrouter/org/model:free:low" }, live), free);
  assert.equal(resolveExtractionModel({ model: "openrouter/org/model:free:high" }, live), suffixId);
  assert.throws(() => resolveExtractionModel({ model: "session" }, { ...ctx, model: undefined }), { code: "CONFIG", message: /No session model/ });
  assert.throws(() => resolveExtractionModel({ model: "session:off" }, { ...ctx, model: { ...model, api: "pi-virtual" } }),
    { code: "CONFIG", message: "Extraction requires a physical model, not a pi-virtual model" });
});

test("session overrides precede config, isolate session and manager identities, and survive module re-evaluation", async () => {
  let sessionId = "session-a";
  const sessionManager = { getSessionId: () => sessionId };
  const independentManager = { getSessionId: sessionManager.getSessionId };
  const session = { ...model, api: "openai-completions", reasoning: true };
  const worker = { ...session, provider: "acme", id: "worker" };
  const ctx = { model: session, thinkingLevel: "medium" as const, sessionManager, modelRegistry: { getAll: () => [worker] } };
  const config = parseConfig({ model: "session:low", models: ["session:high"] });
  const selected = () => resolveExtractionSelection(config, ctx);
  const fallback = resolveExtractionSelection({ models: ["session:high"] }, ctx);
  assert.equal(fallback.source, "default");
  assert.equal(fallback.selector, undefined);
  assert.equal(fallback.thinking, "medium");
  assert.equal(selected().source, "config");
  assert.equal(selected().selector, "session:low");
  assert.equal(selected().thinking, "low");
  assert.equal(setSessionModelOverride(sessionManager, sessionId, " session "), "session");
  assert.throws(() => setSessionModelOverride(sessionManager, sessionId, "default"), { code: "CONFIG" });
  assert.equal(selected().source, "override");
  assert.equal(selected().selector, "session");
  assert.equal(selected().inherited, true);
  assert.equal(selected().thinking, "medium");
  const explicit = resolveExtractionSelection(config, ctx, " acme / worker:off ");
  assert.equal(explicit.source, "override");
  assert.equal(explicit.selector, "acme/worker:off");
  assert.deepEqual(explicit.model, worker);
  assert.equal(explicit.thinking, "off");
  assert.equal(explicit.inherited, false);
  assert.equal(getSessionModelOverride(sessionManager, sessionId), "session", "preview never changes the active override");

  const reloadUrl = new URL("../../src/pi/config.js?selector-reload", import.meta.url);
  const reload: typeof import("../../src/pi/config.js") = await import(reloadUrl.href);
  assert.notEqual(reload.getSessionModelOverride, getSessionModelOverride);
  assert(Object.getOwnPropertyDescriptor(globalThis, Symbol.for("pi-nunc.session-model-overrides.v1"))?.value instanceof WeakMap);
  assert.equal(reload.getSessionModelOverride(sessionManager, sessionId), "session");
  assert.equal(reload.getSessionModelOverride(independentManager, sessionId), undefined);
  assert.equal(resolveExtractionSelection(config, { ...ctx, sessionManager: independentManager }).source, "config");
  sessionId = "session-b";
  assert.equal(selected().source, "config");
  reload.setSessionModelOverride(sessionManager, sessionId, "acme/worker:off");
  assert.equal(resolveExtractionModel(config, ctx), worker);
  assert.equal(selected().thinking, "off");
  assert.equal(selected().inherited, false);
  assert.equal(clearSessionModelOverride(sessionManager, "session-a"), true);
  assert.equal(reload.clearSessionModelOverride(sessionManager, "session-a"), false);
  assert.equal(selected().source, "override");
  assert.equal(reload.clearSessionModelOverride(sessionManager, sessionId), true);
  assert.equal(selected().source, "config");
});

test("extraction budget validates the execution model without borrowing main compaction settings", () => {
  const main = { ...model, maxTokens: 4096 };
  const execution = { ...main, provider: "other", id: "org/large", contextWindow: 20000, maxTokens: 12000 };
  const config = parseConfig({ model: " other / org/large ", extraction: { outputTokens: 10000 },
    budget: { safetyTokens: 512, extraMainInputTokens: 43, extraExtractionInputTokens: 29 } });
  const settings = { reserveTokens: 36000, keepRecentTokens: 100 };
  assert.equal(engineConfig(config, main, settings).main.outputTokens, 4096);
  for (const selector of [undefined, "session", "session:low", ` ${main.provider} / ${main.id} `, `${main.provider}/${main.id}:low`]) {
    const configured = { ...config, ...(selector === undefined ? { model: undefined } : { model: selector }) };
    assert.throws(() => engineConfig(parseConfig(configured), main, settings), { code: "CONFIG" });
  }
  assert.throws(() => engineConfig(config, execution, settings), /reserveTokens/);
  const budget = extractionBudget(config, execution, true);
  assert.deepEqual(budget, { outputTokens: 10000, outputUncapped: true, safetyTokens: 512, extraInputTokens: 29, toolResults: "auto", headTailChars: 200 });
  assert.equal(inputLimit(execution, budget), 9488);
  const selection = resolveExtractionSelection(config, { model: main, thinkingLevel: "off", modelRegistry: { getAll: () => [main, execution] } });
  assert.deepEqual(selection.model, execution);
  assert.equal(selection.budget.outputTokens, 10000);
  assert.throws(() => extractionBudget(config, main), { code: "CONFIG" });
  const colonModel = { ...main, id: `${main.id}:free` };
  assert.throws(() => engineConfig({ ...config, model: `${colonModel.provider}/${colonModel.id}` }, colonModel, settings), { code: "CONFIG" });
});

test("extraction selection preserves the live model and distinguishes inherited from explicit thinking", () => {
  const session = { ...model, baseUrl: "https://session.example.com", reasoning: true };
  const cross = { ...model, api: "openai-responses", provider: "other", id: "org/reasoner", reasoning: true };
  const nonReasoning = { ...cross, id: "plain", reasoning: false };
  const noRaw = { ...cross, id: "no-raw", api: "mistral-conversations" };
  const geminiPro = { ...cross, id: "gemini-2.5-pro", api: "google-generative-ai" };
  const virtual = { ...cross, id: "router", api: "pi-virtual" };
  const ctx = { model: session, thinkingLevel: "xhigh" as const,
    modelRegistry: { getAll: () => [{ ...session, contextWindow: 1000 }, { ...cross, provider: "different" }, cross, nonReasoning, noRaw, geminiPro, virtual] } };
  const fallback = resolveExtractionSelection({}, ctx);
  assert.deepEqual(fallback.model, session);
  assert.notEqual(fallback.model, session);
  assert.equal(fallback.thinking, "xhigh");
  assert.equal(fallback.inherited, true);
  const matching = resolveExtractionSelection({ model: ` ${session.provider} / ${session.id} ` }, ctx);
  assert.deepEqual(matching.model, session);
  const configuredModel = `${cross.provider}/${cross.id}`;
  const inherited = resolveExtractionSelection({ model: configuredModel }, ctx);
  assert.deepEqual(inherited.model, cross);
  assert.notEqual(inherited.model, cross);
  assert.equal(inherited.thinking, "high");
  assert.equal(inherited.configuredThinking, undefined);
  const selector = `${configuredModel}:medium`;
  const explicit = resolveExtractionSelection({ model: selector }, ctx);
  assert.deepEqual({ ...explicit, model: undefined, budget: undefined }, { source: "config", selector,
    configuredModel, configuredThinking: "medium", inherited: false, thinking: "medium", model: undefined, budget: undefined });
  for (const selected of [nonReasoning, noRaw]) assert.equal(resolveExtractionSelection({ model: `${selected.provider}/${selected.id}` }, ctx).thinking, undefined);
  const off = { ...ctx, thinkingLevel: "off" as const };
  assert.equal(resolveExtractionSelection({ model: configuredModel }, off).thinking, "off");
  assert.equal(resolveExtractionSelection({ model: "other/no-raw" }, off).thinking, undefined);
  for (const model of ["missing/model", "other/router", `${configuredModel}:xhigh`, "other/plain:low", "other/no-raw:low", "other/gemini-2.5-pro:off"]) {
    assert.throws(() => resolveExtractionSelection(parseConfig({ model }), ctx), { code: "CONFIG" });
  }
  assert.throws(() => resolveExtractionSelection({ model: "session:high" }, { ...ctx, model: nonReasoning }), { code: "CONFIG", message: /unsupported/ });
});

test("explicit Gemini 2.5 thinking is validated against the desired automatic cap, not the floor", () => {
  const flash = { ...model, api: "google-generative-ai", provider: "google", id: "gemini-2.5-flash", reasoning: true, maxTokens: 65536 };
  const pro = { ...flash, id: "gemini-2.5-pro" };
  const ctx = { model, thinkingLevel: "off" as const, modelRegistry: { getAll: () => [flash, pro] } };
  for (const { thinking, outputTokens } of [{ thinking: "high", outputTokens: "auto" }, { thinking: "high" }, { thinking: "medium" }]) {
    const selected = resolveExtractionSelection(parseConfig({ model: `google/gemini-2.5-flash:${thinking}`, extraction: { outputTokens } }), ctx);
    assert.equal(selected.budget.outputTokens, 8192);
    assert.equal(selected.budget.outputAuto, true);
    assert.equal(selected.inherited, false);
    assert.equal(selected.thinking, thinking);
  }
  for (const [model, outputTokens, message] of [
    ["google/gemini-2.5-flash:max", "auto", /unsupported/i],
    ["google/gemini-2.5-pro:off", "auto", /positive thinking budget/],
    ["google/gemini-2.5-pro:high", "auto", /below maxOutputTokens/],
    ["google/gemini-2.5-flash:high", 8192, /below maxOutputTokens/],
  ] as const) {
    assert.throws(() => resolveExtractionSelection(parseConfig({ model, extraction: { outputTokens } }), ctx), { code: "CONFIG", message });
  }
});

test("actual host settings drive H, memory/keep configuration and stock output/thinking upper bounds", () => {
  const config = parseConfig({ memory: { fraction: 0.2, maxTokens: 400 }, rolling: { keepRecentFraction: 0.5 }, extraction: { toolResults: "full", outputTokens: 1024 } });
  const first = engineConfig(config, model, { reserveTokens: 36000, keepRecentTokens: 100 });
  assert.equal(first.triggerTokens, 24000); assert.deepEqual(first.memory, { fraction: 0.2, maxTokens: 400, targetTokens: 8192 });
  assert.equal(first.keepRecentFraction, 0.5); assert.equal(first.extraction.outputTokens, 1024);
  assert.equal(first.main.outputTokens, model.maxTokens);
  const second = engineConfig(config, { ...model, contextWindow: 45000 }, { reserveTokens: 36000, keepRecentTokens: 100 });
  assert.equal(second.triggerTokens, 9000); assert(second.triggerTokens < first.triggerTokens);
  const belowMax = engineConfig({}, model, { reserveTokens: 1000, keepRecentTokens: 1 });
  assert.equal(belowMax.triggerTokens, 59000); assert.equal(belowMax.main.outputTokens, model.maxTokens);
  assert(belowMax.triggerTokens > model.contextWindow - model.maxTokens);
  assert.throws(() => engineConfig({}, model, { reserveTokens: 60000, keepRecentTokens: 1 }));
  assert.throws(() => engineConfig({}, model, { reserveTokens: 59900, keepRecentTokens: 100 }));
  assert.deepEqual(readConfig(undefined, "/unused"), { config: {} });
});

test("default rolling.keepRecentFraction resolves to 0.5; explicit overrides preserve 0.67 without altering non-target budgets", () => {
  const hostSettings = { reserveTokens: 36000, keepRecentTokens: 100 };
  const defaultEmpty = engineConfig({}, model, hostSettings);
  assert.equal(defaultEmpty.keepRecentFraction, 0.5);

  const defaultRollingEmpty = engineConfig({ rolling: {} }, model, hostSettings);
  assert.equal(defaultRollingEmpty.keepRecentFraction, 0.5);

  const explicit67 = engineConfig({ rolling: { keepRecentFraction: 0.67 } }, model, hostSettings);
  assert.equal(explicit67.keepRecentFraction, 0.67);

  const explicit25 = engineConfig({ rolling: { keepRecentFraction: 0.25 } }, model, hostSettings);
  assert.equal(explicit25.keepRecentFraction, 0.25);

  // Non-target budgets are strictly preserved between default 0.5 and explicit 0.67
  assert.equal(defaultEmpty.triggerTokens, explicit67.triggerTokens);
  assert.deepEqual(defaultEmpty.memory, explicit67.memory);
  assert.equal(defaultEmpty.growthTokens, explicit67.growthTokens);
  assert.deepEqual(defaultEmpty.main, explicit67.main);
  assert.deepEqual(defaultEmpty.extraction, explicit67.extraction);
  assert.equal(defaultEmpty.imageTokens, explicit67.imageTokens);
});

test("retention budget formula computes keepTarget = floor(q * (available - memoryLimit)) for default 0.5 vs explicit 0.67", () => {
  const fixed = { systemPrompt: "Task prompt.", tools: [] };
  const hostSettings = { reserveTokens: 36000, keepRecentTokens: 100 };
  const cfgDefault = engineConfig({}, model, hostSettings);
  const cfgExplicit = engineConfig({ rolling: { keepRecentFraction: 0.67 } }, model, hostSettings);

  const planDefault = memoryPlan(fixed, model, cfgDefault);
  const planExplicit = memoryPlan(fixed, model, cfgExplicit);

  // Trigger, fixedTokens, available, and memoryLimit remain identical
  assert.equal(planDefault.effectiveTrigger, planExplicit.effectiveTrigger);
  assert.equal(planDefault.fixedTokens, planExplicit.fixedTokens);
  assert.equal(planDefault.available, planExplicit.available);
  assert.equal(planDefault.memoryLimit, planExplicit.memoryLimit);

  // Formula check
  assert.equal(planDefault.keepTarget, hostSettings.keepRecentTokens);
  assert.equal(planExplicit.keepTarget, Math.floor(0.67 * (planExplicit.available - planExplicit.memoryLimit)));
  assert(planDefault.keepTarget < planExplicit.keepTarget);
});

test("proportional default target follows H, honors host minimum, and caps large windows", () => {
  for (const [window, reserve, recent, expected] of [[272000, 16384, 20000, 20000], [1000000, 16384, 20000, 20000], [60000, 36000, 7000, 7000], [400000, 16384, 8000, 8000], [272000, 16384, 1, 32768], [60000, 36000, 1, 3600]]) {
    const m = { ...model, contextWindow: window! };
    const settings = { reserveTokens: reserve!, keepRecentTokens: recent! };
    assert.equal(engineConfig({}, m, settings).keepRecentTargetTokens, expected);
    assert.equal(engineConfig({ rolling: { targetTokens: 1234 } }, m, settings).keepRecentTargetTokens, 1234);
    assert.equal(engineConfig({ rolling: { keepRecentFraction: 0.67 } }, m, settings).keepRecentTargetTokens, undefined);
    assert.equal(engineConfig({ rolling: { targetTokens: 1234, keepRecentFraction: 0.67 } }, m, settings).keepRecentTargetTokens, 1234);
  }
});

test("default retention honors host recent tokens within feasible space; explicit fraction opts out", () => {
  const fixed = { systemPrompt: "Task prompt.", tools: [] };
  const settings = { reserveTokens: 27000, keepRecentTokens: 20000 };
  const cfg = engineConfig({}, model, settings);
  const plan = memoryPlan(fixed, model, cfg);
  assert.equal(cfg.keepRecentTokens, settings.keepRecentTokens);
  assert.equal(cfg.hostKeepRecentTokens, settings.keepRecentTokens);
  assert(plan.keepTarget > Math.floor(cfg.keepRecentFraction * (plan.available - plan.memoryReserveTokens)));
  assert.equal(plan.keepTarget, settings.keepRecentTokens);
  const largeMemory = [{ id: "s1", text: "Current necessary state. ".repeat(2000) }];
  const constrained = memoryPlan(fixed, model, cfg, largeMemory);
  const feasible = Math.max(0, constrained.available - constrained.memoryReserveTokens - cfg.growthTokens);
  assert(feasible < settings.keepRecentTokens);
  assert.equal(constrained.keepTarget, Math.max(
    Math.floor(cfg.keepRecentFraction * Math.max(0, constrained.available - constrained.memoryReserveTokens)), feasible));
  for (const fraction of [0.5, 0.67]) {
    const explicit = engineConfig({ rolling: { keepRecentFraction: fraction } }, model, settings);
    assert.equal(explicit.keepRecentTokens, undefined);
    assert.equal(explicit.hostKeepRecentTokens, settings.keepRecentTokens);
    const planned = memoryPlan(fixed, model, explicit);
    assert.equal(planned.keepTarget, Math.floor(fraction * (planned.available - planned.memoryReserveTokens)));
  }
  for (const invalid of [-1, 0.5, NaN, Infinity]) {
    assert.throws(() => validateConfig({ ...cfg, keepRecentTokens: invalid }), /keepRecentTokens/);
    assert.throws(() => validateConfig({ ...cfg, hostKeepRecentTokens: invalid }), /hostKeepRecentTokens/);
  }
  validateConfig({ ...cfg, keepRecentTokens: 0, hostKeepRecentTokens: 0 });
});

test("organizing target is independent of fractional reserve and constrained by growth and explicit ceiling", () => {
  const fixed = { systemPrompt: "Task prompt.", tools: [] };
  const settings = { reserveTokens: 27000, keepRecentTokens: 20000 };
  const cfg = engineConfig({}, model, settings);
  const plan = memoryPlan(fixed, model, cfg);
  assert.equal(plan.organizingTarget, 8192);
  assert.equal(plan.memoryLimit, Math.floor(cfg.memory.fraction * plan.available));
  assert(plan.memoryLimit < plan.organizingTarget);
  assert.equal(memoryPlan(fixed, model, { ...cfg, memory: { ...cfg.memory, maxTokens: 400 } }).organizingTarget, 400);
  const narrow = memoryPlan(fixed, model, { ...cfg, triggerTokens: 5000, growthTokens: 2000 });
  assert.equal(narrow.organizingTarget, Math.max(0, narrow.available - 2000));
  const fullGrowth = memoryPlan(fixed, model, { ...cfg, growthTokens: cfg.triggerTokens });
  assert.equal(fullGrowth.organizingTarget, 0);
});

test("chooseCut with legal cuts preserves full tool/message units and chooses minimal viable over-target suffix when needed", () => {
  const hostSettings = { reserveTokens: 36000, keepRecentTokens: 100 };
  const cfgDefault = engineConfig({}, model, hostSettings);
  const cfgExplicit = engineConfig({ rolling: { keepRecentFraction: 0.67 } }, model, hostSettings);

  // Construct active history containing indivisible tool call + result pair
  const active = [
    user("u1", "First instruction."),
    assistant("a1", [{ type: "toolCall", id: "call1", name: "read", arguments: { path: "a.txt" } }]),
    tool("t1", "call1", "Content of file a.txt " + "z".repeat(4000)),
    user("u2", "Second question " + "w".repeat(3000)),
    assistant("a2", [{ type: "text", text: "Answer to second question." }]),
    user("u3", "Third task " + "v".repeat(2000)),
  ];

  // legalCuts must not allow cutting between assistant tool call and its toolResult
  const cuts = legalCuts(active);
  assert.deepEqual(cuts, [1, 3, 4, 5]); // cut 2 (between a1 and t1) is excluded

  const fixedTokens = 500;
  const memoryLimit = 2000;
  const trigger = 24000;

  // Case 1: Standard cut selection under different keepTargets
  // chooseCut selects largest feasible suffix <= keepTarget
  const targetDefault = 6000;
  const targetExplicit = 10000;
  const cutDefault = chooseCut(active, cuts, fixedTokens, memoryLimit, targetDefault, trigger, cfgDefault);
  const cutExplicit = chooseCut(active, cuts, fixedTokens, memoryLimit, targetExplicit, trigger, cfgExplicit);
  assert(cutDefault.keptTokens <= targetDefault);
  assert(cutExplicit.keptTokens <= targetExplicit);
  assert(cutDefault.keptTokens <= cutExplicit.keptTokens);
  assert(cutDefault.cut >= cutExplicit.cut);

  // Case 2: Different targets can select the same legal boundary and retain the same K.
  const targetMidLow = 7500;
  const targetMidHigh = 8500;
  const cutMidLow = chooseCut(active, cuts, fixedTokens, memoryLimit, targetMidLow, trigger, cfgDefault);
  const cutMidHigh = chooseCut(active, cuts, fixedTokens, memoryLimit, targetMidHigh, trigger, cfgExplicit);
  assert.equal(cutMidLow.cut, cutMidHigh.cut);
  assert.equal(cutMidLow.keptTokens, cutMidHigh.keptTokens);

  // Case 3: An oversized unfinished turn releases turn alignment so the closest
  // legal suffix can retire the preceding completed response.
  const tinyTarget = 100;
  const cutOver = chooseCut(active, cuts, fixedTokens, memoryLimit, tinyTarget, trigger, cfgDefault);
  assert.equal(cutOver.cut, 5); // current user is the smallest indivisible suffix
  assert(cutOver.keptTokens > tinyTarget);
});

test("equal 500k context/output capabilities leave main input room without changing fixed extraction", () => {
  const grok = { ...model, api: "openai-responses", contextWindow: 500000, maxTokens: 500000 };
  const config = engineConfig({}, grok, { reserveTokens: 16384, keepRecentTokens: 20000 });
  assert.equal(config.main.outputTokens, 500000);
  assert.equal(config.main.nativeOutputReserve, 16384);
  assert.equal(inputLimit(grok, config.main), 500000 - 16384 - 1024);
  assert.equal(config.extraction.outputTokens, 8192);
  assert.equal(inputLimit(grok, config.extraction), 500000 - 8192 - 1024);
  const bounded = engineConfig({ budget: { inputLimit: 300000 } }, grok, { reserveTokens: 16384, keepRecentTokens: 20000 });
  assert.equal(inputLimit(grok, bounded.main), 300000 - 1024);
  const tinyReserve = engineConfig({}, grok, { reserveTokens: 1, keepRecentTokens: 1 });
  assert.equal(tinyReserve.main.nativeOutputReserve, 16);
  assert.equal(inputLimit(grok, tinyReserve.main), 500000 - 16 - 1024);
  for (const unclampedReserve of [{ ...grok, api: "openai-codex-responses" }, { ...grok, compat: { supportsMaxOutputTokens: false } },
    { ...grok, api: "mistral-conversations" }, { ...grok, api: "bedrock-converse-stream" }]) {
    const reserved = engineConfig({}, unclampedReserve, { reserveTokens: 16384, keepRecentTokens: 20000 });
    assert.equal(reserved.main.nativeOutputReserve, 16384);
    assert.equal(inputLimit(unclampedReserve, reserved.main), 482592);
  }
});

test("loaded /nunc command completes details and flush without side effects", async t => {
  const f = await fixture(); t.after(() => f.close());
  const command = f.runtime.services.resourceLoader.getExtensions().extensions
    .flatMap(extension => [...extension.commands.values()]).find(command => command.name === "nunc");
  assert(command?.getArgumentCompletions);
  const entries = f.runtime.session.sessionManager.getEntries();
  const details = { value: "details", label: "details", description: "Complete memory, budget, maintenance, and diagnostic report" };
  assert.deepEqual((await command.getArgumentCompletions(""))?.map(c => c.value), ["details", "model", "compact-for", "flush"]);
  for (const prefix of ["f", "flush"]) assert.deepEqual((await command.getArgumentCompletions(prefix))?.map(c => c.value), ["flush"]);
  assert.deepEqual(await command.getArgumentCompletions(" d"), [details]);
  for (const prefix of ["d", "det", "details"]) {
    assert.deepEqual(await command.getArgumentCompletions(prefix), [details]);
  }
  for (const prefix of ["s", "st", "status"]) {
    assert.equal(await command.getArgumentCompletions(prefix), null);
  }
  for (const prefix of ["unknown", "details ", "details x", "status ", "flush ", "flush Close the topic"]) {
    assert.equal(await command.getArgumentCompletions(prefix), null);
  }
  assert.equal(f.faux.state.callCount, 0);
  assert.deepEqual(f.runtime.session.sessionManager.getEntries(), entries);
});

test("host settings bound before startup are first read at startup and live rebind reconciles health", async t => {
  let reads = 0;
  let readsBeforeStart: number | undefined;
  const notes: string[] = [];
  const source = (model: string): HostSettingsBinding => install => install({ readSettings() {
    reads++;
    return { blockImages: false, compaction: { enabled: false, reserveTokens: 36000, keepRecentTokens: 1 }, nunc: { model } };
  } });
  const h = await preparedSurface(t, { configFlag: false, diskSettings: true,
    bus: bus => bus.on("nunc:diagnostic", value => notes.push((value as { message: string }).message)),
    extras: [{ name: "bind-before-start", factory(pi) {
      pi.events.emit("nunc:host-settings", source("acme/missing"));
      readsBeforeStart = reads;
    } }],
  });
  const faults = () => notes.filter(note => note === "Unknown extraction model: acme/missing");
  assert.equal(readsBeforeStart, 0);
  assert(reads > 0);
  assert.equal(faults().length, 1);
  h.pi().events.emit("nunc:host-settings", source("acme/missing"));
  assert.equal(faults().length, 1);
  h.pi().events.emit("nunc:host-settings", source("session"));
  await h.f.runtime.session.prompt("/nunc details");
  assert.match(notes.at(-1)!, /Current warning: none/);
  h.pi().events.emit("nunc:host-settings", source("acme/missing"));
  assert.equal(faults().length, 2);
  assert.equal(h.f.faux.state.callCount, 0);
});

test("stock CLI-style public settings files work without an SDK callback and remain read-only", async t => {
  const f = await fixture({ diskSettings: true }); t.after(() => f.close()); f.seed(); f.respond(memoryPatch);
  const file = join(f.agentDir, "settings.json");
  const before = await readFile(file, "utf8");
  await f.runtime.session.compact();
  assert.equal(await readFile(file, "utf8"), before);
  assert(f.events[0]?.result.ok);
  assert.equal(f.events[0].result.observations.accounting!.effectiveTrigger, 24000);
});

test("stock settings respect declined project trust instead of applying a project override", async t => {
  const f = await fixture({ diskSettings: true }); t.after(() => f.close()); f.seed(); f.respond(memoryPatch);
  // This project settings directory belongs only to the new, isolated fixture cwd.
  const dir = join(f.cwd, ".pi"); await mkdir(dir);
  const file = join(dir, "settings.json");
  const text = JSON.stringify({ compaction: { reserveTokens: 38000 } }); await writeFile(file, text);
  f.settings.setProjectTrusted(false);
  await f.runtime.session.compact();
  assert(f.events[0]?.result.ok);
  assert.equal(f.events[0].result.observations.accounting!.effectiveTrigger, 24000);
  assert.equal(await readFile(file, "utf8"), text);
});

test("relative config/policy loading, one frozen policy per extraction, later edits load next time", async t => {
  const f = await fixture({ config: { policyFile: "preferences.md" } }); t.after(() => f.close()); f.seed();
  const policyFile = join(f.dir, "preferences.md"); await writeFile(policyFile, "Preference version A");
  assert.equal(readConfig("../nunc.json", f.cwd).configFile, f.configFile);
  const observed: string[] = [];
  f.respond(async context => {
    observed.push(context.systemPrompt ?? getCurrentSystemPrompt(context.messages));
    await writeFile(policyFile, "Preference version B");
    return memoryPatch(context);
  });
  await f.runtime.session.compact();
  assert(observed[0]?.includes("Preference version A")); assert(!observed[0]?.includes("Preference version B"));
  f.seed("next"); await f.runtime.session.compact();
  assert(observed[1]?.includes("Preference version B"));
  assert.equal(f.events.filter(e => e.result.ok).length, 2);
});

test("malformed local config errors retain parser diagnostics", async t => {
  const f = await fixture(); t.after(() => f.close());
  await writeFile(f.configFile, '{"memory": invalid}');
  assert.throws(() => readConfig(f.configFile, f.cwd), error => {
    assert(error instanceof Error);
    assert(error.cause instanceof SyntaxError);
    assert.match(error.message, /Cannot load Nunc configuration/);
    return true;
  });
});

test("unreadable policy / invalid UTF-8 or configuration cannot fall through to Pi default generation", async t => {
  const f = await fixture({ config: { policyFile: "missing.md" } }); t.after(() => f.close()); f.seed();
  await assert.rejects(f.runtime.session.compact(), /cancel/i); assert.equal(f.faux.state.callCount, 0);
  await writeFile(join(f.dir, "missing.md"), Buffer.from([0xff]));
  await assert.rejects(f.runtime.session.compact(), /cancel/i); assert.equal(f.faux.state.callCount, 0);
  await writeFile(f.configFile, '{"memory":{"fraction":1}}');
  await assert.rejects(f.runtime.session.compact(), /cancel/i); assert.equal(f.faux.state.callCount, 0);
  assert.equal(f.runtime.session.sessionManager.getEntries().filter(e => e.type === "compaction").length, 0);
});

test("settings engine sections share config validation and require explicit project trust", () => {
  const globalNunc = { rolling: { targetTokens: 8000 }, memory: { targetTokens: 1000 }, extraction: { toolResults: "full" }, budget: { safetyTokens: 100 }, policyFile: "policy.md" };
  assert.deepEqual(parseNuncSettings(globalNunc), globalNunc);
  for (const value of [{ rolling: { targetTokens: 0 } }, { memory: { fraction: 1 } }, { extraction: { toolResults: "invalid" } }, { budget: { inputLimit: -1 } }, { policyFile: "" }]) assert.throws(() => parseNuncSettings(value));
  for (const projectTrusted of [undefined, false, true]) {
    const { config } = readConfig(undefined, "/workspace", { globalNunc, ...(projectTrusted === undefined ? {} : { projectTrusted }), projectNunc: { rolling: { targetTokens: 2000 } } });
    assert.equal(config.rolling!.targetTokens, projectTrusted === true ? 2000 : 8000);
    assert.equal(config.memory!.targetTokens, 1000);
    assert.equal(config.policyFile, "/workspace/policy.md");
    if (projectTrusted !== true) assert.doesNotThrow(() => readConfig(undefined, "/workspace", { projectNunc: { invalid: true }, ...(projectTrusted === undefined ? {} : { projectTrusted }) }));
  }
});

for (const projectTrusted of [false, true]) test(`native settings engine config reaches maintenance and memory growth budget: trusted=${projectTrusted}`, async t => {
  const { f, memory, ctx } = await preparedSurface(t, { configFlag: false, diskSettings: true, projectTrusted,
    globalSettings: { nunc: { memoryTools: true, memory: { targetTokens: 1000 }, rolling: { targetTokens: 700 }, extraction: { toolResults: "full" }, policyFile: "policy.md" } },
    projectSettings: { nunc: { memory: { targetTokens: 500 }, rolling: { targetTokens: 400 } } } });
  await writeFile(join(f.cwd, "policy.md"), "Keep exact source-based conclusions.");
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.compact();
  const result = f.events.at(-1)!.result;
  assert(result.ok, result.ok ? "" : result.message);
  assert.equal(result.observations.accounting!.keepTarget, projectTrusted ? 400 : 700);
  assert.equal(memory().read(ctx()).budget.target, projectTrusted ? 500 : 1000);
  assert(f.calls.at(-1)!.systemPrompt.includes("Keep exact source-based conclusions."));
});

test("host settings errors reject global and trusted project scopes without relaxing inputLimit", async t => {
  const cwd = await mkdtemp(join(tmpdir(), "nunc-settings-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const agent = join(cwd, "agent");
  const projectDir = join(cwd, ".pi");
  await Promise.all([mkdir(agent), mkdir(projectDir)]);
  const global = join(agent, "settings.json");
  await writeFile(global, '{"nunc":{"budget":{"inputLimit":3000}}}');
  await writeFile(join(projectDir, "settings.json"), '{"nunc":');
  const untrusted = loadSettingsManager(cwd, false, agent);
  const globalSettings = untrusted.getGlobalSettings();
  assert("nunc" in globalSettings);
  assert.deepEqual(globalSettings.nunc, { budget: { inputLimit: 3000 } });
  assert.throws(() => loadSettingsManager(cwd, true, agent), { code: "CONFIG", message: /project settings.json/ });
  await writeFile(global, '{"nunc":');
  assert.throws(() => loadSettingsManager(cwd, false, agent), { code: "CONFIG", message: /global settings.json/ });
});

test("a CLI-owned engine configuration shadows invalid settings engine fields, not tool switches", () => {
  const settings = { projectTrusted: true, configShadowed: true,
    globalNunc: { memoryTools: true, budget: { inputLimit: -1 } },
    projectNunc: { rolling: false, toolResultCleanup: false, unsupported: 1 } };
  assert.doesNotThrow(() => validateNuncSettings(settings));
  assert.equal(resolveMemoryTools(settings), true);
  assert.equal(resolveToolResultCleanup(settings), false);
  assert.throws(() => validateNuncSettings({ ...settings, configShadowed: false }), { code: "CONFIG" });
  assert.throws(() => validateNuncSettings({ ...settings, projectNunc: { toolResultCleanup: "false" } }), { code: "CONFIG" });
});

test("explicit config file overrides settings engine options throughout native maintenance", async t => {
  const { f, memory, ctx } = await preparedSurface(t, { diskSettings: true, config: { memory: { targetTokens: 1200 }, rolling: { targetTokens: 900 } },
    globalSettings: { nunc: { memory: { targetTokens: 500 }, rolling: { targetTokens: 400 }, policyFile: "missing.md" } } });
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.compact();
  assert.equal(f.events.at(-1)!.result.observations.accounting!.keepTarget, 900);
  assert.equal(memory().read(ctx()).budget.target, 1200);
});

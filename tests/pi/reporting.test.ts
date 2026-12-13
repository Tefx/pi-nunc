import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:http";
import { ModelRegistry, SettingsManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { emptyMemory, maintain } from "../../src/engine/index.js";
import { inputLimit, mainAdmissionLimit } from "../../src/engine/accounting.js";
import { createContextSurface, unknownBudget } from "../../src/pi/context.js";
import { engineConfig, resolveExtractionSelection } from "../../src/pi/config.js";
import { budgetLines, capLabel, COMMAND_USAGE, detailsLines, DIAGNOSTIC_LIMIT, maintenanceLines, quantity } from "../../src/ui/status.js";
import { NuncUi } from "../../src/ui/index.js";
import { buildContextNodes } from "../../src/ui/context-tree.js";
import { bindHostSettings, type HostSettingsBinding } from "pi-nunc/pi";
import { answer, assistant, input, model, tool, user } from "../engine/fixtures.js";
import { fauxAssistantMessage, fauxProvider, type Model, type Provider } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { assertOnlyCalibrationAppend, fixture, memoryPatch, preparedSurface, responsesSSE, surfacePort as port } from "./fixtures.js";


test("non-TUI bare /nunc equals /nunc details from ContextSurface; status is unknown; reports do not consume diagnostics", async t => {
  const captured = port();
  const reports: string[] = [];
  const f = await fixture({ extras: [...captured.extras, { name: "capture-nunc-report", factory(pi) {
    pi.events.on("nunc:diagnostic", value => {
      if (value && typeof value === "object" && "message" in value && typeof value.message === "string") reports.push(value.message);
    });
  } }] });
  t.after(() => f.close());
  const entries = f.runtime.session.sessionManager.getEntries();
  await f.runtime.session.prompt("/nunc");
  await f.runtime.session.prompt("/nunc details");
  assert.equal(reports.at(-1), reports.at(-2));
  const bare = reports.at(-1)!;
  assert.match(bare, /Memory: 0 slots/);
  assert.match(bare, /Maintenance input plan:/);
  assert.match(bare, /No maintenance record in this context/);
  const view = captured.context().read(captured.ctx());
  for (const line of budgetLines(view.current)) assert(reports.at(-1)!.includes(line), line);
  for (const line of maintenanceLines(view.lastMaintenance)) assert(reports.at(-1)!.includes(line), line);
  assert.notEqual(view.current.budget.extractionInputLimit, null);
  assert.equal(view.current.budget.extractionOutputCapKnown, false);
  assert.equal(view.current.budget.extractionOutputAuto, true);
  await f.runtime.session.prompt("/nunc status");
  assert.equal(reports.at(-1), COMMAND_USAGE);
  await f.runtime.session.prompt("/nunc unknown");
  assert.equal(reports.at(-1), COMMAND_USAGE);
  assert.equal(f.faux.state.callCount, 0);
  assert.deepEqual(f.runtime.session.sessionManager.getEntries(), entries);

  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.compact();
  const saved = f.runtime.session.sessionManager.getEntries();
  const calls = f.faux.state.callCount;
  const after = captured.context().read(captured.ctx());
  assert(after.lastMaintenance?.accounting);
  const beforeReports = reports.length;
  await f.runtime.session.prompt("/nunc");
  await f.runtime.session.prompt("/nunc details");
  assert.equal(reports.at(-1), reports.at(-2));
  const live = reports.at(-1)!;
  const accounting = f.events.at(-1)!.result.observations.accounting!;
  assert(live.includes(`Input estimate: full ${accounting.fullExtractionTokens.toLocaleString("en-US")} → selected ${accounting.extractionTokens.toLocaleString("en-US")}`));
  for (const line of budgetLines(after.current)) assert(live.includes(line), line);
  for (const line of maintenanceLines(after.lastMaintenance)) assert(live.includes(line), line);
  assert.equal(after.lastMaintenance?.accounting?.extractionTokens, f.events.at(-1)!.result.observations.accounting!.extractionTokens);
  assert.equal(f.faux.state.callCount, calls);
  assert.deepEqual(f.runtime.session.sessionManager.getEntries(), saved);
  assert.equal(reports.length, beforeReports + 2);
});

test("model override supersedes broken settings, rejects invalid switches, and resets without disk writes", async t => {
  const reports: { level: string; message: string }[] = [];
  const { f, context, ctx } = await preparedSurface(t, { configFlag: false, diskSettings: true,
    globalSettings: { nunc: { model: "session:fast" } },
    bus: bus => bus.on("nunc:diagnostic", value => reports.push(value as typeof reports[number])) });
  f.seed();
  const manager = f.runtime.session.sessionManager;
  const files = [manager.getSessionFile()!, f.configFile, join(f.agentDir, "settings.json")];
  const snapshot = () => Promise.all(files.map(file => readFile(file, "utf8")));
  const before = await snapshot();
  const prompt = (args: string) => f.runtime.session.prompt(`/nunc ${args}`);
  await prompt("details");
  const initialDetails = reports.at(-1)?.message;
  await prompt("model");
  assert.equal(reports.at(-1)?.level, "warning");
  assert.match(reports.at(-1)!.message, /unresolved.*configured.*Extraction unavailable: Invalid nunc\.model/);
  await prompt("details");
  assert.equal(reports.at(-1)?.message, initialDetails, "warning inspection must not change the diagnostics ring");
  await prompt("model nunc-pi-fixture / large:low");
  assert.deepEqual(reports.at(-1), { level: "info", message: "Maintenance execution model: nunc-pi-fixture/large; thinking: low (session override)" });
  const selected = context().read(ctx()).current;
  assert.equal(selected.extractionSource, "override");
  assert.equal(selected.extractionSelector, "nunc-pi-fixture/large:low");
  assert.equal(selected.extractionError, undefined);
  for (const [args, error] of [
    ["model acme/missing", /Unknown extraction model/],
    ["model nunc-pi-fixture/small:high", /thinking high is unsupported/],
    ["model session extra", /Invalid model selector/],
    ["model default extra", /Invalid model selector/],
    ["model nunc-pi-fixture / lar ge:low", /Invalid model selector/],
  ] as const) {
    await prompt(args);
    assert.match(reports.at(-1)!.message, error);
    assert.deepEqual(context().read(ctx()).current, selected);
  }
  const registry = ctx().modelRegistry;
  registry.unregisterProvider("nunc-pi-fixture");
  try {
    await prompt("model session:medium");
    assert.match(reports.at(-1)!.message, /Provider unavailable: nunc-pi-fixture/);
    assert.deepEqual(context().read(ctx()).current, selected, "post-resolution admission rejection must preserve the previous override");
  } finally { registry.registerProvider(f.faux.provider); }
  await prompt("model default");
  assert.equal(reports.at(-1)?.level, "warning");
  assert.match(reports.at(-1)!.message, /Invalid nunc\.model/);
  assert.deepEqual(context().read(ctx()).current, selected, "a failed reset must not remove a working override");
  assert.deepEqual(await snapshot(), before);
  assert.equal(f.calls.length, 0);
});

test("model and details inspection leave history and episode deduplication untouched, including report errors", async t => {
  const reports: { level: string; message: string }[] = [];
  const { f, pi } = await preparedSurface(t, { config: { budget: { extraExtractionInputTokens: 28000 } },
    bus: bus => bus.on("nunc:diagnostic", value => reports.push(value as typeof reports[number])) });
  let blockImages = false;
  const binding: HostSettingsBinding = install => install({ readSettings: () => ({ blockImages, compaction: f.settings.getCompactionSettings() }) });
  pi().events.emit("nunc:host-settings", binding);
  const inspect = async (command: string) => {
    await f.runtime.session.prompt(`/nunc ${command}`);
    return reports.at(-1)!;
  };
  const original = await inspect("details");
  assert.match(original.message, /Current warning: Static extraction budget at trigger/);
  const model = await inspect("model");
  assert.equal(model.level, "info");
  assert.match(model.message, /Static extraction budget at trigger/);
  assert.deepEqual(await inspect("details"), original);

  blockImages = true;
  const failure = await inspect("details");
  assert.equal(failure.level, "warning");
  assert.match(failure.message, /Image-blocking conversion is unsupported/);
  blockImages = false;
  await writeFile(f.configFile, JSON.stringify({ ...f.config, budget: {} }));
  assert.doesNotMatch((await inspect("model")).message, /Static extraction budget at trigger/);
  assert.match((await inspect("details")).message, /Current warning: none/);
  await writeFile(f.configFile, JSON.stringify(f.config));
  assert.deepEqual(await inspect("details"), original);

  await inspect("model session");
  assert.equal(reports.filter(({ level, message }) => level === "warning" && message.startsWith("Static extraction budget at trigger")).length, 1);
  assert.equal(f.faux.state.callCount, 0);
});

test("details keeps main budget intact on extraction failure and explains unavailable reserve advice", async t => {
  const h = await preparedSurface(t);
  const ctx = h.ctx();
  const main = ctx.model!;
  const sample = await input();
  const execution = { ...main, id: "extract", contextWindow: 10800, maxTokens: 4000 };
  sample.config.growthTokens = 4000;
  const active = [user("old", "Read source"), assistant("call", [{ type: "toolCall", id: "x", name: "read", arguments: {} }]),
    tool("body", "x", "x".repeat(50000)), user("latest", "Continue")];
  const extraction = { model: execution, budget: { ...sample.config.extraction, outputTokens: 2000 },
    thinking: undefined, inherited: true, source: "config" as const, selector: `${execution.provider}/${execution.id}`,
    configuredModel: `${execution.provider}/${execution.id}`, configuredThinking: undefined };
  const surface = createContextSurface({ pi: h.pi(), memory: h.memory(), fixed: () => sample.fixed,
    config: () => sample.config, extraction: () => extraction });
  const current = surface.read(ctx).current;
  const result = await maintain({ ...sample, model: main, extraction, active, eligibleKeptEntryIds: ["latest"] },
    async request => answer(undefined, request.model));
  assert(result.ok, result.ok ? "" : result.message);
  assert.equal(result.observations.accounting?.normalHeadroomSufficient, false);
  assert.equal(result.observations.accounting?.suggestedReserveTokens, undefined);
  surface.beginMaintenance({ fixed: sample.fixed, memory: sample.memory, config: sample.config,
    ctx, model: main, active, reason: "manual", extraction });
  surface.noteEngine(result);
  const lastMaintenance = surface.read(ctx).lastMaintenance!;

  // Even an invalid legacy extraction budget cannot veto main planning.
  const broken = createContextSurface({ pi: h.pi(), memory: h.memory(), fixed: () => sample.fixed,
    config: () => ({ ...sample.config, extraction: { ...sample.config.extraction, outputTokens: main.maxTokens + 1 } }),
    extraction: context => resolveExtractionSelection({ model: "acme/missing" }, context) }).read(ctx).current;
  assert.equal(broken.extractionModel, undefined);
  assert.equal(broken.budget.extractionInputLimit, null);
  const mainBudget = ({ modelWindow, effectiveTrigger, mainBeforeTokens, plannedInputLimit, mainAdmissionLimit, memoryLimit }: typeof current.budget) =>
    ({ modelWindow, effectiveTrigger, mainBeforeTokens, plannedInputLimit, mainAdmissionLimit, memoryLimit });
  assert.deepEqual(mainBudget(broken.budget), mainBudget(current.budget));
  const report = detailsLines({ view: { current: broken, lastMaintenance }, diagnostics: [] });
  assert.match(report, /Main window: 60,000/);
  assert.match(report, /Main H \/ trigger: 25,000/);
  assert.match(report, /Main admission: [\d,]+/);
  assert.match(report, /Extraction unavailable: Unknown extraction model: acme\/missing/);
  assert.match(report, /Main before: [\d,]+ \/ input plan [\d,]+ · effective trigger 25,000/);
  assert.match(report, /Normal-trigger headroom: insufficient\n  No reserveTokens recommendation within a viable main trigger\./);
  assert.doesNotMatch(report, /suggest reserveTokens|Maintenance input plan: unknown/);
});

for (const [name, routing, diagnostic] of [
  ["malformed model", { model: "extract" }, /Invalid nunc\.model/],
  ["unknown model", { model: "acme/missing" }, /Unknown extraction model: acme\/missing/],
  ["malformed host model", { model: "session:fast" }, /Invalid nunc\.model/],
  ["malformed host presets", { model: "acme/extract", models: ["invalid"] }, /Invalid nunc\.models\[0\]/],
  ["invalid thinking suffix", { model: "acme/extract:fast" }, /Invalid thinking level "fast"/],
  ["unsupported thinking", { model: "acme/extract:high" }, /thinking high is unsupported/],
] as const) test(`live main projection, memory tools and details survive ${name}`, async t => {
  const fromHost = name.startsWith("malformed host");
  const reports: string[] = [];
  const h = await preparedSurface(t, { configFlag: !fromHost, flagValues: [["nunc-memory-tools", "true"]],
    bus: bus => bus.on("nunc:diagnostic", value => reports.push((value as { message: string }).message)) });
  const { f } = h;
  const registry = new ModelRegistry(f.modelRuntime);
  const provider = fauxProvider({ provider: "acme", api: "openai-completions", models: [{ id: "extract", contextWindow: 48000, maxTokens: 4096 }] });
  registry.registerProvider(provider.provider);
  if (fromHost) {
    const settings = { compaction: f.settings.getCompactionSettings(), nunc: { ...routing, memoryTools: true } };
    bindHostSettings(h.pi().events, SettingsManager.inMemory(settings));
  } else await writeFile(f.configFile, JSON.stringify({ ...f.config, ...routing }));
  f.seed();
  const ctx = { ...h.ctx(), tools: [], executeTool: async () => { throw new Error("Unexpected nested tool call"); } };
  const read = f.runtime.session.getToolDefinition("nunc_memory_read");
  const patch = f.runtime.session.getToolDefinition("nunc_memory_patch");
  assert(read && patch);
  const initial = await read.execute("before", {}, undefined, undefined, ctx);
  const initialView = JSON.parse(initial.content.map(block => block.type === "text" ? block.text : "").join(""));
  assert.equal(initialView.budget.limitTokens, 8192);
  const saved = await patch.execute("save", { expectedRevision: initialView.revision,
    add: [{ key: "constraint", text: "Save the main-turn constraint." }] }, undefined, undefined, ctx);
  assert(!saved.isError);
  const next = await read.execute("after", {}, undefined, undefined, ctx);
  assert.match(JSON.stringify(next.details), /Save the main-turn constraint/);
  f.respond(() => fauxAssistantMessage("Main request completed."));
  await f.runtime.session.prompt("Continue with memory even when extraction is unavailable.");
  assert.equal(f.calls.length, 1);
  assert.match(JSON.stringify(f.calls[0]!.messages), /Save the main-turn constraint/);
  assert.equal(h.context().read(h.ctx()).lastMain?.layout.memory?.slots[0]?.text, "Save the main-turn constraint.");
  assert.equal(h.admissions.findLast(o => o.kind === "main")?.outcome, "delegate");
  if (routing.model.startsWith("acme/extract") && name !== "invalid thinking suffix") assert.notEqual(registry.getRegisteredNativeProvider("acme"), provider.provider);
  const before = f.runtime.session.sessionManager.getEntries();
  await assert.rejects(f.runtime.session.compact(), /cancel/i);
  assert.equal(f.calls.length, 1, "bad extraction never generates on Role A");
  assert.equal(provider.state.callCount, 0);
  assert.deepEqual(f.runtime.session.sessionManager.getEntries(), before);
  const view = h.context().read(h.ctx());
  assert.equal(view.current.budget.modelWindow, 60000);
  assert.equal(view.current.budget.triggerTokens, 24000);
  assert.equal(view.current.budget.extractionInputLimit, null);
  assert.match(view.current.extractionError ?? "", diagnostic);
  assert.equal(view.lastMaintenance?.mainPlan?.effectiveTrigger, view.current.budget.effectiveTrigger);
  assert.match(view.lastMaintenance?.extractionError ?? "", diagnostic);
  await f.runtime.session.prompt("/nunc details");
  const report = reports.at(-1)!;
  assert.match(report, /Main window: 60,000/);
  assert.match(report, /Main H \/ trigger: 24,000/);
  assert.match(report, /Extraction unavailable:/);
  assert.match(report, diagnostic);
});

for (const failure of ["selection", "media"] as const) test(`details and F7 retain Role C after Role B ${failure} preflight failure`, async t => {
  const reports: string[] = [];
  const { f, ctx, context } = await preparedSurface(t, { config: { model: "acme/extract" },
    bus: bus => bus.on("nunc:diagnostic", value => reports.push((value as { message: string }).message)) });
  const extraction = fauxProvider({ provider: "acme", api: "openai-completions",
    models: [{ id: "extract", contextWindow: 48000, maxTokens: 8192, input: ["text"] }] });
  f.seed();
  const manager = f.runtime.session.sessionManager;
  if (failure === "media") {
    new ModelRegistry(f.modelRuntime).registerProvider(extraction.provider);
    manager.appendMessage({ role: "user", content: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }], timestamp: 2 });
  }
  const before = manager.getEntries();
  const diagnostic = failure === "selection" ? /Unknown extraction model: acme\/extract/ : /Extraction model does not accept native images/;
  await assert.rejects(f.runtime.session.compact(), /cancel/i);
  const ordinary = context().read(ctx()).lastMaintenance;
  assert.match(ordinary?.message ?? "", diagnostic);
  assert.equal(ordinary?.target, undefined);

  await f.runtime.session.prompt("/nunc compact-for nunc-pi-fixture/small");
  const view = context().read(ctx());
  assert.match(view.lastMaintenance?.message ?? "", diagnostic);
  assert.equal(view.lastMaintenance?.native, "failed");
  assert.equal(view.lastMaintenance?.code, failure === "selection" ? "CONFIG" : "UNSUPPORTED_INPUT");
  const m = f.faux.getModel("small")!, c = engineConfig(f.config, m, f.settings.getCompactionSettings());
  assert.deepEqual(view.lastMaintenance?.target, { provider: m.provider, modelId: m.id,
    inputLimit: mainAdmissionLimit(m, c.main), plannedInputLimit: Math.min(c.triggerTokens, inputLimit(m, c.main)),
    growthReserve: c.growthTokens, estimatedInputTokens: null, fits: false });
  await f.runtime.session.prompt("/nunc details");
  const preview = buildContextNodes(view).get("scope:last-maintenance")!.preview;
  for (const rendered of [reports.at(-1)!, preview]) {
    assert.match(rendered, /Target: nunc-pi-fixture\/small/);
    assert.match(rendered, /Target projected input: unknown .*not established/);
    assert.match(rendered, /native failed/);
  }
  assert.deepEqual(manager.getEntries(), before);
  assert.equal(f.calls.length, 0);
  assert.equal(extraction.state.callCount, 0);
});

test("last main reports native payload growth without attributing it to transcript blocks", async t => {
  const openai = openaiProvider();
  const catalog = openai.getModels().find(candidate => candidate.id === "gpt-4.1");
  assert(catalog);
  let sends = 0;
  const fetch: typeof globalThis.fetch = async () => {
    sends++;
    return responsesSSE(catalog.id, "Controlled native response.");
  };
  const bound = { apiKey: "offline-fixture-key", fetch, maxRetries: 0 as const };
  const provider: Provider = {
    ...openai,
    streamSimple: (model, context, options) => openai.streamSimple(model as Model<"openai-responses">, context, { ...options, ...bound }),
    stream: (model, context, options) => openai.stream(model as Model<"openai-responses">, context, { ...options, ...bound } as Parameters<typeof openai.stream>[2]),
  };
  let addMetadata = true;
  const h = await preparedSurface(t, { config: { budget: { inputLimit: 8000 } }, extras: [{ name: "payload-metadata", factory(pi) {
    pi.on("before_provider_request", event => {
      if (addMetadata) return { ...(event.payload as Record<string, unknown>), metadata: { note: "x".repeat(500) } };
    });
  } }] });
  new ModelRegistry(h.f.modelRuntime).registerProvider(provider);
  await h.f.modelRuntime.setRuntimeApiKey("openai", bound.apiKey);
  await h.f.runtime.session.setModel(catalog);
  await h.f.runtime.session.prompt("Native payload with metadata");
  assert.equal(sends, 1);
  const view = h.context().read(h.ctx());
  const last = view.lastMain;
  assert(last?.outcome === "delegate" && last.inputTokens !== undefined && last.layout.heuristic.tokens !== null);
  const charge = last.inputTokens - last.layout.heuristic.tokens - (last.initialMetadataTokens ?? 0);
  assert(charge > 0);
  assert.deepEqual(last.payload, { mode: "replacement", categories: ["metadata"], chargedGrowthTokens: charge, unallocatedOverheadTokens: charge });
  assert.equal(Object.hasOwn(last, "hostPromptMatchesRequest"), false);
  assert.equal(Object.hasOwn(last, "resolution"), false);
  assert.equal(Object.hasOwn(last, "resolutionDetail"), false);
  const report = detailsLines({ view, diagnostics: [] });
  assert.match(report, /Scope: last-main · delegate/);
  assert.match(report, /Delegate is not HTTP success\./);
  assert.doesNotMatch(report, /Resolution:/);

  addMetadata = false;
  await h.f.runtime.session.prompt("Unchanged native payload");
  assert.equal(sends, 2);
  assert.deepEqual(h.context().read(h.ctx()).lastMain?.payload, { mode: "identity", categories: [] });
});

test("provider rejection reaches maintenance events and /nunc details without another model call", async t => {
  const reports: string[] = [];
  const f = await fixture({ extras: [{ name: "capture-provider-diagnostic", factory(pi) {
    pi.events.on("nunc:diagnostic", value => {
      if (value && typeof value === "object" && "message" in value && typeof value.message === "string") reports.push(value.message);
    });
  } }] });
  t.after(() => f.close());
  f.seed();
  const before = f.runtime.session.sessionManager.getEntries();
  const providerError = "400 INVALID_ARGUMENT: The input token count exceeds the maximum number of tokens allowed 1048576.";
  f.respond(() => fauxAssistantMessage("", { stopReason: "error", errorMessage: providerError }));
  await assert.rejects(f.runtime.session.compact(), /Compaction cancelled/);
  assert.equal(f.faux.state.callCount, 1);
  assert.equal(f.events.length, 1);
  const result = f.events[0]!.result;
  assert(!result.ok);
  assert(result.message.includes(providerError));
  assert(reports.some(message => message.includes(providerError)));
  assertOnlyCalibrationAppend(before, f.runtime.session.sessionManager.getEntries(), result);
  const withEvidence = f.runtime.session.sessionManager.getEntries();
  await f.runtime.session.prompt("/nunc details");
  assert(reports.at(-1)!.includes(providerError));
  assert.equal(f.faux.state.callCount, 1);
  assert.deepEqual(f.runtime.session.sessionManager.getEntries(), withEvidence);
});

test("complete reports do not enter diagnostic history or echo themselves", async t => {
  const reports: string[] = [];
  const f = await fixture({ extras: [{ name: "capture-nunc-report", factory(pi) {
    pi.events.on("nunc:diagnostic", value => {
      if (value && typeof value === "object" && "message" in value && typeof value.message === "string") reports.push(value.message);
    });
  } }] });
  t.after(() => f.close());
  await f.runtime.session.prompt("/nunc status");
  assert.equal(reports.at(-1), COMMAND_USAGE);
  const entries = f.runtime.session.sessionManager.getEntries();
  const calls = f.faux.state.callCount;
  for (let i = 0; i < DIAGNOSTIC_LIMIT + 5; i++) await f.runtime.session.prompt("/nunc details");
  const last = reports.at(-1)!;
  assert(last.includes(`Current warning: ${COMMAND_USAGE}`));
  assert(last.includes(`warning: ${COMMAND_USAGE}`));
  assert.equal((last.match(/Current budgets/g) ?? []).length, 1);
  assert.equal(f.faux.state.callCount, calls);
  assert.deepEqual(f.runtime.session.sessionManager.getEntries(), entries);
});

test("diagnostic ring stays bounded and recover clears only the current warning", () => {
  const ui = new NuncUi({
    memory: { read: () => ({ revision: "r", memory: emptyMemory(), status: { occupied: false, unconfirmed: false }, budget: { tokens: 0, limit: 100, unknown: false, overLimit: false }, contextLayout: { slotCount: 0, activeEntries: 0 } }) } as never,
    context: { read: () => ({ current: { scope: "current", sessionId: "s", leafId: "l", model: null, revision: "r", occupied: false, unconfirmed: false, contextLayout: { slotCount: 0, activeEntries: 0 }, layout: { system: { text: "", tokens: 0 }, tools: { count: 0, names: [], tokens: 0, unknown: false, definitions: [] }, messages: [], messageCount: 0, blockCount: 0, packagingTokens: 0, extraInputTokens: 0, heuristic: { tokens: 0, unknown: true }, associations: [] }, budget: unknownBudget(0, false) } }) } as never,
    supported() {},
  });
  ui.noteDiagnostic("warning", "KEEP_WARNING");
  for (let i = 0; i < DIAGNOSTIC_LIMIT; i++) ui.noteDiagnostic("warning", `w${i}`);
  assert.equal(ui.currentWarning(), undefined, "history alone must not create a current warning");
  ui.setTransientWarning(`w${DIAGNOSTIC_LIMIT - 1}`);
  assert.equal(ui.recentDiagnostics().length, DIAGNOSTIC_LIMIT);
  assert.equal(ui.recentDiagnostics().some(note => note.message === "KEEP_WARNING"), false);
  assert.equal(ui.currentWarning(), `w${DIAGNOSTIC_LIMIT - 1}`);
  ui.recover();
  assert.equal(ui.currentWarning(), undefined);
  assert.equal(ui.recentDiagnostics().at(-1)?.message, `w${DIAGNOSTIC_LIMIT - 1}`);
  ui.shutdown({ hasUI: false } as ExtensionContext);
  assert.deepEqual(ui.recentDiagnostics(), []);
  assert.equal(ui.currentWarning(), undefined);
});

for (const boundary of ["new", "switch", "fork"] as const) test(`diagnostics clear at the ${boundary} session boundary`, async t => {
  const reports: string[] = [];
  const f = await fixture({ bus: bus => bus.on("nunc:diagnostic", value => reports.push((value as { message: string }).message)) });
  t.after(() => f.close());
  f.seed();
  await f.runtime.session.prompt("/nunc invalid-old-session");
  await f.runtime.session.prompt("/nunc details");
  assert.match(reports.at(-1)!, /warning: Usage:/);
  if (boundary === "new") await f.runtime.newSession();
  else if (boundary === "switch") await f.runtime.switchSession(f.runtime.session.sessionFile!);
  else await f.runtime.fork(f.runtime.session.sessionManager.getLeafId()!, { position: "at" });
  await f.runtime.session.prompt("/nunc details");
  assert.match(reports.at(-1)!, /Current warning: none/);
  assert.match(reports.at(-1)!, /No recent diagnostics/);
});

test("detailsLines distinguishes no-model, unknown, uncapped none, and known zero", () => {
  const layout = { system: { text: "", tokens: 0 }, tools: { count: 0, names: [], tokens: 0, unknown: false, definitions: [] }, messages: [], messageCount: 0, blockCount: 0, packagingTokens: 0, extraInputTokens: 0, heuristic: { tokens: 0, unknown: false }, associations: [] };
  const noModel = detailsLines({
    view: { current: { scope: "current", sessionId: "s", leafId: "l", model: null, revision: "r", occupied: false, unconfirmed: false, contextLayout: { slotCount: 0, activeEntries: 0 }, layout, budget: unknownBudget(0, false) } },
    diagnostics: [],
  });
  assert.match(noModel, /Main session model: no model/);
  assert.match(noModel, /Maintenance input plan: no model/);
  assert.match(noModel, /Maintenance output cap: no model/);
  assert.doesNotMatch(noModel, /Maintenance output cap: none/);
  assert.equal(quantity(null, true), "no model");
  assert.equal(quantity(null, false), "unknown");
  assert.equal(quantity(0, false), "0");
  assert.equal(capLabel(true, null, false), "none");
  assert.equal(capLabel(false, null, false), "unknown");
  assert.equal(capLabel(true, 0, false), "0");
  const uncapped = detailsLines({
    view: { current: { scope: "current", sessionId: "s", leafId: "l", model: { id: "m", provider: "p", api: "openai-codex-responses" }, revision: "r", occupied: true, unconfirmed: true, contextLayout: { slotCount: 0, activeEntries: 0 }, layout, budget: { ...unknownBudget(0, false), modelWindow: 1000, triggerTokens: 0, plannedInputLimit: 1, mainAdmissionLimit: 2, extractionInputLimit: 3, memoryLimit: 0, memoryOccupied: 0, memoryUnknown: false, outputReserveTokens: 4, outputCapTokens: null, outputCapKnown: true, extractionOutputTokens: 8192, extractionOutputCapTokens: null, extractionOutputCapKnown: true, safetyTokens: 0 } } },
    diagnostics: [],
    currentWarning: "live warning",
  });
  assert.match(uncapped, /Occupied: yes/);
  assert.match(uncapped, /Unconfirmed: yes/);
  assert.match(uncapped, /Current warning: live warning/);
  assert.match(uncapped, /H \/ trigger: 0/);
  assert.match(uncapped, /M occupancy \/ organizing target: 0 \/ target 0 · elastic maintenance/);
  assert.match(uncapped, /Main output cap: none/);
  assert.match(uncapped, /Maintenance output cap: none/);
  assert.match(uncapped, /Safety: 0/);
  assert.doesNotMatch(uncapped, /no model/);
});

test("ContextSurface uncapped model marks extraction cap none rather than unknown", () => {
  const uncapped = { ...model, api: "openai-codex-responses" as const, compat: { supportsMaxOutputTokens: false } };
  const session = { getSessionId: () => "s", getLeafId: () => "l", getSessionFile: () => undefined, getBranch: () => [{ id: "l" }], buildContextEntries: () => [] };
  const ctx = { model: uncapped, sessionManager: session, getSystemPrompt: () => "sys" } as unknown as ExtensionContext;
  const memory = {
    read: (_ctx?: ExtensionContext) => ({ revision: "r", memory: emptyMemory(), status: { occupied: false, unconfirmed: false }, budget: { tokens: 0, limit: 100, unknown: false, overLimit: false }, contextLayout: { slotCount: 0, activeEntries: 0 } }),
    replace: () => ({ ok: false as const, code: "invalid" as const, message: "no", view: memory.read() }),
    delete: () => ({ ok: false as const, code: "invalid" as const, message: "no", view: memory.read() }),
  };
  const host = {
    on() {},
    events: { on(_name: string, _fn: (value: unknown) => void) {}, emit(name: string, value: unknown) { if (name === "nunc:context-bind" && typeof value === "function") value(surface); } },
  };
  const surface = createContextSurface({
    pi: host as never,
    memory: memory as never,
    fixed: () => ({ systemPrompt: "sys", tools: [] }),
    config: (_ctx, selected) => engineConfig({}, selected, { reserveTokens: 16384, keepRecentTokens: 1 }),
  });
  const view = surface.read(ctx);
  assert.equal(view.current.budget.extractionOutputCapKnown, true);
  assert.equal(view.current.budget.extractionOutputCapTokens, null);
  assert.equal(view.current.budget.outputCapKnown, true);
  assert.notEqual(view.current.budget.extractionInputLimit, null);
  const none = capLabel(view.current.budget.extractionOutputCapKnown, view.current.budget.extractionOutputCapTokens, view.current.model === null);
  assert.equal(none, "none");
  const capped = surface.read({ ...ctx, model: { ...model, api: "openai-codex-responses" } });
  assert.equal(capped.current.budget.extractionOutputCapKnown, false);
  assert.equal(capped.current.budget.extractionOutputCapTokens, null);
  assert.equal(capped.current.budget.extractionOutputDesiredTokens, 8192);
  assert.equal(capped.current.budget.extractionOutputTokens, 8192);
  const compatUncapped = surface.read({ ...ctx, model: { ...model, api: "openai-responses", compat: { supportsMaxOutputTokens: false } } });
  assert.equal(compatUncapped.current.budget.extractionOutputCapTokens, null);
  const missing = { ...ctx, model: undefined };
  const noModel = surface.read(missing as never);
  assert.equal(noModel.current.model, null);
  assert.equal(noModel.current.budget.extractionOutputCapKnown, false);
  assert.equal(capLabel(noModel.current.budget.extractionOutputCapKnown, noModel.current.budget.extractionOutputCapTokens, noModel.current.model === null), "no model");
});

test("last-maintenance engine vs native states stay on ContextSurface used by the report", async t => {
  const captured = port();
  const reports: string[] = [];
  const f = await fixture({ extras: captured.extras, bus: bus => bus.on("nunc:diagnostic", value => reports.push((value as { message: string }).message)) });
  t.after(() => f.close());
  f.seed();
  await f.runtime.session.prompt("/nunc model session:low");
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  f.respond(async request => { started.resolve(); await release.promise; return memoryPatch(request); });
  const compacting = f.runtime.session.compact();
  await Promise.race([started.promise, compacting]);
  assert.equal(captured.ctx().isIdle(), false);
  const entries = f.runtime.session.sessionManager.getEntries();
  await f.runtime.session.prompt("/nunc details");
  const details = reports.at(-1);
  await f.runtime.session.prompt("/nunc model");
  assert.match(reports.at(-1)!, /nunc-pi-fixture\/large; thinking: low \(session override\)/);
  await f.runtime.session.prompt("/nunc details");
  assert.equal(reports.at(-1), details);
  for (const selector of ["default", "session:medium"]) {
    await f.runtime.session.prompt(`/nunc model ${selector}`);
    assert.equal(reports.at(-1), "Wait for active maintenance or cleanup to finish before switching Nunc model");
  }
  assert.deepEqual(f.runtime.session.sessionManager.getEntries(), entries);
  const pending = captured.context().read(captured.ctx());
  assert.equal(pending.current.extractionSelector, "session:low");
  assert.equal(pending.lastMaintenance?.extractionSource, "override");
  assert.equal(pending.lastMaintenance?.native, "pending");
  assert.equal(pending.lastMaintenance?.engine, undefined);
  const pendingReport = detailsLines({ view: pending, diagnostics: [] });
  assert.match(pendingReport, /Engine: pending · native pending/);
  assert.match(pendingReport, /Response stop reason: unknown/);
  assert.match(pendingReport, /candidate success is not a native save/);
  release.resolve();
  await compacting;
  await f.runtime.session.prompt("/nunc model default");
  assert.match(reports.at(-1)!, /thinking: off \(session default\)/);
  const saved = captured.context().read(captured.ctx());
  assert.equal(saved.current.extractionSource, "default");
  assert.equal(saved.lastMaintenance?.extractionSource, "override");
  assert.equal(saved.lastMaintenance?.extractionSelector, "session:low");
  assert.equal(saved.lastMaintenance?.engine, "ok");
  assert.equal(saved.lastMaintenance?.native, "saved");
  const savedReport = detailsLines({ view: saved, diagnostics: [] });
  assert.match(savedReport, /Native save: saved/);
  assert.equal(saved.lastMaintenance?.stopReason, "stop");
  assert.match(savedReport, /Response stop reason: stop/);
  assert.match(savedReport, /Maintenance output: planned reserve 8,192 · serialized cap 8,192/);
  assert(saved.lastMaintenance?.accounting);
  assert.match(savedReport, new RegExp(`full ${saved.lastMaintenance.accounting.fullExtractionTokens.toLocaleString("en-US")} → selected ${saved.lastMaintenance.accounting.extractionTokens.toLocaleString("en-US")}`));
  assert.match(savedReport, new RegExp(`Last-maintenance input plan: ${saved.lastMaintenance.accounting.extractionInputLimit.toLocaleString("en-US")}`));
});

test("superseding native checkpoint is reported as failed without a Nunc after projection", async t => {
  const captured = port();
  const f = await fixture({ extras: [...captured.extras, { name: "foreign-terminal", factory(pi) {
    pi.on("session_before_compact", event => ({ compaction: {
      summary: "External checkpoint", firstKeptEntryId: event.preparation.firstKeptEntryId,
      tokensBefore: event.preparation.tokensBefore, details: {},
    } }));
  } }] });
  t.after(() => f.close()); f.seed(); f.respond(memoryPatch);
  await f.runtime.session.compact();
  const view = captured.context().read(captured.ctx());
  assert.equal(view.lastMaintenance?.engine, "ok");
  assert.equal(view.lastMaintenance?.native, "failed");
  assert.equal(view.lastMaintenance?.after, undefined);
  assert.match(detailsLines({ view, diagnostics: [] }), /Native save: failed/);
});

test("failed maintenance keeps the received terminal in the existing context report", async t => {
  const captured = port();
  const f = await fixture({ extras: captured.extras }); t.after(() => f.close());
  f.seed(); f.respond(() => fauxAssistantMessage("{\"add\":[]}", { stopReason: "length" }));
  await f.runtime.session.compact();
  const result = f.events.at(-1)!.result;
  assert(!result.ok); assert.equal(result.code, "RESPONSE");
  assert.equal(result.observations.stopReason, "length");
  const view = captured.context().read(captured.ctx());
  assert.equal(view.lastMaintenance?.stopReason, "length");
  assert.match(detailsLines({ view, diagnostics: [] }), /Response stop reason: length/);
  assert.match(detailsLines({ view, diagnostics: [] }), /Mechanical fallback: active \(RESPONSE:/);
  assert.equal(view.lastMaintenance?.native, "saved");
  assert.equal(view.lastMaintenance?.engine, "fail");
  assert.equal(view.lastMaintenance.firstMainInput, undefined);
  assert.equal(f.runtime.session.sessionManager.getEntries().filter(entry => entry.type === "compaction").length, 1);
});

test("last-maintenance input plan stays on frozen accounting after current model/budget change", async t => {
  const captured = port();
  const f = await fixture({ extras: captured.extras });
  t.after(() => f.close());
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.compact();
  const saved = captured.context().read(captured.ctx());
  const frozen = saved.lastMaintenance?.accounting?.extractionInputLimit;
  const frozenModel = saved.lastMaintenance?.model.id;
  assert(typeof frozen === "number");
  assert.equal(saved.current.model?.id, frozenModel);
  await f.runtime.session.setModel(f.faux.getModel("small")!);
  const switched = captured.context().read(captured.ctx());
  assert.equal(switched.lastMaintenance?.accounting?.extractionInputLimit, frozen);
  assert.equal(switched.lastMaintenance?.model.id, frozenModel);
  assert.notEqual(switched.current.model?.id, frozenModel);
  assert.notEqual(switched.current.budget.extractionInputLimit, frozen);
  const report = detailsLines({ view: switched, diagnostics: [] });
  const currentPlan = switched.current.budget.extractionInputLimit!.toLocaleString("en-US");
  const frozenPlan = frozen.toLocaleString("en-US");
  assert.match(report, new RegExp(`Maintenance input plan: ${currentPlan}`));
  assert.match(report, new RegExp(`Last-maintenance input plan: ${frozenPlan}`));
  assert.doesNotMatch(report, new RegExp(`Last-maintenance input plan: ${currentPlan}`));
  for (const line of maintenanceLines(switched.lastMaintenance)) {
    if (line.startsWith("Last-maintenance input plan:")) assert.equal(line, `Last-maintenance input plan: ${frozenPlan}`);
  }
});

test("session reset drops last maintenance from the shared report source without a model call", async t => {
  const captured = port();
  const f = await fixture({ extras: captured.extras });
  t.after(() => f.close());
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.compact();
  assert(captured.context().read(captured.ctx()).lastMaintenance);
  const calls = f.faux.state.callCount;
  await f.runtime.newSession();
  const empty = captured.context().read(captured.ctx());
  assert.equal(empty.lastMaintenance, undefined);
  assert.match(detailsLines({ view: empty, diagnostics: [] }), /No maintenance record in this context/);
  assert.equal(f.faux.state.callCount, calls);
});

test("model diagnostics deduplicate startup and selection, survive thinking changes, and reset with session", async t => {
  const notes: string[] = [];
  const h = await preparedSurface(t, { config: { memory: { hardMaxTokens: 1000 } }, bus: bus => bus.on("nunc:diagnostic", value => notes.push((value as { message: string }).message)) });
  const warnings = () => notes.filter(n => n.includes("memory.hardMaxTokens"));
  assert.equal(warnings().length, 1, "startup runs shared diagnostics");
  const original = h.f.faux.getModel();
  const dense = { ...original, id: "dense-output", maxTokens: 54000 };
  const registry = new ModelRegistry(h.f.modelRuntime);
  registry.registerProvider({ ...h.f.faux.provider, getModels: () => [original, dense] });
  await h.f.runtime.session.setModel(dense);
  assert.equal(notes.filter(n => n.includes("Oversized catalog output caps")).length, 1);
  h.f.runtime.session.setThinkingLevel("low");
  await h.f.runtime.session.setModel(original);
  await h.f.runtime.session.setModel(dense);
  assert.equal(notes.filter(n => n.includes("Oversized catalog output caps")).length, 1);
  assert.equal(warnings().length, 2, "one per model, including startup model");
  await h.f.runtime.newSession();
  assert.equal(warnings().length, 3, "new session startup diagnoses its initial model again");
  await h.f.runtime.session.setModel(dense);
  assert.equal(notes.filter(n => n.includes("Oversized catalog output caps")).length, 2);
});

for (const mode of ["bound", "model-change", "payload-change", "still-narrow", "no-longer-narrow", "virtual-route"] as const) {
  test(`Pi Responses loopback: first post-compaction input and memory tool (${mode})`, { timeout: 15000 }, async t => {
    const provider = "runway-loopback", id = "main";
    const replies: Response[] = [];
    const requests: { url?: string; body: string }[] = [];
    const server = createServer((req, res) => {
      req.setEncoding("utf8");
      let body = "";
      req.on("data", chunk => { body += chunk; });
      req.on("end", () => {
        requests.push({ ...(req.url === undefined ? {} : { url: req.url }), body });
        const reply = replies.shift();
        if (!reply) { res.writeHead(500).end(); return; }
        void reply.text().then(text => res.writeHead(200, { "content-type": "text/event-stream" }).end(text), () => res.writeHead(500).end());
      });
    });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
    const address = server.address(); assert(address && typeof address === "object");
    const diagnostics: string[] = [];
    let alterPayload = mode === "payload-change";
    const forecastNarrow = mode === "still-narrow" || mode === "no-longer-narrow";
    const h = await preparedSurface(t, { config: {
      ...(forecastNarrow ? { budget: { extraMainInputTokens: 16000 } } : {}),
      ...(mode === "virtual-route" ? { model: `${provider}/${id}` } : {}),
    }, flagValues: [["nunc-memory-tools", "true"]],
      bus: bus => bus.on("nunc:diagnostic", data => diagnostics.push((data as { message: string }).message)),
      extras: [{ name: "runway-loopback-payload", factory(pi) {
        pi.on("before_provider_request", event => {
          if (!alterPayload || !event.payload || typeof event.payload !== "object") return;
          alterPayload = false;
          return { ...event.payload, metadata: { fixture: "changed" } };
        });
      } }],
    });
    const registry = new ModelRegistry(h.f.modelRuntime);
    const { cost } = h.f.faux.getModel();
    registry.registerProvider(provider, { api: "openai-responses", baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "mock-key",
      models: [id, "other"].map(id => ({ id, name: id, contextWindow: 60000, maxTokens: 8192, cost, reasoning: false, input: ["text"] })) });
    const main = registry.find(provider, id), other = registry.find(provider, "other"); assert(main && other);
    const session = h.f.runtime.session;
    if (mode === "virtual-route") {
      registry.registerVirtualModel({ provider: "runway-router", id: "virtual", name: "Fixture router", contextWindow: 90000, maxTokens: 8192,
        route: () => ({ model: main, thinkingLevel: "off" }) });
      const virtual = registry.find("runway-router", "virtual"); assert(virtual);
      await session.setModel(virtual);
    } else await session.setModel(main);
    h.f.seed();
    replies.push(responsesSSE(id, JSON.stringify({ add: [{ key: "baseline", text: "Preserve the verified baseline." }],
      remove: [], priority: ["baseline"], required: ["baseline"] })));
    await session.compact();
    const view = () => h.context().read(h.ctx());
    const saved = view().lastMaintenance;
    assert.equal(saved?.native, "saved");
    assert.equal(saved.firstMainInput, null);
    const forecast = saved.accounting;
    assert(forecast && forecast.growthTokens !== null);
    assert.equal(forecast.growthTokens < 0.35 * forecast.effectiveTrigger, forecastNarrow);
    assert.equal(forecast.effectiveTrigger, mode === "virtual-route" ? 54000 : 24000);
    if (mode === "model-change") { await session.setModel(other); await session.setModel(main); }

    const item = { type: "function_call", id: "fc-read", call_id: "call-read", name: "nunc_memory_read", arguments: "{}", status: "completed" };
    const reportedInput = mode === "no-longer-narrow" ? 10000 : 24123;
    const usage = { input_tokens: reportedInput, input_tokens_details: { cached_tokens: 301 }, output_tokens: 400,
      output_tokens_details: { reasoning_tokens: 0 }, total_tokens: reportedInput + 400 };
    replies.push(new Response([
      { type: "response.created", response: { id: "response-read", model: id, status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", arguments: "" } },
      { type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "response-read", model: id, status: "completed", output: [item], usage } },
    ].map(event => `data: ${JSON.stringify(event)}\n\n`).join("")), responsesSSE(id, "Read complete.", { inputTokens: 23456 }));
    await session.prompt("Inspect your working memory.");
    assert.deepEqual(requests.map(r => r.url), Array(3).fill("/v1/responses"));
    assert.equal(replies.length, 0);
    assert.equal(h.f.faux.state.callCount, 0);
    const firstWire = JSON.parse(requests[1]!.body);
    assert(firstWire.tools.some((tool: { name: string }) => tool.name === "nunc_memory_read"));
    assert(firstWire.tools.some((tool: { name: string }) => tool.name === "nunc_memory_patch"));
    if (mode === "payload-change") assert.equal(firstWire.metadata.fixture, "changed");
    const toolResult = JSON.parse(requests[2]!.body).input.find((item: { type: string }) => item.type === "function_call_output");
    assert.equal(toolResult.call_id, "call-read");
    assert.deepEqual(JSON.parse(toolResult.output).slots.map((slot: { text: string }) => slot.text), ["Preserve the verified baseline."]);
    assert.deepEqual(view().lastMaintenance?.accounting, forecast);
    assert.doesNotMatch(await readFile(session.sessionFile!, "utf8"), /"firstMainInput"/);
    const observed = mode !== "model-change" && mode !== "payload-change";
    assert.deepEqual(view().lastMaintenance?.firstMainInput,
      observed ? { model: { provider, id, api: "openai-responses" }, inputTokens: reportedInput, effectiveTrigger: 24000 } : null);
    const health = h.context().readHealth!(h.ctx(), h.memory().read(h.ctx()));
    assert.equal(health.runwayAdvisory?.growthTokens, observed && mode !== "no-longer-narrow" ? -123 : undefined);
    await session.prompt("/nunc details");
    await session.prompt("/nunc details");
    for (const text of [diagnostics.at(-1)!, buildContextNodes(view()).get("scope:last-maintenance")!.preview]) {
      assert.match(text, /Candidate post-compaction runway:.*forecast/);
      const line = observed ? `reported input ${reportedInput.toLocaleString("en-US")} / effective trigger 24,000 · margin ${(24000 - reportedInput).toLocaleString("en-US")}` : "reported input and trigger margin unknown";
      assert(text.includes(line));
      if (observed) assert.match(text, /not live headroom/);
    }
    assert.equal(diagnostics.filter(msg => /^(Candidate post-compaction growth runway|First post-compaction main request margin) is narrow/.test(msg)).length,
      observed ? 1 : 0, "forecast and reported input share one warning episode");
  });
}

test("Pi Responses loopback: failed first declarative header leaves later usage out of the runway advisory", { timeout: 15000 }, async t => {
  const provider = "runway-header-loopback", id = "main";
  const env = "NUNC_TEST_RUNWAY_MODEL_HEADER";
  const previous = process.env[env];
  process.env[env] = "before-compaction";
  t.after(() => { if (previous === undefined) delete process.env[env]; else process.env[env] = previous; });
  const requests: Array<{ url: string | undefined; header: string | string[] | undefined }> = [];
  const server = createServer((req, res) => {
    requests.push({ url: req.url, header: req.headers["x-runway-fixture"] });
    req.resume();
    const reply = requests.length === 1
      ? responsesSSE(id, JSON.stringify({ add: [{ key: "baseline", text: "Preserve the verified baseline." }],
        remove: [], priority: ["baseline"], required: ["baseline"] }))
      : responsesSSE(id, "Second main request completed.", { inputTokens: 24063 });
    void reply.text().then(text => res.writeHead(200, { "content-type": "text/event-stream" }).end(text));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address(); assert(address && typeof address === "object");
  const diagnostics: Array<{ level: string; message: string }> = [];
  const h = await preparedSurface(t, { config: { budget: { extraMainInputTokens: 16000 } },
    bus: bus => bus.on("nunc:diagnostic", data => diagnostics.push(data as typeof diagnostics[number])) });
  const registry = new ModelRegistry(h.f.modelRuntime);
  registry.registerProvider(provider, { api: "openai-responses", baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "mock-key",
    models: [{ id, name: id, contextWindow: 60000, maxTokens: 8192, cost: h.f.faux.getModel().cost, reasoning: false, input: ["text"],
      headers: { "X-Runway-Fixture": `$${env}` } }] });
  const main = registry.find(provider, id); assert(main);
  const { session } = h.f.runtime;
  await session.setModel(main);
  h.f.seed();
  await session.compact();
  const view = () => h.context().read(h.ctx()).lastMaintenance;
  const health = () => h.context().readHealth!(h.ctx(), h.memory().read(h.ctx())).runwayAdvisory;
  const saved = view();
  assert.equal(saved?.native, "saved");
  assert.equal(saved.firstMainInput, null);
  const forecast = health();
  assert(forecast && "mainAfterTokens" in forecast);
  assert.equal(forecast.effectiveTrigger, 24000);
  assert.equal(forecast.growthTokens, saved.accounting?.growthTokens);
  assert.deepEqual(requests, [{ url: "/v1/responses", header: "before-compaction" }]);

  delete process.env[env];
  await session.prompt("First prompt cannot resolve its model header.");
  const failed = session.messages.findLast(message => message.role === "assistant");
  assert.equal(failed?.stopReason, "error");
  assert.match(failed.errorMessage ?? "", /Failed to resolve declarative model header "X-Runway-Fixture"/);
  assert.equal(requests.length, 1, "the failed first main dispatch sends no HTTP request");
  assert.equal(view()?.firstMainInput, null);

  process.env[env] = "after-repair";
  await session.prompt("Second prompt can use the same model and checkpoint.");
  assert.deepEqual(requests.slice(1), [{ url: "/v1/responses", header: "after-repair" }]);
  assert.equal(h.f.faux.state.callCount, 0);
  const completed = session.messages.findLast(message => message.role === "assistant");
  assert.equal(completed?.stopReason, "stop");
  assert.equal(completed.usage.input, 24063);
  assert.equal(view()?.compactionEntryId, saved.compactionEntryId);
  assert.deepEqual(view()?.accounting, saved.accounting);
  assert.equal(view()?.firstMainInput, null);
  assert.deepEqual(health(), forecast);
  assert.equal(diagnostics.filter(({ level, message }) => level === "warning" && message.startsWith("First post-compaction main request margin")).length, 0);
});

test("narrow candidate runway is separate from sufficient normal extraction headroom and warns once until invalidation", async t => {
  const notes: string[] = [];
  const h = await preparedSurface(t, { bus: bus => bus.on("nunc:diagnostic", value => notes.push((value as { message: string }).message)) });
  h.f.respond(() => fauxAssistantMessage(JSON.stringify({ add: [], remove: [], priority: [], required: [] })));
  let seeded = false;
  const prepare = () => {
    if (!seeded) { h.f.seed(); seeded = true; }
    const manager = h.f.runtime.session.sessionManager;
    manager.appendMessage({ role: "user", content: "Current indivisible work " + "x".repeat(60000), timestamp: 3 });
    h.f.runtime.session.agent.state.messages = manager.buildSessionContext().messages;
  };
  prepare();
  await h.f.runtime.session.compact();
  const result = h.f.events.at(-1)!.result;
  assert(result.ok, JSON.stringify(result));
  const a = result.observations.accounting!;
  assert.equal(a.normalHeadroomSufficient, true);
  assert(a.growthTokens! < 0.35 * a.effectiveTrigger);
  assert.equal(a.growthTokens, a.effectiveTrigger - a.mainAfterTokens!);
  const report = maintenanceLines(h.context().read(h.ctx()).lastMaintenance).join("\n");
  assert.match(report, /Normal-trigger headroom: sufficient/);
  assert.match(report, /Candidate post-compaction runway:.*narrow.*forecast/);
  const runway = () => notes.filter(n => n.includes("Candidate post-compaction growth runway"));
  assert.equal(runway().length, 1);
  assert.doesNotMatch(runway()[0]!, /reserveTokens/);
  prepare();
  await h.f.runtime.session.compact();
  assert.equal(runway().length, 1);
  h.f.runtime.session.setThinkingLevel("low");
  prepare();
  await h.f.runtime.session.compact();
  assert.equal(runway().length, 2);
  await h.f.runtime.session.prompt("/nunc model nunc-pi-fixture/small");
  assert.equal(runway().length, 2, "changing Role B must not re-arm a Role A runway episode");
  await h.f.runtime.session.prompt("/nunc details");
  assert.match(notes.at(-1)!, /Current warning: Candidate post-compaction growth runway/);
});


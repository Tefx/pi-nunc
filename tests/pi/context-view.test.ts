import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { fauxAssistantMessage, fauxProvider, InMemoryCredentialStore, normalizeContext, type Model, type Provider } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { createEventBus, ModelRegistry, ModelRuntime, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { estimateTextAndImageContentTokens } from "@earendil-works/pi-ai/utils/estimate";
import { bindHostSettings, contextSurface } from "pi-nunc/pi";
import { emptyMemory, renderMemoryWithFallback, loadPolicy, maintain, type MaintenanceResult, type ToolResultCleanupResult } from "../../src/engine/index.js";
import { piComplete } from "../../src/engine/pi-model.js";
import { detailsLines, maintenanceLines, lastMainLines } from "../../src/ui/status.js";
import { join } from "node:path";
import { historyPlanningEstimate, mainContext, memoryTokens, messageTokens, requestTokens, textTokens } from "../../src/engine/accounting.js";
import { Admission, type AdmissionObservation } from "../../src/pi/admission.js";
import { createContextSurface } from "../../src/pi/context.js";
import type { HostSettingsBinding } from "../../src/pi/index.js";
import { engineConfig, resolveExtractionSelection, type NuncConfig } from "../../src/pi/config.js";
import { applyLastUserTextAppend, createAppendExtension, SYNTHETIC_LAST_USER_APPEND, SYNTHETIC_LAST_USER_APPEND_B } from "./append-fixture.js";
import { project } from "../../src/pi/projection.js";
import { buildContextNodes } from "../../src/ui/context-tree.js";
import { answer, input } from "../engine/fixtures.js";
import { fixture, memoryPatch, surfacePort as port, preparedSurface as prepared, responsesSSE } from "./fixtures.js";

const LONG = "Exact body \u4e2d\u6587 🦉\n" + "z".repeat(4000);
const HOOK_A = "HOOK_A_TEMP_INJECTION";
const HOOK_B = "HOOK_B_TEMP_INJECTION";
const QUEUED = "queued-D-not-in-layout";

test("empty tools and empty M fallback match actual request planning", async t => {
  const h = await prepared(t);
  const manager = h.f.runtime.session.sessionManager;
  const kept = manager.appendMessage({ role: "user", content: "Current work", timestamp: 1 });
  const mechanicalFallback = { code: "RESPONSE" as const, message: "Extraction failed", retiredEntryCount: 2, firstKeptEntryId: kept };
  manager.appendCompaction(renderMemoryWithFallback([], mechanicalFallback), kept, 5000,
    { nunc: emptyMemory(), mechanicalFallback });
  const model = h.f.faux.getModel();
  const fixed = { systemPrompt: "Fixed policy", tools: [] };
  const surface = createContextSurface({ pi: h.pi(), memory: h.memory(), fixed: () => fixed,
    config: () => engineConfig({}, model, { reserveTokens: 36000, keepRecentTokens: 1 }) });
  const projected = project(manager.buildContextEntries());
  const view = surface.read(h.ctx()).current;
  assert.equal(view.layout.tools.tokens, 0);
  assert.equal(view.layout.tools.unknown, false);
  assert.equal(view.layout.memory?.slots.length, 0);
  assert(view.layout.memory!.tokens > 0);
  const expected = requestTokens(mainContext(fixed, [], projected.active, mechanicalFallback));
  assert.equal(view.layout.planning?.tokens, expected);
  assert.equal(view.layout.heuristic.tokens, expected);
  assert(expected > requestTokens(mainContext(fixed, [], projected.active)));
});

test("context separates session, frozen maintenance execution, and target identities", async t => {
  const h = await prepared(t);
  const ctx = h.ctx();
  const main = ctx.model!;
  const target = h.f.faux.getModel("small");
  assert(target);
  const execution = fauxProvider({ api: "openai-completions", provider: "acme", models: [{ id: "extract", contextWindow: 48000, maxTokens: 4000 }] });
  ctx.modelRegistry.registerProvider(execution.provider);
  const engineInput = await input();
  const settings = { reserveTokens: 36000, keepRecentTokens: 1 };
  const config = engineConfig({}, main, settings);
  let routing: NuncConfig = { model: "acme/extract:off", extraction: { outputTokens: 2000, toolResults: "full" } };
  const surface = createContextSurface({ pi: h.pi(), memory: h.memory(), fixed: () => engineInput.fixed,
    config: () => config, extraction: context => resolveExtractionSelection(routing, context) });
  const hostModel = ctx.modelRegistry.getAll().find(model => model.provider === "acme" && model.id === "extract")!;
  const selected = resolveExtractionSelection(routing, ctx);
  const current = surface.read(ctx).current;
  assert.equal(current.model?.id, main.id);
  assert.equal(current.budget.modelWindow, main.contextWindow);
  assert.equal(current.budget.triggerTokens, config.triggerTokens);
  assert.equal(current.budget.mainBeforeTokens, current.layout.planning?.tokens);
  assert.deepEqual(current.extractionModel, { id: "extract", provider: "acme", api: "openai-completions" });
  assert.equal(current.configuredExtractionModel, "acme/extract");
  assert.equal(current.extractionSource, "config");
  assert.equal(current.extractionSelector, "acme/extract:off");
  assert.equal(current.extractionThinking, "off");
  assert.equal(current.configuredExtractionThinking, "off");
  assert.equal(current.extractionThinkingInherited, false);
  assert.equal(current.budget.extractionInputLimit, 48000 - 2000 - selected.budget.safetyTokens);
  assert.equal(current.budget.extractionOutputCapTokens, 2000);

  const { fixed, memory, active } = engineInput;
  surface.beginMaintenance({ fixed, memory, active, ctx, model: main, config, reason: "manual", extraction: selected });
  // Later catalog changes must not leak into the attempt or its provider request.
  const hostInput = [...hostModel.input];
  hostModel.input.length = 0;
  let result: MaintenanceResult;
  try {
    result = await maintain({ ...engineInput, model: main, config, extraction: selected,
      target: { model: target, config: engineConfig({}, target, settings) } }, async request => {
      assert.equal(request.model.id, "extract");
      assert.deepEqual(request.model.input, hostInput);
      return answer(undefined, request.model);
    });
  } finally { hostModel.input.push(...hostInput); }
  assert(result.ok, result.ok ? "" : result.message);
  surface.noteEngine(result);
  routing = { model: "acme/extract:high" };
  const view = surface.read(ctx);
  assert.match(view.current.extractionError ?? "", /thinking high is unsupported/);
  const last = view.lastMaintenance!;
  assert.equal(last.model.id, main.id);
  assert.equal(last.modelWindow, main.contextWindow);
  assert.deepEqual(last.extractionModel, current.extractionModel);
  assert.equal(last.extractionSource, "config");
  assert.equal(last.extractionSelector, "acme/extract:off");
  assert.equal(last.extractionThinking, "off", "the recorded attempt does not follow live settings");
  assert.equal(last.extractionBudget?.extractionOutputTokens, 2000);
  assert.equal(last.target?.modelId, target.id);
  const report = detailsLines({ view, diagnostics: [] });
  assert.match(report, /Main session model: nunc-pi-fixture\/large/);
  assert.match(report, /Main projected input: \d+ · runway /);
  assert.match(report, /Extraction unavailable: .*thinking high is unsupported/);
  assert.match(report, /Maintenance execution model: acme\/extract · configured acme\/extract/);
  assert.match(report, /Maintenance thinking: off · configured off/);
  assert.match(report, /Target: nunc-pi-fixture\/small/);

  surface.beginMaintenance({ fixed, memory, active, ctx, model: main, config, reason: "manual",
    extraction: { extractionError: view.current.extractionError!, configuredModel: "acme/extract", configuredThinking: "high" } });
  const failed = surface.read(ctx).lastMaintenance!;
  assert.equal(failed.extractionBudget, undefined);
  assert.equal(failed.target, undefined);
  assert.equal(failed.mainPlan?.effectiveTrigger, current.budget.effectiveTrigger);
  assert.match(maintenanceLines(failed).join("\n"), /Main before: [\d,]+ \/ input plan [\d,]+/);
});

test("static trigger deficit is only reported when both resolved budgets establish inversion", async t => {
  const h = await prepared(t);
  const ctx = h.ctx();
  const model = ctx.model!;
  const config = engineConfig({ budget: { extraMainInputTokens: 100 } }, model, { reserveTokens: 36000, keepRecentTokens: 1 });
  let failConfig = false;
  let routing: NuncConfig = { model: "nunc-pi-fixture/small", budget: { extraExtractionInputTokens: 200 } };
  const surface = createContextSurface({ pi: h.pi(), memory: h.memory(), fixed: () => ({ systemPrompt: "", tools: [] }),
    config: () => { if (failConfig) throw new Error("Unavailable main budget"); return config; },
    extraction: current => resolveExtractionSelection(routing, current) });
  const current = () => surface.read(ctx).current;
  assert.equal(current().budget.staticTriggerBudgetDeficit, undefined);

  routing.budget = { extraExtractionInputTokens: 15000 };
  const inverted = current().budget;
  const deficit = inverted.staticTriggerBudgetDeficit!;
  assert.equal(deficit.normalExtractionAtTrigger, inverted.effectiveTrigger! + 14900);
  assert.equal(deficit.extractionInputLimit, 45000 - 8192 - 1024);
  const health = surface.readHealth(ctx);
  assert.equal(health.capacityAdvisory, true);
  assert.equal(health.headroomAdvisory?.source, "static");
  assert.equal(health.activeWarningSummary, health.headroomAdvisory?.summary);
  assert.deepEqual(surface.readHealth(ctx), health, "reads leave the episode unchanged");

  failConfig = true;
  assert.equal(current().budget.staticTriggerBudgetDeficit, undefined);
  assert.equal(surface.readHealth(ctx).capacityAdvisory, false);
  failConfig = false;
  routing = { ...routing, model: "acme/missing" };
  assert.equal(current().budget.staticTriggerBudgetDeficit, undefined);
  assert.match(surface.readHealth(ctx).routeFault ?? "", /Unknown extraction model/);
  routing.model = "nunc-pi-fixture/small";
  assert.equal(surface.read({ ...ctx, model: undefined }).current.budget.staticTriggerBudgetDeficit, undefined);
});

test("readHealth shares one live settings read without cloning or building a layout", async t => {
  const h = await prepared(t, { configFlag: false });
  const ctx = h.ctx();
  let reads = 0;
  const nunc = { model: "nunc-pi-fixture/large", budget: { extraExtractionInputTokens: 40_000 } };
  const bind: HostSettingsBinding = install => install({ readSettings: () => {
    reads++;
    return { compaction: h.f.settings.getCompactionSettings(), blockImages: false, nunc };
  } });
  h.pi().events.emit("nunc:host-settings", bind);
  const surface = h.context();
  reads = 0;
  const builds = t.mock.method(ctx.sessionManager, "buildContextEntries");
  const clones = t.mock.method(globalThis, "structuredClone");
  try {
    const health = surface.readHealth!(ctx);
    assert.equal(health.routeFault, undefined);
    assert.equal(health.headroomAdvisory?.source, "static");
    nunc.budget.extraExtractionInputTokens = 0;
    assert.equal(surface.readHealth!(ctx).capacityAdvisory, false, "the next read observes live settings");
    assert.deepEqual({ reads, builds: builds.mock.callCount(), clones: clones.mock.callCount() },
      { reads: 2, builds: 0, clones: 0 });
  } finally { clones.mock.restore(); builds.mock.restore(); }
});

test("confirmed small compactions on automatic output routes advise against the trigger limit, not the request limit", async t => {
  for (const [contextWindow, deficit] of [[52000, false], [38000, true]] as const) {
    await t.test(deficit ? "real trigger deficit" : "fits at the trigger", async t => {
      const h = await prepared(t);
      const ctx = h.ctx();
      const manager = h.f.runtime.session.sessionManager;
      const model = ctx.model!;
      const config = engineConfig({}, model, { reserveTokens: 36000, keepRecentTokens: 1 });
      const sample = await input();
      manager.appendMessage({ role: "user", content: "Previous work", timestamp: 1 });
      manager.appendMessage({ role: "user", content: "Continue", timestamp: 2 });
      const { active, memory } = project(manager.buildContextEntries());
      const selected = resolveExtractionSelection({}, ctx);
      const extraction = { ...selected, model: { ...selected.model, id: "auto-extraction", contextWindow, maxTokens: 40000 } };
      assert.equal(extraction.budget.outputAuto, true);
      const memorySurface = h.memory();
      const surface = createContextSurface({ pi: h.pi(), memory: memorySurface, fixed: () => sample.fixed,
        config: () => config, extraction: () => extraction });
      const health = () => surface.readHealth(ctx, memorySurface.read(ctx));
      assert.equal(health().headroomAdvisory, undefined, "no deficit from the static estimate alone");
      const triggerLimit = surface.read(ctx).current.budget.extractionInputLimit;
      assert.equal(triggerLimit, contextWindow - 8192 - extraction.budget.safetyTokens);
      const start = { ctx, model, config, fixed: sample.fixed, active, memory, reason: "manual", extraction };
      surface.beginMaintenance(start);
      const result = await maintain({ ...sample, ...start }, async request => answer(undefined, request.model));
      assert(result.ok, result.ok ? "" : result.message);
      const a = result.observations.accounting!;
      assert(a.outputReserveTokens > 8192, "the current request reserves more than the floor");
      assert(a.normalExtractionAtTrigger > a.extractionInputLimit);
      assert.equal(a.normalExtractionAtTrigger > triggerLimit, deficit);
      surface.noteEngine(result);
      assert.equal(health().headroomAdvisory, undefined, "unconfirmed observations do not advise");
      const { candidate } = result;
      const checkpoint = manager.appendCompaction(candidate.summary, candidate.firstKeptEntryId, a.mainBeforeTokens,
        { nunc: candidate.memory }, true);
      assert(surface.noteNative("saved"));
      assert.equal(memorySurface.read(ctx).contextLayout.latestCompactionId, checkpoint);

      const committed = health();
      assert.equal(committed.runwayAdvisory, undefined);
      assert.equal(committed.capacityAdvisory, deficit);
      if (deficit) {
        const advisory = committed.headroomAdvisory;
        assert.equal(advisory?.source, "measured");
        assert.equal(advisory.normalExtractionAtTrigger, a.normalExtractionAtTrigger);
        assert.equal(advisory.extractionInputLimit, a.triggerExtractionInputLimit);
        assert.equal(advisory.extractionInputLimit, triggerLimit);
        assert(advisory.extractionInputLimit > a.extractionInputLimit);
        assert(advisory.summary.includes(`extraction input limit (${triggerLimit} tokens)`));
        assert.equal(committed.activeWarningSummary, advisory.summary);
      } else {
        assert.equal(committed.headroomAdvisory, undefined);
      }
    });
  }
});

test("committed headroom and runway survive newer attempts and bind to independent live inputs", async t => {
  const h = await prepared(t);
  const ctx = h.ctx();
  const manager = h.f.runtime.session.sessionManager;
  const model = ctx.model!;
  const config = engineConfig({}, model, { reserveTokens: 36000, keepRecentTokens: 1 });
  const s = await input();
  manager.appendMessage({ role: "user", content: "Previous work", timestamp: 1 });
  manager.appendMessage({ role: "user", content: "Indivisible current work " + "x".repeat(60000), timestamp: 2 });
  const active = project(manager.buildContextEntries()).active;
  const memory = h.memory();
  const selected = resolveExtractionSelection({}, ctx);
  const before = { ...selected, model: { ...selected.model, id: "extraction", contextWindow: 28000, maxTokens: 3000 },
    budget: { ...selected.budget, outputTokens: 2000, outputAuto: false } };
  let extraction = before;
  const surface = createContextSurface({ pi: h.pi(), memory,
    fixed: () => { throw new Error("Health must not inspect fixed context"); }, config: () => config, extraction: () => extraction });
  const start = { ctx, model, config, fixed: s.fixed, active, memory: s.memory, reason: "manual", extraction };
  surface.beginMaintenance(start);
  const result = await maintain({ ...s, ...start, extraction }, async request => answer({
    priority: ["fact"], required: ["fact"], remove: [], add: [{ key: "fact", text: "Retain this important constraint." }],
  }, request.model));
  assert(result.ok, result.ok ? "" : result.message);
  const accounting = result.observations.accounting!;
  assert.equal(accounting.triggerExtractionInputLimit, accounting.extractionInputLimit, "fixed-output limits coincide");
  // An older observation carries only the resolved limit.
  const { triggerExtractionInputLimit: _triggerLimit, ...legacyAccounting } = accounting;
  surface.noteEngine({ ...result, observations: { ...result.observations, accounting: legacyAccounting } });
  const { candidate } = result;
  const checkpoint = manager.appendCompaction(candidate.summary, candidate.firstKeptEntryId, accounting.mainBeforeTokens,
    { nunc: candidate.memory }, true);
  const bindFirst = surface.noteNative("saved");
  assert(bindFirst);
  const health = (current = ctx) => surface.readHealth(current, memory.read(current));
  const committed = health();
  assert.equal(committed.headroomAdvisory?.source, "measured");
  assert.equal(committed.headroomAdvisory.extractionInputLimit, accounting.extractionInputLimit);
  assert(committed.runwayAdvisory);
  assert(committed.episodeKeys.headroom && committed.episodeKeys.runway);
  assert.equal(committed.activeWarningSummary, committed.headroomAdvisory?.summary);

  surface.beginMaintenance({ ...start, memory: candidate.memory });
  assert.deepEqual(health(), committed);
  const failed = await maintain({ ...s, ...start, config, extraction }, async request => ({ ...answer(undefined, request.model), content: [{ type: "text", text: "Incomplete response" }] }));
  assert(!failed.ok && failed.fallbackCandidate);
  surface.noteEngine(failed);
  surface.noteNative("failed");
  assert.deepEqual(health(), committed);

  const changedThinking = health({ ...ctx, thinkingLevel: "high" });
  assert.equal(changedThinking.runwayAdvisory, undefined);
  assert.equal(changedThinking.episodeKeys.headroom, committed.episodeKeys.headroom);
  extraction = { ...before, model: { ...before.model, id: "wider", contextWindow: 50000 } };
  assert.equal(health().headroomAdvisory, undefined);
  assert.equal(health().episodeKeys.runway, committed.episodeKeys.runway);
  extraction = before;
  const revision = memory.read(ctx).revision;
  assert(memory.patch(ctx, { expectedRevision: revision, remove: [candidate.memory.slots[0]!.id] }).ok);
  assert.equal(memory.read(ctx).contextLayout.latestCompactionId, checkpoint);
  assert.equal(health().runwayAdvisory, undefined);
  assert.equal(health().episodeKeys.headroom, committed.episodeKeys.headroom);

  const path = { id: checkpoint, leafId: manager.getLeafId() };
  assert.equal(bindFirst(ctx, model, config, { ...path, id: "wrong-checkpoint" }), undefined);
  assert.equal(bindFirst(ctx, model, config, { ...path, leafId: "wrong-leaf" }), undefined);
  assert.equal(bindFirst(ctx, { ...model, id: "wrong-main" }, config, path), undefined);
  const pendingFirst = bindFirst(ctx, model, config, path);
  assert(pendingFirst);
  surface.beginMaintenance({ ...start, memory: candidate.memory });
  surface.noteEngine(failed);
  const fallback = failed.fallbackCandidate;
  const fallbackInfo = { code: "RESPONSE" as const, message: failed.message,
    firstKeptEntryId: fallback.firstKeptEntryId, retiredEntryCount: fallback.retiredEntryIds.length };
  surface.noteFallback(fallbackInfo, fallback);
  manager.appendCompaction(renderMemoryWithFallback(fallback.memory.slots, fallbackInfo), fallback.firstKeptEntryId, 20000,
    { nunc: fallback.memory, mechanicalFallback: fallbackInfo }, true);
  surface.noteNative("saved");
  assert.equal(health().capacityAdvisory, false, "an older checkpoint cannot advise the active fallback path");
  pendingFirst(committed.runwayAdvisory.effectiveTrigger + 1);
  assert.equal(bindFirst(ctx, model, config, path), undefined, "even a matching projection ID cannot bind on another path");
  manager.branch(checkpoint);
  assert.deepEqual(health(), committed, "the late off-path completion did not replace the forecast");
});

test("retain-none inspection separates an unsent cut, a delegated cut, and a confirmed save", async t => {
  let closeAdmission: (() => void) | undefined;
  t.after(() => closeAdmission?.());
  const h = await prepared(t);
  const ctx = h.ctx();
  const manager = h.f.runtime.session.sessionManager;
  const model = ctx.model!;
  const config = engineConfig({ extraction: { outputTokens: 2000 } }, model, { reserveTokens: 36000, keepRecentTokens: 1 });
  const selected = resolveExtractionSelection({ extraction: { outputTokens: 2000 } }, ctx);
  const extraction = { ...selected, model: { ...selected.model, contextWindow: 31500 } };
  let liveExtraction = extraction;
  const sample = await input();
  const fixed = { systemPrompt: "x".repeat(70000), tools: [] };
  const memory = h.memory();
  const old = manager.appendMessage({ role: "user", content: "Close this topic", timestamp: 1 });
  const latest = manager.appendMessage(answer(undefined, model));
  const active = project(manager.buildContextEntries()).active;
  const surface = createContextSurface({ pi: h.pi(), memory, fixed: () => fixed, config: () => config,
    extraction: () => liveExtraction });
  let rejectBeforeAuthorization = true;
  const admission = new Admission(h.pi(), () => rejectBeforeAuthorization
    ? { ...config, extraction: { ...extraction.budget, inputLimit: 100 } }
    : { ...config, extraction: extraction.budget }, event => surface.observeAdmission(event));
  closeAdmission = () => admission.close(ctx);
  admission.ensure(ctx, extraction.model);
  const start = { fixed, memory: sample.memory, active, ctx, model, config, reason: "manual", extraction };
  const run = () => maintain({ ...sample, ...start, retention: "none" }, admission.complete(piComplete(ctx.modelRegistry)));
  const health = () => surface.readHealth(ctx, memory.read(ctx));
  assert.equal(health().headroomAdvisory, undefined);

  const inspect = (expectedCut: string, saved = false) => {
    const view = surface.read(ctx);
    assert.equal(view.lastMaintenance?.retention, "none");
    const nodes = buildContextNodes(view);
    const details = detailsLines({ view, diagnostics: [] });
    const summary = nodes.get("scope:last-maintenance")!.preview;
    for (const report of [details, summary]) {
      assert(report.includes(expectedCut), report);
      assert.doesNotMatch(report, /\bnull\b|Normal-trigger headroom|reserveTokens/);
      assert.equal(report.includes("Native save: saved · after"), saved);
    }
    assert.equal(nodes.has("maint:after"), saved);
    return { last: view.lastMaintenance!, nodes, summary };
  };

  const unknownCut = "B/K unknown (no extraction cut yet)";
  surface.beginMaintenance({ ...start, retention: "none" });
  assert.equal(inspect(unknownCut).last.native, "pending");
  const rejected = await run();
  assert(!rejected.ok && rejected.message.includes("Nunc local CAPACITY"), rejected.ok ? "Unexpected candidate" : rejected.message);
  assert.equal(h.f.faux.state.callCount, 0);
  surface.noteEngine(rejected);
  surface.noteNative("failed");
  assert.equal(inspect(unknownCut).last.cut, undefined);

  rejectBeforeAuthorization = false;
  const cutLabel = "B 2 · K 0 · firstKept none";
  surface.beginMaintenance(start);
  h.f.respond(() => fauxAssistantMessage("Not a patch"));
  const failed = await run();
  assert(!failed.ok && failed.code === "RESPONSE", failed.ok ? "Unexpected candidate" : failed.message);
  assert.deepEqual(surface.read(ctx).lastMaintenance?.cut, { retiredEntryIds: [old, latest], keptEntryIds: [], firstKeptEntryId: null });
  surface.noteEngine(failed);
  surface.noteNative("failed");
  const delegated = inspect(cutLabel);
  assert.equal(delegated.last.candidate, undefined);
  assert(delegated.nodes.get("maint:cut")!.preview.includes(cutLabel));
  assert.match(delegated.summary, /Input estimate: full [\d,]+ → selected [\d,]+/);

  for (const native of ["failed", "saved"] as const) {
    surface.beginMaintenance(start);
    h.f.respond(memoryPatch);
    const result = await run();
    assert(result.ok, result.ok ? "" : result.message);
    surface.noteEngine(result);
    const pending = inspect(cutLabel);
    assert(pending.nodes.get("maint:candidate")!.preview.includes(cutLabel));
    assert.match(pending.summary, /Candidate post-compaction runway: .* · narrow/);
    const accounting = result.observations.accounting!;
    assert.equal(accounting.normalHeadroomSufficient, false, "the flush would pollute measured rolling advice without the mode guard");
    if (native === "saved") {
      manager.appendCompaction(result.candidate.summary, result.candidate.firstKeptEntryId, accounting.mainBeforeTokens,
        { nunc: result.candidate.memory }, true);
    }
    surface.noteNative(native);
    const settled = inspect(cutLabel, native === "saved");
    assert.equal(settled.last.native, native);
    assert.equal(health().headroomAdvisory, undefined);
    assert.equal(health().runwayAdvisory?.growthTokens, native === "saved" ? accounting.growthTokens : undefined);
  }
  const runway = health().runwayAdvisory;
  liveExtraction = { ...extraction, model: { ...extraction.model, contextWindow: 27000 } };
  assert.equal(health().headroomAdvisory?.source, "static");
  assert.deepEqual(health().runwayAdvisory, runway);
});

test("health distinguishes benign empty sessions and scans edited native images only for text-only extraction", async t => {
  const h = await prepared(t);
  const ctx = h.ctx();
  const manager = h.f.runtime.session.sessionManager;
  const model = ctx.model!;
  const config = engineConfig({}, model, { reserveTokens: 36000, keepRecentTokens: 1 });
  let routing: NuncConfig = {};
  let inputs = model.input;
  const surface = createContextSurface({ pi: h.pi(), memory: h.memory(),
    fixed: () => { throw new Error("Health must not build a layout"); }, config: () => config,
    extraction: current => { const selected = resolveExtractionSelection(routing, current); return { ...selected, model: { ...selected.model, input: inputs } }; } });
  const missing = { ...ctx, model: undefined };
  assert.equal(surface.readHealth(missing, h.memory().read(missing)).routeFault, undefined);
  routing.model = "session:low";
  assert.equal(surface.readHealth(missing, h.memory().read(missing)).routeFault, undefined);
  routing.model = "acme/missing";
  assert.match(surface.readHealth(missing, h.memory().read(missing)).routeFault ?? "", /Unknown extraction model/);
  delete routing.model;

  const id = manager.appendMessage({ role: "user", timestamp: 1, content: [{ type: "image", data: "AA==", mimeType: "image/png" }] });
  const snapshot = h.memory().read(ctx);
  assert.match(surface.readHealth(missing, snapshot).routeFault ?? "", /No session model/);
  let scans = 0;
  const observed = { ...ctx, sessionManager: new Proxy(ctx.sessionManager, { get(target, key) {
    if (key === "buildSessionProjection") return () => { scans++; return target.buildSessionProjection(); };
    const value: unknown = Reflect.get(target, key);
    return typeof value === "function" ? value.bind(target) : value;
  } }) };
  assert.equal(surface.readHealth(observed, snapshot).routeFault, undefined);
  assert.equal(scans, 0);
  inputs = ["image"];
  assert.match(surface.readHealth(observed, snapshot).routeFault ?? "", /cannot accept text/);
  assert.equal(scans, 0);
  inputs = ["text"];
  assert.match(surface.readHealth(observed, snapshot).routeFault ?? "", /cannot accept native images/);
  assert.equal(scans, 1);
  manager.appendContextEdit(id, { content: "Native image removed" });
  assert.equal(surface.readHealth(observed, h.memory().read(ctx)).routeFault, undefined);
  assert.equal(scans, 2);
});

test("current memory position becomes unknown after native edits lose the sent boundary correspondence", async t => {
  const { f, memory, context, ctx } = await prepared(t);
  const manager = f.runtime.session.sessionManager;
  const initial = memory().read(ctx());
  assert(memory().patch(ctx(), { expectedRevision: initial.revision, add: [{ key: "note", text: "Keep this constraint." }] }).ok);
  await f.runtime.session.prompt("Establish the memory boundary");
  const before = context().read(ctx()).current.layout;
  assert.equal(before.memoryIndex, 1);
  const boundary = manager.getBranch().find(entry => entry.type === "message" && entry.message.role === "user");
  assert(boundary?.type === "message" && boundary.message.role === "user");
  manager.appendContextEdit(boundary.id, { content: "Native replacement of the boundary body" });
  const changed = context().read(ctx());
  assert.equal(changed.current.layout.memoryIndex, undefined);
  assert.match(buildContextNodes(changed).get("current:M")!.preview, /R projection insertion point, zero-based\): unknown/);
  assert(changed.current.layout.messages.some(row => row.preview.includes("Native replacement")));
  manager.appendContextEdit(boundary.id, { content: boundary.message.content });
  assert.equal(context().read(ctx()).current.layout.memoryIndex, 1, "restored correspondence recovers the index without a new send");
  manager.appendMessage(structuredClone(boundary.message));
  assert.equal(context().read(ctx()).current.layout.memoryIndex, undefined, "duplicate visible units are ambiguous");
  manager.appendContextEdit(boundary.id, null);
  assert.equal(context().read(ctx()).current.layout.memoryIndex, undefined, "an omitted boundary has no position");
});

test("current memory position becomes unknown when a native edit opens a tool call before the boundary", async t => {
  const { f, memory, context, ctx } = await prepared(t);
  const manager = f.runtime.session.sessionManager;
  const earlier = manager.appendMessage(answer(undefined, f.faux.getModel()));
  const initial = memory().read(ctx());
  assert(memory().patch(ctx(), { expectedRevision: initial.revision, add: [{ key: "note", text: "Keep this constraint." }] }).ok);
  await f.runtime.session.prompt("Establish a completed prefix");
  assert.equal(context().read(ctx()).current.layout.memoryIndex, 2);
  manager.appendContextEdit(earlier, { content: [{ type: "toolCall", id: "pending", name: "read", arguments: { path: "file.txt" } }] });
  assert.equal(context().read(ctx()).current.layout.memoryIndex, undefined);
});

test("maintenance cut ignores system-policy JSON examples and records only user source blocks", async t => {
  const h = await prepared(t);
  h.f.seed();
  const active = project(h.f.runtime.session.sessionManager.buildContextEntries()).active;
  h.f.respond(memoryPatch);
  await h.f.runtime.session.compact();
  const result = h.f.events[0]!.result;
  assert(result.ok);
  const model = h.f.faux.getModel();
  const surface = createContextSurface({ pi: h.pi(), memory: h.memory(), fixed: () => ({ systemPrompt: "", tools: [] }),
    config: () => engineConfig({}, model, { reserveTokens: 36000, keepRecentTokens: 1 }) });
  const source = { ctx: h.ctx(), model, fixed: { systemPrompt: "", tools: [] }, memory: emptyMemory(), active, reason: "manual" };
  surface.beginMaintenance(source);
  const kept = result.candidate.kept.map(entry => entry.entryId);
  const sources = [...result.candidate.retiredEntryIds.map(entryId => ({ region: "B", entryId })), ...kept.map(entryId => ({ region: "K", entryId }))];
  const context = normalizeContext({ messages: [
    { role: "system", content: JSON.stringify({ region: "K", entryId: "policy-example" }), timestamp: 0 },
    { role: "user", content: sources.map(source => JSON.stringify(source)).join("\n"), timestamp: 1 },
  ] });
  // An overlapping UI cleanup request contains only K. It cannot claim the
  // native compaction's cut before the actual B/K request is observed.
  surface.observeAdmission({ ctx: h.ctx(), model, context: normalizeContext({ messages: [
    { role: "user", content: JSON.stringify({ region: "K", entryId: "ui-cleanup-only" }), timestamp: 1 },
  ] }), observation: { kind: "maintenance", outcome: "delegate" } });
  assert.equal(surface.read(h.ctx()).lastMaintenance?.cut, undefined);
  surface.observeAdmission({ ctx: h.ctx(), model, context, observation: { kind: "maintenance", outcome: "reject", code: "CAPACITY" } });
  assert.equal(surface.read(h.ctx()).lastMaintenance?.cut, undefined, "a rejected request did not send a cut");
  surface.observeAdmission({ ctx: h.ctx(), model, context, observation: { kind: "maintenance", outcome: "delegate" } });
  const cleanup: ToolResultCleanupResult = {
    applied: [], skipped: [],
    persisted: [{ entryId: "tool-entry", messageIndex: 0, toolCallId: "tool-call", toolName: "read", kind: "semantic", action: "omit", text: "omitted", originalLength: 100, cleanedLength: 7, netSavings: 93 }],
    unavailable: [{ ref: { entryId: "tool-entry", messageIndex: 0 }, reason: "disabled" }],
  };
  const withCleanup: MaintenanceResult = { ...result, candidate: { ...result.candidate, toolResultCleanup: cleanup },
    observations: { ...result.observations, accounting: { ...result.observations.accounting!, organizingTarget: 8_193 } } };
  surface.noteEngine(withCleanup);
  const pending = maintenanceLines(surface.read(h.ctx()).lastMaintenance).join("\n");
  assert.match(pending, /Memory organizing target: 8,193/);
  assert.match(pending, /Memory planning limit:/);
  assert.match(pending, /Candidate M \(not saved\)/);
  assert.match(pending, /candidate; not saved\): 1 persisted \/ 0 applied · 1 unavailable/);
  assert.match(pending, /Cleanup unavailable: disabled \(1\)/);
  assert.doesNotMatch(pending, /Saved checkpoint M/);
  surface.noteNative("saved");
  const view = surface.read(h.ctx()).lastMaintenance!;
  assert.deepEqual(view.cut?.keptEntryIds, kept);
  assert.equal(view.cut?.firstKeptEntryId, kept[0]);
  assert.deepEqual(view.after?.keptEntryIds, kept);
  assert(!JSON.stringify(view.cut).includes("policy-example"));
  assert.match(maintenanceLines(view).join("\n"), /saved checkpoint\): 1 persisted \/ 0 applied · 1 unavailable/);

  const manager = h.f.runtime.session.sessionManager;
  const failureLeaf = manager.appendMessage({ role: "user", content: "Next attempt", timestamp: 90 });
  const policyFile = join(h.f.dir, "missing-test-policy.md");
  surface.beginMaintenance({ ...source, entry: { sessionId: manager.getSessionId(), leafId: failureLeaf } });
  await assert.rejects(loadPolicy({ policyFile }), error => {
    surface.noteInvalidated(error);
    return true;
  });
  surface.noteNative("failed");
  const failure = surface.read(h.ctx()).lastMaintenance!;
  assert.equal(failure.leafId, failureLeaf);
  assert.equal(failure.native, "failed");
  assert.equal(failure.engine, "not run");
  assert.equal(failure.code, "CONFIG");
  assert(failure.message?.includes(policyFile));
  assert.equal(failure.after, undefined);
  manager.branch(view.leafId!);
  assert.equal(surface.read(h.ctx()).lastMaintenance, undefined);
});



for (const imageTokens of [undefined, 512]) test(`current F/M/R counts, tool association, packaging, and long bodies stay original (${imageTokens ?? "Pi image default"})`, async t => {
  const { f, memory, context, ctx, pi } = await prepared(t, { config: imageTokens === undefined ? {} : { budget: { imageTokens } } });
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.compact();
  const manager = f.runtime.session.sessionManager;
  manager.appendMessage({ role: "user", content: LONG, timestamp: 2 });
  manager.appendMessage({ ...answer({}, f.faux.getModel()), stopReason: "toolUse", content: [{ type: "thinking", thinking: "Need the file" }, { type: "toolCall", id: "c1", name: "read", arguments: { path: "fixture.txt", exact: "ARG_BODY" } }] });
  manager.appendMessage({ role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "TOOL_BODY_ORIGINAL" }], isError: false, timestamp: 0 });
  f.runtime.session.agent.state.messages = manager.buildSessionContext().messages;
  const before = manager.getEntries().length;
  const view = context().read(ctx());
  const mem = memory().read(ctx());
  assert.equal(view.current.revision, mem.revision);
  assert.deepEqual(view.current.layout.memory?.slots, mem.memory.slots);
  assert.equal(view.current.contextLayout.slotCount, mem.contextLayout.slotCount);
  assert.equal(view.current.layout.messageCount, view.current.layout.messages.length);
  assert.equal(view.current.layout.blockCount, view.current.layout.messages.reduce((n, message) => n + message.blocks.length, 0));
  assert.notEqual(view.current.layout.messageCount, view.current.layout.blockCount);
  const long = view.current.layout.messages.find(message => message.blocks.some(block => block.text === LONG));
  assert(long);
  assert.equal(long.blocks.find(block => block.type === "text")?.text, LONG);
  const assoc = view.current.layout.associations.find(item => item.toolCallId === "c1");
  assert(assoc);
  assert.equal(assoc.toolName, "read");
  const call = view.current.layout.messages[assoc.callOrder]!;
  const result = view.current.layout.messages[assoc.resultOrder]!;
  assert.equal(call.blocks.some(block => block.type === "toolCall" && block.arguments && (block.arguments as { exact?: string }).exact === "ARG_BODY"), true);
  assert.equal(result.toolCallId, "c1");
  assert.equal(result.blocks.some(block => block.text === "TOOL_BODY_ORIGINAL"), true);
  const projected = project(manager.buildContextEntries());
  const expected = requestTokens(mainContext({ systemPrompt: ctx().getSystemPrompt(), tools: pi().getActiveTools().map(name => {
    const tool = pi().getAllTools().find(item => item.name === name);
    assert(tool);
    return { name, description: tool.description, parameters: tool.parameters };
  }) }, projected.memory.slots, projected.active));
  assert.equal(view.current.layout.tools.unknown, true, "no persisted declaration: ToolInfo omits sampling metadata");
  assert(view.current.layout.tools.definitions.every(def => def.unknown), "per-tool partial estimates must not appear complete");
  assert.equal(view.current.layout.heuristic.unknown, true);
  assert.equal(view.current.layout.heuristic.tokens, expected, "partial metadata supplies a lower-bound estimate");
  assert.equal(view.current.layout.memory?.tokens, memoryTokens(projected.memory.slots));
  assert.equal(manager.getEntries().length, before);
  assert.equal(f.faux.state.callCount, 1);
  manager.appendMessage({ role: "user", content: [{ type: "text", text: "see" }, { type: "image", data: "AAAA", mimeType: "image/png" }], timestamp: 3 });
  f.runtime.session.agent.state.messages = manager.buildSessionContext().messages;
  const imaged = context().read(ctx());
  const image = imaged.current.layout.messages.flatMap(message => message.blocks).find(block => block.type === "image");
  assert(image);
  const nativeImage = { type: "image" as const, data: "AAAA", mimeType: "image/png" };
  assert.equal(image.tokens, 16 + (imageTokens ?? estimateTextAndImageContentTokens([nativeImage])));
  assert.equal(image.unknown, false);
  assert.equal(imaged.current.layout.heuristic.unknown, true);
  assert.equal(imaged.current.layout.heuristic.tokens, expected + 32 + textTokens("user") + 16 + textTokens("see") + image.tokens!);
});

test("context layout links each occurrence of repeated tool call IDs to its own call and result order", async t => {
  const { f, context, ctx } = await prepared(t);
  const manager = f.runtime.session.sessionManager;
  // Turn 1
  manager.appendMessage({ role: "user", content: "Inspect first file", timestamp: 1 });
  manager.appendMessage({
    ...answer({}, f.faux.getModel()), stopReason: "toolUse",
    content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "alpha.txt" } }],
  });
  manager.appendMessage({
    role: "toolResult", toolCallId: "t1", toolName: "read",
    content: [{ type: "text", text: "alpha body" }], isError: false, timestamp: 2,
  });
  manager.appendMessage({ ...answer({}, f.faux.getModel()), stopReason: "stop", content: [{ type: "text", text: "Finished alpha." }] });
  // Turn 2: reuses same toolCall id "t1"
  manager.appendMessage({ role: "user", content: "Inspect second file", timestamp: 3 });
  manager.appendMessage({
    ...answer({}, f.faux.getModel()), stopReason: "toolUse",
    content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "beta.txt" } }],
  });
  manager.appendMessage({
    role: "toolResult", toolCallId: "t1", toolName: "read",
    content: [{ type: "text", text: "beta body" }], isError: false, timestamp: 4,
  });
  manager.appendMessage({ ...answer({}, f.faux.getModel()), stopReason: "stop", content: [{ type: "text", text: "Finished beta." }] });

  f.runtime.session.agent.state.messages = manager.buildSessionContext().messages;
  const view = context().read(ctx());
  const associations = view.current.layout.associations.filter(item => item.toolCallId === "t1");
  assert.equal(associations.length, 2, "must produce distinct association for each completed occurrence");

  const [firstAssoc, secondAssoc] = associations;
  assert(firstAssoc && secondAssoc);
  assert.notEqual(firstAssoc.callOrder, secondAssoc.callOrder, "call orders must differ");
  assert.notEqual(firstAssoc.resultOrder, secondAssoc.resultOrder, "result orders must differ");

  const call1 = view.current.layout.messages[firstAssoc.callOrder]!;
  const res1 = view.current.layout.messages[firstAssoc.resultOrder]!;
  assert.equal((call1.blocks.find(b => b.type === "toolCall")?.arguments as any)?.path, "alpha.txt");
  assert.equal(res1.blocks.find(b => b.type === "text")?.text, "alpha body");

  const call2 = view.current.layout.messages[secondAssoc.callOrder]!;
  const res2 = view.current.layout.messages[secondAssoc.resultOrder]!;
  assert.equal((call2.blocks.find(b => b.type === "toolCall")?.arguments as any)?.path, "beta.txt");
  assert.equal(res2.blocks.find(b => b.type === "text")?.text, "beta body");
});

test("terminal Context tree retains known partial totals and every parallel tool association", async t => {
  const { f, context, ctx, memory, pi } = await prepared(t);
  const manager = f.runtime.session.sessionManager;
  manager.appendMessage({ role: "user", content: "Known history ".repeat(100), timestamp: 1 });
  manager.appendMessage({ ...answer({}, f.faux.getModel()), stopReason: "toolUse", content: [
    { type: "thinking", thinking: "", thinkingSignature: "opaque" },
    { type: "toolCall", id: "alpha", name: "read", arguments: { path: "alpha" } },
    { type: "toolCall", id: "beta", name: "read", arguments: { path: "beta" } },
  ] });
  for (const id of ["alpha", "beta"]) manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text: id }], isError: false, timestamp: 2 });
  const view = context().read(ctx());
  const knownSum = view.current.layout.messages.reduce((n, row) => n + (row.tokens ?? 0), 0);
  assert(view.current.layout.messages.some(row => row.unknown));
  const nodes = buildContextNodes(view);
  assert(nodes.get("scope:current")!.preview.includes(`${knownSum.toLocaleString("en-US")} + unknown`));
  const call = view.current.layout.messages.find(row => row.blocks.some(b => b.type === "toolCall"))!;
  const preview = nodes.get(`current:R:${call.sourceId}`)!.preview;
  assert.match(preview, /tool read alpha call@/);
  assert.match(preview, /tool read beta call@/);
  const model = f.faux.getModel(), fixed = { systemPrompt: "", tools: [] };
  const surface = createContextSurface({ pi: pi(), memory: memory(), fixed: () => fixed,
    config: () => engineConfig({}, model, { reserveTokens: 36000, keepRecentTokens: 1 }) });
  surface.beginMaintenance({ ctx: ctx(), model, fixed, memory: emptyMemory(),
    active: project(manager.buildContextEntries()).active, reason: "manual" });
  const before = buildContextNodes(surface.read(ctx()));
  assert.match(before.get(`maint:before:R:${call.sourceId}`)!.preview, /tool read alpha call@[^\n]*\ntool read beta call@/);
  const beta = view.current.layout.messages.find(row => row.role === "toolResult" && row.toolCallId === "beta")!;
  assert.match(before.get(`maint:before:R:${beta.sourceId}`)!.preview, /tool read beta call@/);
});

test("Last main keeps a genuine M carrier after hook appends and reconciles transcript deltas", async t => {
  let append = false;
  const { f, context, ctx, memory } = await prepared(t, { extras: [{ name: "last-main-deltas", factory(pi) {
    pi.on("context", event => append ? { messages: [...event.messages,
      { role: "system", content: "", sections: { temporary: "temporary system context ".repeat(70) },
        toolsAdded: [{ name: "retired_tool", description: "Temporary tool declaration", parameters: Type.Object({}) }], timestamp: 95 },
      { role: "system", content: "", sections: { temporary: null }, toolsRemoved: [{ name: "retired_tool" }], timestamp: 96 },
      { role: "user", content: "Foreign hook append", timestamp: 97 },
    ] } : undefined);
  } }] });
  const initial = memory().read(ctx());
  const saved = memory().patch(ctx(), { expectedRevision: initial.revision, add: [{ key: "constraint", text: "Retained constraint" }] });
  assert(saved.ok);
  append = true;
  await f.runtime.session.prompt("Observe complete normalized transcript");
  const last = context().read(ctx()).lastMain!;
  const sent = { messages: f.calls.at(-1)!.messages };
  assert.equal(last.outcome, "delegate");
  assert(last.layout.messages.some(message => message.preview === "Foreign hook append"));
  assert(!last.layout.messages.some(message => message.preview.includes("Retained constraint")));
  assert.deepEqual(last.layout.memory?.slots, saved.memory.slots);
  const index = sent.messages.findIndex(message => message.role === "user" && message.timestamp === 0);
  assert(index > 0 && sent.messages[0]?.role === "system");
  assert.equal(last.layout.memoryIndex, index);
  assert(!last.layout.tools.names.includes("retired_tool"));
  assert(!last.layout.system.text.includes("temporary system context"));
  assert((last.layout.systemToolDeltaTokens ?? 0) > 0);
  assert.equal(last.layout.heuristic.tokens, requestTokens(sent) + last.layout.extraInputTokens);
});

test("non-payload provider stream failure is not reported as a local reject", async t => {
  const { f, context, ctx } = await prepared(t);
  f.respond(() => fauxAssistantMessage("", { stopReason: "error", errorMessage: "Controlled failed stream" }));
  await f.runtime.session.prompt("Invoke the faux provider");
  assert.equal(f.calls.length, 1, "provider really received the Context");
  const last = context().read(ctx()).lastMain!;
  const report = lastMainLines(last).join("\n");
  assert.equal(last.outcome, "delegate");
  assert.doesNotMatch(report, /Local reject is not a send/);
});

for (const closeFirst of [true, false]) test(`shared-bus context binding resolves live owners (close first: ${closeFirst})`, async t => {
  const bus = createEventBus();
  const bind = async () => {
    let scope: ReturnType<typeof createContextSurface> | undefined;
    let api: ExtensionAPI | undefined;
    let owner: ExtensionContext | undefined;
    const captured = port();
    const f = await fixture({ extras: [...captured.extras, { name: "shared-bus-owner", factory(pi) {
      api = { ...pi, events: { ...bus } };
      const memory = captured.memory();
      scope = createContextSurface({ pi: api, memory,
        fixed: () => ({ systemPrompt: "", tools: [] }), config: (_ctx, model) => engineConfig({}, model, { reserveTokens: 36000, keepRecentTokens: 1 }) });
      pi.on("session_start", (_event, ctx) => { owner = ctx; });
    } }] });
    let closed = false;
    const close = async () => { if (!closed) { closed = true; await f.close(); } };
    t.after(close);
    return { scope: scope!, api: api!, owner: owner!, close };
  };
  const first = await bind(), second = await bind();
  assert.equal(contextSurface({ events: bus }), undefined);
  assert.equal(contextSurface(first.api), first.scope);
  assert.equal(contextSurface(second.api), second.scope);
  assert.equal(contextSurface({ events: bus }, first.owner), first.scope);
  assert.equal(contextSurface({ events: bus }, second.owner), second.scope);
  const [retired, survivor] = closeFirst ? [first, second] : [second, first];
  await retired.close();
  assert.equal(contextSurface({ events: bus }, retired.owner), undefined);
  assert.equal(contextSurface({ events: bus }), survivor.scope);
  assert.equal(contextSurface({ events: bus }, survivor.owner), survivor.scope);
  await survivor.close();
  assert.equal(contextSurface({ events: bus }), undefined);
});

test("manual M revision matches the memory surface; model change keeps last-main labels", async t => {
  const admissions: AdmissionObservation[] = [];
  const { f, memory, context, ctx } = await prepared(t, {}, admissions);
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.compact();
  f.respond(() => fauxAssistantMessage("Prefix established."));
  await f.runtime.session.prompt("Establish usage prefix");
  await f.runtime.session.prompt("Same prefix");
  const anchored = context().read(ctx()).lastMain;
  assert.equal(anchored?.estimator, "pi-usage-backed");
  assert.notEqual(anchored?.layout.heuristic.tokens, null);
  const view = memory().read(ctx());
  assert.equal(memory().replace(ctx(), view.revision, view.memory.slots[0]!.id, "Edited for context view.").ok, true);
  const after = context().read(ctx());
  assert.equal(after.current.revision, memory().read(ctx()).revision);
  assert.equal(after.current.layout.memory?.slots[0]?.text, "Edited for context view.");
  f.respond(() => fauxAssistantMessage("After attribution cut."));
  await f.runtime.session.prompt("First constructed request after save");
  const fresh = context().read(ctx()).lastMain;
  assert.equal(fresh?.estimator, "pi-usage-backed");
  const previousModel = fresh?.model.id;
  await f.runtime.session.setModel(f.faux.getModel("small")!);
  const switched = context().read(ctx());
  assert.equal(switched.current.model?.id, "small");
  assert.equal(switched.lastMain?.model.id, previousModel);
  assert.notEqual(switched.lastMain?.model.id, switched.current.model?.id);
});

test("planned and enforced limits stay distinct; plan overrun can still delegate", async t => {
  let pad = "";
  const { f, context, ctx } = await prepared(t, { extras: [{ name: "pad-plan", factory(pi) {
    pi.on("context", event => pad ? { messages: [...event.messages, { role: "user", content: pad, timestamp: 9 }] } : undefined);
  } }] });
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.compact();
  const budget = context().read(ctx());
  assert.notEqual(budget.current.budget.plannedInputLimit, null);
  assert.notEqual(budget.current.budget.mainAdmissionLimit, null);
  assert.notEqual(budget.current.budget.extractionInputLimit, null);
  assert(budget.current.budget.plannedInputLimit! < budget.current.budget.mainAdmissionLimit!);
  assert.equal(budget.current.budget.extractionOutputCapTokens, null);
  assert.equal(budget.current.budget.extractionOutputCapKnown, false);
  assert.equal(budget.current.budget.extractionOutputAuto, true);
  assert.equal(budget.current.budget.outputCapKnown, false);
  const current = budget.current.layout.heuristic.tokens ?? 0;
  const target = Math.min(budget.current.budget.plannedInputLimit! + 256, budget.current.budget.mainAdmissionLimit! - 256);
  pad = "n".repeat(Math.max(4, (target - current) * 4));
  f.respond(() => fauxAssistantMessage("Delegated past the planning target."));
  await f.runtime.session.prompt("Stay under the main guard");
  const last = context().read(ctx()).lastMain;
  assert.equal(last?.outcome, "delegate");
  assert.equal(last?.inputExceededPlan, true);
  assert.equal(last?.inputLimitEnforced, false);
  assert(last?.inputTokens !== undefined && last.inputLimit !== undefined && last.inputTokens <= last.inputLimit);
  assert.equal(f.faux.state.callCount > 0, true);
});

test("rejected requests are not sent; candidate is not saved; fail/cancel have no after layout", async t => {
  const { f, context, ctx } = await prepared(t, { config: { budget: { inputLimit: 50000 } }, extras: [{ name: "oversize", factory(pi) {
    pi.on("context", event => ({ messages: [...event.messages, { role: "user", content: "n".repeat(320000), timestamp: 3 }] }));
  } }] });
  await f.runtime.session.prompt("Stay within the current model");
  const rejected = context().read(ctx()).lastMain;
  assert.equal(rejected?.outcome, "reject");
  assert.equal(rejected?.inputLimitEnforced, true);
  assert.equal(f.faux.state.callCount, 0);
  const { f: g, context: context2, ctx: ctx2 } = await prepared(t);
  g.seed(); g.respond(memoryPatch);
  await g.runtime.session.compact();
  const saved = context2().read(ctx2());
  assert.equal(saved.lastMaintenance?.engine, "ok");
  assert.equal(saved.lastMaintenance?.native, "saved");
  assert(saved.lastMaintenance?.compactionEntryId);
  assert.equal(saved.lastMaintenance.compactionEntryId, saved.current.contextLayout.latestCompactionId);
  assert(saved.lastMaintenance.after);
  assert(saved.lastMaintenance.cut?.retiredEntryIds.length);
  assert.deepEqual(saved.current.layout.entries?.map(entry => entry.entryId), saved.lastMaintenance.cut?.keptEntryIds);
  const retired = saved.lastMaintenance.cut!.retiredEntryIds[0]!;
  assert(saved.lastMaintenance.before.entries.some(entry => entry.entryId === retired && entry.messages.some(message => message.blocks.length > 0)));
  assert.equal(saved.current.layout.entries?.some(entry => entry.entryId === retired), false);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  g.seed("freeze");
  g.respond(async context => { started.resolve(); await release.promise; return memoryPatch(context); });
  const compacting = g.runtime.session.compact();
  await started.promise;
  const pending = context2().read(ctx2());
  assert.equal(pending.lastMaintenance?.native, "pending");
  assert.equal(pending.lastMaintenance?.engine, undefined);
  assert.equal(pending.lastMaintenance?.after, undefined);
  // Faux has no serialized-payload callback: a blocked responder has no
  // authorized send observation yet. Never invent a cut from preflight.
  assert.equal(pending.lastMaintenance?.cut, undefined);
  g.runtime.session.abortCompaction();
  release.resolve();
  await Promise.allSettled([compacting]);
  const cancelled = context2().read(ctx2());
  assert.equal(cancelled.lastMaintenance?.engine, "cancel");
  assert.equal(cancelled.lastMaintenance?.native, "failed");
  assert.equal(cancelled.lastMaintenance?.after, undefined);
  g.seed("invalid");
  g.respond(() => fauxAssistantMessage("broken"));
  await g.runtime.session.compact();
  const failed = context2().read(ctx2());
  assert.equal(failed.lastMaintenance?.engine, "fail");
  assert.equal(failed.lastMaintenance?.native, "saved");
  assert(failed.lastMaintenance?.after);
  assert.equal(failed.lastMaintenance?.fallback?.code, "RESPONSE");
  assert.equal(failed.lastMaintenance?.compactionEntryId, undefined);
  assert(failed.lastMaintenance?.cut?.firstKeptEntryId);
});

test("later hooks appear only on last-main; independent calls and queued D stay out of current/maintenance", async t => {
  const { f, context, ctx } = await prepared(t, { extras: [
    { name: "hook-a", factory(pi) { pi.on("context", event => ({ messages: [...event.messages, { role: "user", content: HOOK_A, timestamp: 9 }] })); } },
    { name: "hook-b", factory(pi) {
      pi.on("context", async (event, ctx) => {
        await ctx.modelRegistry.complete(ctx.model!, { messages: [{ role: "user", content: "Independent controlled side request", timestamp: 1 }] }, { maxTokens: 64 });
        return { messages: [...event.messages, { role: "user", content: HOOK_B, timestamp: 10 }] };
      });
    } },
  ] });
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.compact();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.respond(async context => {
    if (JSON.stringify(context.messages).includes("visible delivered")) {
      started.resolve();
      await release.promise;
      return fauxAssistantMessage("In-flight turn.");
    }
    return memoryPatch(context);
  });
  const turn = f.runtime.session.prompt("visible delivered");
  await started.promise;
  await f.runtime.session.followUp(QUEUED);
  const during = context().read(ctx());
  assert.equal(JSON.stringify(during.current.layout).includes(QUEUED), false);
  assert.equal(during.current.layout.messages.some(message => JSON.stringify(message).includes("visible delivered")), true);
  release.resolve();
  await turn;
  const after = context().read(ctx());
  assert(after.lastMain);
  assert.equal(JSON.stringify(after.lastMain.layout).includes(HOOK_A), true);
  assert.equal(JSON.stringify(after.lastMain.layout).includes(HOOK_B), true);
  assert.equal(JSON.stringify(after.lastMain.layout).includes("Independent controlled side request"), false);
  assert.equal(JSON.stringify(after.current.layout).includes(HOOK_A), false);
  assert.equal(JSON.stringify(after.current.layout).includes(HOOK_B), false);
  f.seed("after-hooks");
  f.respond(memoryPatch);
  await f.runtime.session.compact();
  const maintained = context().read(ctx());
  assert.equal(JSON.stringify(maintained.lastMaintenance?.before).includes(HOOK_A), false);
  assert.equal(JSON.stringify(maintained.lastMaintenance?.before).includes(HOOK_B), false);
});

test("native serializer appends and cooperative rewrites are observed without diagnostic bodies", async t => {
  const catalog = openaiProvider().getModels().find(m => m.id === "gpt-4.1");
  assert(catalog);
  let sends = 0;
  const admissions: AdmissionObservation[] = [];
  const openai = openaiProvider();
  const transport: typeof fetch = async (resource, init) => {
    sends++;
    await new Request(resource, init).json();
    return responsesSSE(catalog.id, "Controlled native response.");
  };
  const bound = { apiKey: "offline-fixture-key", fetch: transport, maxRetries: 0 as const };
  const wrapped: Provider = {
    ...openai,
    streamSimple: (model, context, options) => openai.streamSimple(model as Model<"openai-responses">, context, { ...options, ...bound }),
    stream: (model, context, options) => openai.stream(model as Model<"openai-responses">, context, { ...options, ...bound } as Parameters<typeof openai.stream>[2]),
  };
  const captured = port(admissions);
  const f = await fixture({
    config: { budget: { inputLimit: 8000 } },
    extras: [
      ...captured.extras,
      { name: "append", factory: createAppendExtension(SYNTHETIC_LAST_USER_APPEND) },
      { name: "append-b", factory: createAppendExtension(SYNTHETIC_LAST_USER_APPEND_B) },
    ],
  });
  t.after(() => f.close());
  new ModelRegistry(f.modelRuntime).registerProvider(wrapped);
  await f.modelRuntime.setRuntimeApiKey("openai", "offline-fixture-key");
  await f.runtime.session.setModel(catalog);
  await f.runtime.session.prompt("Native last-user append request");
  assert.equal(sends, 1);
  const last = captured.context().read(captured.ctx()).lastMain;
  assert.equal(last?.outcome, "delegate");
  assert.equal(last?.payload?.mode, "replacement");
  assert(last?.payload?.chargedGrowthTokens && last.payload.chargedGrowthTokens >= textTokens(SYNTHETIC_LAST_USER_APPEND + SYNTHETIC_LAST_USER_APPEND_B));
  assert(!JSON.stringify(last).includes(SYNTHETIC_LAST_USER_APPEND));
  assert(!JSON.stringify(last).includes(SYNTHETIC_LAST_USER_APPEND_B));
  assert.equal(JSON.stringify(admissions).includes(SYNTHETIC_LAST_USER_APPEND), false);
  assert.equal(JSON.stringify(admissions).includes(SYNTHETIC_LAST_USER_APPEND_B), false);

  let replaceSends = 0;
  const replaceBound = { apiKey: "offline-fixture-key", fetch: (async (resource, init) => {
    replaceSends++;
    await new Request(resource, init).json();
    return responsesSSE(catalog.id, "Controlled response after cooperative replacement.");
  }) as typeof fetch, maxRetries: 0 as const };
  const replaceProvider: Provider = {
    ...openai,
    streamSimple: (model, context, options) => openai.streamSimple(model as Model<"openai-responses">, context, { ...options, ...replaceBound }),
    stream: (model, context, options) => openai.stream(model as Model<"openai-responses">, context, { ...options, ...replaceBound } as Parameters<typeof openai.stream>[2]),
  };
  const replaced = port();
  const g = await fixture({
    extras: [
      ...replaced.extras,
      { name: "replace", factory(pi) { pi.on("before_provider_request", event => {
        const payload = event.payload as { input?: Array<{ role?: string; content?: unknown }>; messages?: Array<{ role?: string; content?: unknown }> };
        for (const list of [payload.input, payload.messages]) {
          const lastUser = list && [...list].reverse().find(message => message.role === "user");
          if (lastUser) lastUser.content = "replaced-not-append";
        }
      }); } },
    ],
  });
  t.after(() => g.close());
  new ModelRegistry(g.modelRuntime).registerProvider(replaceProvider);
  await g.modelRuntime.setRuntimeApiKey("openai", "offline-fixture-key");
  await g.runtime.session.setModel(catalog);
  await g.runtime.session.prompt("Cooperative rewrite");
  const rewritten = replaced.context().read(replaced.ctx()).lastMain;
  assert.equal(rewritten?.outcome, "delegate", JSON.stringify(rewritten?.payload));
  assert.equal(replaceSends, 1);
  assert(rewritten?.payload?.categories.includes("input"));
  assert(!JSON.stringify(rewritten).includes("replaced-not-append"));
});

test("session/path/reload drop observations; read does not write or compact", async t => {
  const captured = port();
  const f = await fixture({ extras: captured.extras });
  t.after(() => f.close());
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.compact();
  f.respond(() => fauxAssistantMessage("Observed main."));
  await f.runtime.session.prompt("Keep this observation");
  await f.runtime.session.prompt("/nunc model session:low");
  assert.equal(captured.context().read(captured.ctx()).current.extractionSelector, "session:low");
  assert(captured.context().read(captured.ctx()).lastMain);
  assert(captured.context().read(captured.ctx()).lastMaintenance);
  const calls = f.faux.state.callCount;
  const entries = f.runtime.session.sessionManager.getEntries().length;
  captured.context().read(captured.ctx());
  assert.equal(f.faux.state.callCount, calls);
  assert.equal(f.runtime.session.sessionManager.getEntries().length, entries);
  await f.runtime.newSession();
  const empty = captured.context().read(captured.ctx());
  assert.equal(empty.current.extractionSource, "default");
  assert.equal(empty.current.extractionSelector, undefined);
  assert.equal(empty.lastMain, undefined);
  assert.equal(empty.lastMaintenance, undefined);
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.compact();
  await f.runtime.session.prompt("Branch observation");
  const snapshot = f.runtime.session.sessionManager.getBranch().find(entry => entry.type === "compaction")?.parentId;
  assert(snapshot);
  await f.runtime.session.navigateTree(snapshot, { summarize: false });
  const other = captured.context().read(captured.ctx());
  assert.equal(other.lastMain, undefined);
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.compact();
  await f.runtime.session.prompt("Reload observation");
  await f.runtime.session.prompt("/nunc model session:medium");
  await f.runtime.session.reload({ beforeSessionStart: () => { bindHostSettings(captured.pi().events, f.settings); } });
  const fresh = contextSurface(captured.pi());
  assert(fresh);
  const reloaded = fresh.read(captured.ctx());
  assert.equal(reloaded.current.extractionSource, "override");
  assert.equal(reloaded.current.extractionSelector, "session:medium");
  assert.equal(reloaded.current.extractionThinking, "medium");
  assert.equal(reloaded.lastMain, undefined);
  assert.equal(reloaded.lastMaintenance, undefined);
});

test("a throwing layout observer cannot change delegation or payload", async () => {
  const faux = fauxProvider({ api: "openai-completions", provider: "synthetic-review", models: [{ id: "synthetic", contextWindow: 60000, maxTokens: 8192 }] });
  faux.setResponses(Array.from({ length: 8 }, () => fauxAssistantMessage("synthetic answer")));
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
  const registry = new ModelRegistry(runtime);
  registry.registerProvider(faux.provider);
  const model = faux.getModel();
  const signal = new AbortController().signal;
  const ctx = {
    model,
    signal,
    sessionManager: { getSessionId: () => "synthetic-session", getLeafId: () => "leaf" },
    modelRegistry: registry,
  } as unknown as ExtensionContext;
  const admission = new Admission({
    registerProvider(...args: Parameters<ModelRegistry["registerProvider"]>) { registry.registerProvider(...args); },
    unregisterProvider(id: string) { registry.unregisterProvider(id); },
    events: { emit() { /* diagnostic */ } },
  } as unknown as ExtensionAPI, () => engineConfig({}, model, { reserveTokens: 36000, keepRecentTokens: 1 }), () => { throw new Error("observer fault"); });
  admission.ensure(ctx);
  const provider = registry.getProvider(model.provider);
  assert(provider);
  const ok = await provider.streamSimple(model, normalizeContext({ messages: [{ role: "user", content: "short synthetic input", timestamp: 1 }] }), { signal, sessionId: "synthetic-session" }).result();
  assert.equal(ok.stopReason, "stop", ok.errorMessage ?? "");
  assert.equal(faux.state.callCount, 1);
});

test("malformed content rejection replaces prior last-main instead of keeping a delegate", async t => {
  let breakIt = false;
  const { f, context, ctx } = await prepared(t, { extras: [{ name: "broken-content", factory(pi) {
    pi.on("context", event => breakIt ? { messages: [...event.messages, { role: "user", content: { broken: true }, timestamp: 4 } as never] } : undefined);
  } }] });
  f.respond(() => fauxAssistantMessage("ok"));
  await f.runtime.session.prompt("legal first request");
  const first = context().read(ctx()).lastMain;
  assert.equal(first?.outcome, "delegate");
  const calls = f.faux.state.callCount;
  breakIt = true;
  await f.runtime.session.prompt("illegal second request");
  const second = context().read(ctx()).lastMain;
  assert.equal(second?.outcome, "reject");
  assert.equal(second?.code, "INPUT");
  assert.notEqual(JSON.stringify(second), JSON.stringify(first));
  assert.equal(f.faux.state.callCount, calls);
});

test("tool definitions and frozen F survive later model change; snapshots stay detached", async t => {
  const { f, context, ctx } = await prepared(t, { tools: [{ name: "read", label: "Read", description: "Read complete file", parameters: Type.Object({ path: Type.String() }), execute: async () => ({ content: [{ type: "text", text: "ok" }], details: {} }) }] });
  f.seed(); f.respond(memoryPatch);
  const systemAtFreeze = ctx().getSystemPrompt();
  await f.runtime.session.compact();
  const saved = context().read(ctx());
  const tool = saved.current.layout.tools.definitions.find(item => item.name === "read");
  assert(tool);
  assert.equal(tool.description, "Read complete file");
  assert.notEqual(tool.tokens, null);
  assert.equal(tool.unknown, true, "without a persisted declaration, ToolInfo may omit sampling metadata");
  assert.equal(saved.lastMaintenance?.before.tools.unknown, true, "frozen historical F remains explicitly partial");
  assert.equal(saved.lastMaintenance?.before.system.text, systemAtFreeze);
  assert.equal(saved.lastMaintenance?.before.tools.definitions.find(item => item.name === "read")?.description, "Read complete file");
  if (saved.lastMaintenance?.candidate?.memory.slots[0]) saved.lastMaintenance.candidate.memory.slots[0].text = "consumer-draft";
  if (saved.lastMaintenance?.after?.memory.slots[0]) saved.lastMaintenance.after.memory.slots[0].text = "consumer-draft";
  const again = context().read(ctx());
  assert.notEqual(again.lastMaintenance?.after?.memory.slots[0]?.text, "consumer-draft");
  assert.notEqual(again.lastMaintenance?.candidate?.memory.slots[0]?.text, "consumer-draft");
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.seed("freeze-f");
  f.respond(async request => { started.resolve(); await release.promise; return memoryPatch(request); });
  const compacting = f.runtime.session.compact();
  await started.promise;
  const pending = context().read(ctx());
  assert.equal(pending.lastMaintenance?.native, "pending");
  assert.equal(pending.lastMaintenance?.before.system.text, systemAtFreeze);
  pending.lastMaintenance!.before.system.text = "mutated-freeze";
  await writeFile(f.configFile, JSON.stringify({ memory: { fraction: 0.2 } }));
  release.resolve();
  await Promise.allSettled([compacting]);
  assert.equal(pending.lastMaintenance?.native, "pending");
  const invalidated = context().read(ctx());
  assert.equal(invalidated.lastMaintenance?.engine, "ok");
  assert.equal(invalidated.lastMaintenance?.invalidated, true);
  assert.notEqual(invalidated.lastMaintenance?.native, "saved");
  assert.equal(invalidated.lastMaintenance?.after, undefined);
  assert.notEqual(invalidated.lastMaintenance?.before.system.text, "mutated-freeze");
});

test("append plus metadata charges unattributed serialized growth; initial metadata is separate", async t => {
  const catalog = openaiProvider().getModels().find(m => m.id === "gpt-4.1");
  assert(catalog);
  let sends = 0;
  const openai = openaiProvider();
  const transport: typeof fetch = async (resource, init) => {
    sends++;
    await new Request(resource, init).json();
    return responsesSSE(catalog.id, "Controlled native response.");
  };
  const bound = { apiKey: "offline-fixture-key", fetch: transport, maxRetries: 0 as const };
  const wrapped: Provider = {
    ...openai,
    streamSimple: (model, context, options) => openai.streamSimple(model as Model<"openai-responses">, context, { ...options, ...bound }),
    stream: (model, context, options) => openai.stream(model as Model<"openai-responses">, context, { ...options, ...bound } as Parameters<typeof openai.stream>[2]),
  };
  const note = "y".repeat(4000);
  const captured = port();
  const f = await fixture({
    config: { budget: { inputLimit: 8000 } },
    extras: [
      ...captured.extras,
      { name: "append-meta", factory(pi) { pi.on("before_provider_request", event => {
        const first = applyLastUserTextAppend(event.payload, SYNTHETIC_LAST_USER_APPEND);
        if (!first.changed) return;
        return { ...(first.payload as Record<string, unknown>), metadata: { note } };
      }); } },
    ],
  });
  t.after(() => f.close());
  new ModelRegistry(f.modelRuntime).registerProvider(wrapped);
  await f.modelRuntime.setRuntimeApiKey("openai", "offline-fixture-key");
  await f.runtime.session.setModel(catalog);
  await f.runtime.session.prompt("Native append with metadata");
  assert.equal(sends, 1);
  const last = captured.context().read(captured.ctx()).lastMain;
  assert.equal(last?.outcome, "delegate");
  assert.equal(last?.payload?.mode, "replacement");
  assert(last?.payload?.chargedGrowthTokens !== undefined && last.payload.chargedGrowthTokens > textTokens(SYNTHETIC_LAST_USER_APPEND));
  assert.equal(last.payload.unallocatedOverheadTokens, last.payload.chargedGrowthTokens);
  assert(last.inputTokens !== undefined && last.layout.heuristic.tokens !== null);
  const accounted = (last.layout.heuristic.tokens ?? 0) + (last.initialMetadataTokens ?? 0) + (last.payload?.chargedGrowthTokens ?? 0);
  assert.equal(last.inputTokens, accounted);

  assert.equal(last.initialMetadataTokens, textTokens(JSON.stringify({})));
});

test("current UI separates reply planning from visible/admission counts and invalidates output applicability on native edits", async t => {
  const { extras, context, ctx } = port();
  const f = await fixture({ extras }); t.after(() => f.close());
  const model = { ...f.faux.getModel(), api: "openai-responses" as const };
  const message = { ...answer(undefined, model), content: [{ type: "thinking" as const, thinking: "", thinkingSignature: JSON.stringify({ type: "reasoning", id: "rs_view", summary: [], encrypted_content: "unreadable-fixture" }) }],
    usage: { ...answer().usage, output: 8000, reasoning: 7900 } };
  const manager = f.runtime.session.sessionManager;
  const id = manager.appendMessage(message);
  const view = context().read({ ...ctx(), model });
  const row = view.current.layout.messages.find(row => row.role === "assistant")!;
  assert.equal(row.tokens, messageTokens(message), "visible contribution remains separate");
  assert(row.blocks[0]?.unknown, "opaque occupancy cannot be reported as known 16 tokens");
  assert.equal(row.planning?.basis, "response-output-proxy");
  assert.equal(row.planning?.additionalTokens, 8000);
  assert(row.planning?.partial && row.planning.uncertainties.includes("replay-mode-unknown"));
  assert(view.current.layout.planning!.tokens > view.current.layout.heuristic.tokens!);
  assert.equal(historyPlanningEstimate(project(manager.buildContextEntries()).active, model).tokens, row.planning?.tokens);
  manager.appendContextEdit(id, { content: [{ type: "text", text: "Replacement no longer matches generated output" }] });
  const projected = project(manager.buildContextEntries());
  const replacement = projected.active.find(entry => entry.entryId === id)!;
  assert.equal(replacement.outputUsageUnavailable, true);
  assert.deepEqual(replacement.messages[0]!.content, [{ type: "text", text: "Replacement no longer matches generated output" }]);
  assert(!JSON.stringify(replacement.messages).includes("thinkingSignature"));
  const edited = context().read({ ...ctx(), model });
  const fallback = edited.current.layout.messages.find(row => row.role === "assistant")!.planning!;
  assert.equal(fallback.additionalTokens, 0);
  assert.equal(fallback.basis, "visible-heuristic");
  assert(!fallback.uncertainties.includes("replay-mapping-unknown"));
  manager.appendContextEdit(id, { content: message.content });
  const stillSigned = context().read({ ...ctx(), model }).current.layout.messages.find(row => row.role === "assistant")!.planning!;
  assert.equal(project(manager.buildContextEntries()).active.find(entry => entry.entryId === id)?.outputUsageUnavailable, true);
  assert.equal(stillSigned.additionalTokens, 0);
  assert.equal(stillSigned.basis, "visible-heuristic");
  assert(stillSigned.partial && stillSigned.uncertainties.includes("replay-mapping-unknown"));
});

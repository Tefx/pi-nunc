import { test } from "node:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import assert from "node:assert/strict";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRegistry, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { bindHostSettings } from "pi-nunc/pi";
import { CombinedAutocompleteProvider } from "@earendil-works/pi-tui";
import { fixture, memoryPatch, preparedSurface } from "./fixtures.js";
import { project } from "../../src/pi/projection.js";
import { answer, sourceRecords } from "../engine/fixtures.js";

const commandOf = (f: Awaited<ReturnType<typeof fixture>>) => f.runtime.services.resourceLoader.getExtensions().extensions
  .flatMap(e => [...e.commands.values()]).find(c => c.name === "nunc")!;

test("compact-for completes registered model identities dynamically without requests or transcript writes", async t => {
  const { f, ctx } = await preparedSurface(t);
  const command = commandOf(f), before = f.runtime.session.sessionManager.getEntries();
  const completions = await command.getArgumentCompletions!("compact-for sma");
  assert(completions?.some(c => c.value === "compact-for nunc-pi-fixture/small"));
  const native = new CombinedAutocompleteProvider([command], f.cwd);
  const line = "/nunc compact-for sma";
  const suggestions = await native.getSuggestions([line], 0, line.length, { signal: new AbortController().signal });
  assert(suggestions);
  const chosen = suggestions.items.find(i => i.value === "compact-for nunc-pi-fixture/small")!;
  assert(chosen);
  assert.equal(native.applyCompletion([line], 0, line.length, chosen, suggestions.prefix).lines[0]!.trimEnd(),
    "/nunc compact-for nunc-pi-fixture/small");
  assert.equal(await command.getArgumentCompletions!("compact-for no-such-model"), null);
  const late = fauxProvider({ provider: "late-provider", models: [{ id: "small", contextWindow: 50000, maxTokens: 8192 }, { id: "nunc-pi-fixture/small", contextWindow: 50000, maxTokens: 8192 }] });
  ctx().modelRegistry.registerProvider(late.provider);
  const fresh = await command.getArgumentCompletions!("compact-for late-provider/");
  assert.deepEqual(fresh?.map(c => c.value), ["compact-for late-provider/nunc-pi-fixture/small", "compact-for late-provider/small"]);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.runtime.session.sessionManager.getEntries(), before);
  // Ambiguous IDs must not silently choose a provider or start compaction.
  await f.runtime.session.prompt("/nunc compact-for small");
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.runtime.session.sessionManager.getEntries(), before);
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.prompt("/nunc compact-for nunc-pi-fixture/small");
  assert.equal(f.calls.length, 1, "fully-qualified identity wins over another provider model ID containing a slash");
  assert.equal(f.events[0]!.result.observations.target!.provider, "nunc-pi-fixture");
});

test("model Tab completion keeps presets ordered and switches to the filtered physical catalog when cleared", async t => {
  const { f, ctx, context } = await preparedSurface(t, { config: { model: "nunc-pi-fixture/large", models: ["acme/worker:low", "acme/worker:tag", "session:off"] } });
  const registry = ctx().modelRegistry;
  const provider = fauxProvider({ provider: "acme", api: "openai-completions", models: [
    { id: "worker", name: "Reasoning Worker", contextWindow: 48000, reasoning: true },
    { id: "worker:tag", name: "Tagged Worker", contextWindow: 49000 },
    ...Array.from({ length: 55 }, (_, i) => ({ id: `model-${String(54 - i).padStart(2, "0")}`, name: `Number ${54 - i}`, contextWindow: 32000 })),
  ] });
  registry.registerProvider(provider.provider);
  registry.registerVirtualModel({ provider: "virtual-test", id: "router", name: "Virtual Router", contextWindow: 48000, maxTokens: 4096,
    route: () => ({ model: f.faux.getModel(), thinkingLevel: "off" }) });
  const command = commandOf(f);
  const complete = (prefix = "model ") => command.getArgumentCompletions!(prefix);
  const values = async (prefix?: string) => (await complete(prefix))?.map(c => c.value);
  const before = f.runtime.session.sessionManager.getEntries();
  await f.runtime.session.prompt("/nunc model acme/worker:low");
  assert.deepEqual(await values(), ["model acme/worker:low", "model acme/worker:tag", "model session:off", "model nunc-pi-fixture/large", "model session", "model default"]);
  assert.equal(await values("model mod"), undefined);
  assert.match((await complete("model REASONING WORK"))![0]!.description!, /Reasoning Worker.*48,000 context.*:low.*current/);
  const tagged = (await complete("model TAGGED"))![0]!;
  assert.equal(tagged.label, "acme/worker:tag");
  assert.match(tagged.description!, /Tagged Worker.*49,000 context/);
  assert.doesNotMatch(tagged.description!, /:tag|current/);
  const native = new CombinedAutocompleteProvider([command], f.cwd);
  const input = "/nunc model ACME/WORKER:L";
  const suggestions = await native.getSuggestions([input], 0, input.length, { signal: new AbortController().signal });
  assert(suggestions?.items[0]);
  assert.equal(native.applyCompletion([input], 0, input.length, suggestions.items[0], suggestions.prefix).lines[0]!.trimEnd(), "/nunc model acme/worker:low");

  await writeFile(f.configFile, JSON.stringify({ ...f.config, models: [] }));
  await f.modelRuntime.setRuntimeApiKey("acme", "offline-test-key");
  const fallback = (await values())!;
  assert.deepEqual(fallback.slice(0, 4), ["model nunc-pi-fixture/large", "model session", "model default", "model acme/model-00"]);
  assert.equal(fallback.length, 53);
  assert.equal(fallback.at(-1), "model acme/model-49");
  assert.deepEqual(await values("model mod"), fallback.slice(3));
  assert.deepEqual(await values("model NUMBER 54"), ["model acme/model-54"], "filtering precedes the catalog cap");
  assert.equal(await values("model virtual-test"), undefined);
  await writeFile(f.configFile, "{");
  assert.deepEqual(await values("model NUMBER 54"), ["model acme/model-54"], "invalid config does not disable physical completions");
  await writeFile(f.configFile, JSON.stringify(f.config));
  await f.runtime.session.prompt("/nunc model default");
  assert.equal(context().read(ctx()).current.extractionSource, "config");
  assert.match((await complete("model nunc-pi-fixture/large"))![0]!.description!, /current/);
  assert.deepEqual(f.runtime.session.sessionManager.getEntries(), before);
  assert.equal(f.calls.length, 0);
});

test("compact-for saves once using the current model, preserves full sources, and leaves auto-compaction off", async t => {
  const notes: string[] = [];
  const f = await fixture({ bus: bus => bus.on("nunc:diagnostic", value => notes.push((value as { message: string }).message)) });
  t.after(() => f.close());
  await f.runtime.session.setModel({ ...f.faux.getModel(), contextWindow: 200000 });
  f.seed();
  const manager = f.runtime.session.sessionManager;
  const before = project(manager.buildContextEntries()).active;
  const selected = structuredClone(f.runtime.session.model);
  let executionModel: string | undefined;
  f.respond((context, _options, _state, model) => {
    executionModel = model.id;
    const records = sourceRecords(context);
    assert.deepEqual(records.map(r => r.entryId), before.map(r => r.entryId));
    for (let i = 0; i < before.length; i++) {
      if (before[i]!.messages[0]!.role === "user") assert.equal(records[i]!.messages[0]!.content, before[i]!.messages[0]!.content);
    }
    return memoryPatch(context);
  });
  await f.runtime.session.prompt("/nunc compact-for nunc-pi-fixture/small");
  assert.equal(f.calls.length, 1);
  assert.equal(executionModel, "large");
  assert.equal(f.events.length, 1);
  const result = f.events[0]!.result;
  assert(result.ok, result.ok ? "" : result.message);
  assert(result.observations.target!.fits);
  assert.deepEqual(result.observations.omissions, []);
  assert.equal(manager.getEntries().filter(e => e.type === "compaction").length, 1);
  assert.deepEqual(f.runtime.session.model, selected);
  assert.equal(f.settings.getCompactionSettings().enabled, false);
  assert(notes.some(n => n.includes("Saved compaction for nunc-pi-fixture/small")));
  await f.runtime.session.prompt("/nunc details");
  assert(notes.at(-1)!.includes("Target: nunc-pi-fixture/small"));
  assert(notes.at(-1)!.includes("native saved"));
});

test("compact-for plans with Role C but uses independently wrapped Role B and full retiring tool bodies", async t => {
  const notes: string[] = [];
  const { f, ctx, context, pi } = await preparedSurface(t, { configFlag: false,
    bus: bus => bus.on("nunc:diagnostic", value => notes.push((value as { message: string }).message)) });
  const extraction = fauxProvider({ provider: "acme", api: "openai-completions",
    models: [{ id: "extract", contextWindow: 32000, maxTokens: 4096, reasoning: true }] });
  const registry = new ModelRegistry(f.modelRuntime);
  registry.registerProvider(extraction.provider);
  const settings = { compaction: f.settings.getCompactionSettings(),
    nunc: { model: "acme/extract:low", extraction: { outputTokens: 4096 } } };
  bindHostSettings(pi().events, SettingsManager.inMemory(settings));
  f.runtime.session.setThinkingLevel("medium");
  const main = f.runtime.session.model!;
  const manager = f.runtime.session.sessionManager;
  manager.appendMessage({ role: "user", content: "Read the source before continuing.", timestamp: 0 });
  manager.appendMessage({ ...answer({}, main), stopReason: "toolUse",
    content: [{ type: "toolCall", id: "old-read", name: "read", arguments: {} }] });
  const body = "Full retiring evidence. ".repeat(400);
  const bodyId = manager.appendMessage({ role: "toolResult", toolCallId: "old-read", toolName: "read", isError: false,
    content: [{ type: "text", text: body }], timestamp: 1 });
  f.seed();
  f.respond(() => fauxAssistantMessage("Continue on the unchanged main model."));
  await f.runtime.session.prompt("Use the source and keep working.");
  assert.notEqual(registry.getRegisteredNativeProvider("acme"), extraction.provider, "bound host settings wrap Role B on a main turn");
  assert.equal(f.calls.length, 1);
  let retiringText: unknown, effort: unknown;
  extraction.setResponses([(request, options, _state, model) => {
    assert.equal(model.id, "extract");
    effort = options && "reasoningEffort" in options ? options.reasoningEffort : undefined;
    const source = sourceRecords(request).find(row => row.entryId === bodyId);
    assert.equal(source?.region, "B");
    retiringText = source?.messages[0]?.content;
    return memoryPatch(request);
  }]);
  await f.runtime.session.prompt("/nunc compact-for nunc-pi-fixture/small");
  const result = f.events.at(-1)?.result;
  assert(result?.ok, result && !result.ok ? result.message : "No successful maintenance result");
  assert.deepEqual(retiringText, [{ type: "text", text: body }]);
  assert.equal(effort, "low");
  assert.equal(f.calls.length, 1, "neither extraction nor target planning calls Role A");
  assert.equal(extraction.state.callCount, 1);
  assert.equal(result.observations.target?.modelId, "small");
  assert.deepEqual(result.observations.omissions, []);
  const view = context().read(ctx());
  assert.equal(view.lastMaintenance?.extractionModel?.id, "extract");
  assert.equal(view.lastMaintenance?.extractionThinking, "low");
  assert.equal(view.lastMaintenance?.extractionThinkingInherited, false);
  assert.equal(view.lastMaintenance?.target?.modelId, "small");
  assert.equal(view.lastMaintenance?.native, "saved");
  assert.deepEqual(f.runtime.session.model, main);
  await f.runtime.session.prompt("/nunc details");
  const report = notes.at(-1)!;
  assert.match(report, /Main session model: nunc-pi-fixture\/large/);
  assert.match(report, /Maintenance execution model: acme\/extract/);
  assert.match(report, /Maintenance thinking: low.*configured low/);
  assert.match(report, /Target: nunc-pi-fixture\/small/);
  assert.match(report, /native saved/);
});

test("native compaction validates explicit thinking inside maintain and clamps inherited thinking at the same cap", async t => {
  const { f } = await preparedSurface(t);
  const modelId = "gemini-2.5-flash";
  const extraction = fauxProvider({ provider: "acme", api: "google-generative-ai",
    models: [{ id: modelId, contextWindow: 39000, maxTokens: 32768, reasoning: true }] });
  new ModelRegistry(f.modelRuntime).registerProvider(extraction.provider);
  f.runtime.session.setThinkingLevel("high");
  f.seed();
  const manager = f.runtime.session.sessionManager;
  const before = manager.getEntries();
  const route = { model: `acme/${modelId}` };
  await writeFile(f.configFile, JSON.stringify({ ...f.config, model: `${route.model}:high` }));
  await assert.rejects(f.runtime.session.compact(), /cancel/i);
  const explicit = f.events.at(-1)?.result;
  assert(explicit && !explicit.ok);
  assert.equal(explicit.code, "CONFIG");
  assert.match(explicit.message, /Google thinkingBudget.*below maxOutputTokens/);
  assert.equal(explicit.observations.requests, 0, "maintain must reject before calling its completion seam");
  assert.equal(extraction.state.callCount, 0);
  assert.deepEqual(manager.getEntries(), before);
  const cap = explicit.observations.accounting?.outputReserveTokens;
  assert(cap && cap >= 8192 && cap < 24576);
  assert.equal(explicit.observations.accounting?.outputLimitedBy, "window");

  await writeFile(f.configFile, JSON.stringify({ ...f.config, ...route }));
  extraction.setResponses([(request, options) => {
    assert.partialDeepStrictEqual(options, { maxTokens: cap, thinking: { enabled: true, budgetTokens: cap - 1024 } });
    return memoryPatch(request);
  }]);
  await f.runtime.session.compact();
  assert.equal(f.events.at(-1)?.result.ok, true);
  assert.equal(extraction.state.callCount, 1);
  assert.equal(manager.getEntries().filter(entry => entry.type === "compaction").length, 1);
});

test("a mismatched native marker does not claim or report a compact-for target", async t => {
  const notes: string[] = [];
  const { f, ctx, context } = await preparedSurface(t, { extras: [{ name: "compact-marker-driver", factory(pi) {
    pi.registerCommand("wrong-marker", { description: "Deliver a mismatched native compaction marker", async handler(args, ctx) {
      await commandOf(f).handler(args, { ...ctx, compact(options) {
        void f.runtime.session.compact("different native marker").then(options?.onComplete, options?.onError);
      } });
    } });
    pi.events.on("nunc:diagnostic", value => notes.push((value as { message: string }).message));
  } }] });
  f.seed();
  const manager = f.runtime.session.sessionManager, before = manager.getEntries();
  await f.runtime.session.prompt("/wrong-marker compact-for nunc-pi-fixture/small");
  assert.match(notes.at(-1)!, /^CANCELLED: .*before Nunc could claim/);
  assert.equal(context().read(ctx()).lastMaintenance, undefined);
  assert.deepEqual(manager.getEntries(), before);
  assert.equal(f.calls.length, 0);

  f.respond(memoryPatch);
  await f.runtime.session.prompt("/nunc compact-for nunc-pi-fixture/small");
  assert.equal(f.calls.length, 1, "the rejected invocation released its intent");
  assert.equal(context().read(ctx()).lastMaintenance?.target?.fits, true);
});

test("a later native handler cannot confirm Nunc's superseded compact-for candidate", async t => {
  const reports: string[] = [];
  const { f, context, ctx } = await preparedSurface(t, { extras: [{ name: "superseding-compact", factory(pi) {
    pi.on("session_before_compact", event => ({ compaction: {
      summary: "External handler retained its own summary.",
      firstKeptEntryId: event.preparation.firstKeptEntryId,
      tokensBefore: event.preparation.tokensBefore,
      details: {},
    } }));
    pi.events.on("nunc:diagnostic", value => reports.push((value as { message: string }).message));
  } }] });
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.prompt("/nunc compact-for nunc-pi-fixture/small");
  const view = context().read(ctx());
  assert.equal(view.lastMaintenance?.engine, "ok");
  assert.equal(view.lastMaintenance?.native, "failed");
  assert.equal(view.lastMaintenance?.after, undefined);
  assert(!reports.some(line => line.includes("Saved compaction for")));
  assert.equal(f.runtime.session.sessionManager.getEntries().filter(e => e.type === "compaction").length, 1);
});

test("unknown targets and non-summarizable sessions never send or save", async t => {
  const f = await fixture(); t.after(() => f.close());
  const before = f.runtime.session.sessionManager.getEntries();
  await f.runtime.session.prompt("/nunc compact-for unknown/model");
  await f.runtime.session.prompt("/nunc compact-for nunc-pi-fixture/small");
  assert.equal(f.calls.length, 0);
  assert.deepEqual(f.runtime.session.sessionManager.getEntries(), before);
  // The failed native preparation must release the one-shot target intent.
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.prompt("/nunc compact-for nunc-pi-fixture/small");
  assert.equal(f.calls.length, 1);
  assert.equal(f.runtime.session.sessionManager.getEntries().filter(e => e.type === "compaction").length, 1);
});

test("compact-for preserves the prior save on native rejection and syncs cleanup only on hook entry", async t => {
  const notes: string[] = [];
  const { f, ctx, context } = await preparedSurface(t, { diskSettings: true,
    globalSettings: { nunc: { toolResultCleanup: true } },
    bus: bus => bus.on("nunc:diagnostic", value => notes.push((value as { message: string }).message)) });
  const { session } = f.runtime;
  const manager = session.sessionManager;
  const surface = context();
  const command = "/nunc compact-for nunc-pi-fixture/small";
  f.seed();
  f.respond(memoryPatch);
  await session.prompt(command);
  const saved = surface.read(ctx()).lastMaintenance;
  assert.equal(saved?.native, "saved");
  const file = session.sessionFile!;
  const bytes = await readFile(file);
  const setCleanup = (enabled: boolean) => writeFile(join(f.agentDir, "settings.json"), JSON.stringify({
    compaction: f.settings.getCompactionSettings(), nunc: { toolResultCleanup: enabled },
  }));
  await setCleanup(false);
  await session.prompt(command);
  assert.equal(notes.at(-1), "Already compacted");
  assert.deepEqual(surface.read(ctx()).lastMaintenance, saved);
  assert.deepEqual(await readFile(file), bytes);
  assert.equal(f.calls.length, 1);
  assert.equal(f.events.length, 1);

  for (const mode of ["targeted", "ordinary"] as const) {
    const targeted = mode === "targeted";
    if (!targeted) await setCleanup(true);
    f.seed(mode);
    const model = f.faux.getModel();
    manager.appendMessage({ ...answer({}, model), stopReason: "toolUse",
      content: [{ type: "toolCall", id: mode, name: "read", arguments: {} }] });
    const tool = manager.appendMessage({ role: "toolResult", toolCallId: mode, toolName: "read", isError: false,
      content: [{ type: "text", text: "Source evidence for the current turn." }], timestamp: 2 });
    const leaf = manager.appendMessage(answer({}, model));
    session.agent.state.messages = manager.buildSessionContext().messages;
    f.respond(request => {
      assert(sourceRecords(request).some(record => record.entryId === tool));
      return fauxAssistantMessage(JSON.stringify({ add: [], remove: [], priority: ["s1"], required: [],
        toolResultEdits: [{ entryId: tool, messageIndex: 0, action: "omit" }] }));
    });
    if (targeted) await session.prompt(command);
    else await session.compact();
    const count = targeted ? 2 : 3;
    assert.equal(f.calls.length, count);
    assert.equal(f.events.length, count);
    const result = f.events.at(-1)?.result;
    assert(result?.ok, JSON.stringify(notes));
    assert.equal(result.observations.target?.modelId, targeted ? "small" : undefined);
    assert.deepEqual(result.candidate.toolResultCleanup?.applied, []);
    assert.equal(result.candidate.toolResultCleanup?.skipped[0]?.reason, targeted ? "not_in_candidate_scope" : "m_unchanged");
    const checkpoint = SessionManager.open(file, f.sessionDir).getBranch().at(-1);
    assert(checkpoint?.type === "compaction" && checkpoint.fromHook);
    assert.equal(checkpoint.parentId, leaf);
    const last = surface.read(ctx()).lastMaintenance;
    assert.equal(last?.native, "saved");
    assert.equal(last.compactionEntryId, checkpoint.id);
    assert.notEqual(last.compactionEntryId, saved.compactionEntryId);
    if (targeted) assert.match(notes.at(-1)!, /^Saved compaction for nunc-pi-fixture\/small:/);
  }
});

test("model changes while extraction is pending invalidate the targeted candidate without a checkpoint", async t => {
  const f = await fixture(); t.after(() => f.close()); f.seed();
  f.respond(async context => {
    await f.runtime.session.setModel(f.faux.getModel("small")!);
    return memoryPatch(context);
  });
  await f.runtime.session.prompt("/nunc compact-for nunc-pi-fixture/small");
  assert.equal(f.calls.length, 1);
  assert.equal(f.runtime.session.sessionManager.getEntries().filter(e => e.type === "compaction").length, 0);
  assert.deepEqual(project(f.runtime.session.sessionManager.buildContextEntries()).memory.slots, []);
});

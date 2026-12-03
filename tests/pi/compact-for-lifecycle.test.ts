import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { fixture, memoryPatch, preparedSurface } from "./fixtures.js";
import { setSessionModelOverride } from "../../src/pi/config.js";
import { project } from "../../src/pi/projection.js";

test("user cancellation discards targeted extraction and releases the intent for ordinary compaction", async t => {
  const reports: string[] = [];
  const { f } = await preparedSurface(t, { bus: bus => bus.on("nunc:diagnostic", value => reports.push((value as { message: string }).message)) });
  f.seed();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  const before = project(f.runtime.session.sessionManager.buildContextEntries());
  f.respond(async context => { entered.resolve(); await release.promise; return memoryPatch(context); });
  const work = f.runtime.session.prompt("/nunc compact-for nunc-pi-fixture/small");
  await Promise.race([entered.promise, work]);
  assert.equal(f.calls.length, 1);
  await f.runtime.session.prompt("/nunc model session:medium");
  assert.equal(reports.at(-1), "Wait for active maintenance or cleanup to finish before switching Nunc model");
  f.runtime.session.abortCompaction(); release.resolve(); await work;
  assert.equal(f.calls.length, 1);
  assert.equal(f.runtime.session.sessionManager.getEntries().filter(e => e.type === "compaction").length, 0);
  assert.deepEqual(project(f.runtime.session.sessionManager.buildContextEntries()).memory, before.memory);
  assert.deepEqual(project(f.runtime.session.sessionManager.buildContextEntries()).active, before.active);
  f.respond(memoryPatch);
  await f.runtime.session.compact();
  assert.equal(f.calls.length, 2);
  assert.equal(f.events.at(-1)!.result.observations.target, undefined);
  assert.equal(f.runtime.session.sessionManager.getEntries().filter(e => e.type === "compaction").length, 1);
});

test("a changed session branch cannot receive a stale targeted checkpoint", async t => {
  const f = await fixture(); t.after(() => f.close());
  const { first } = f.seed();
  const manager = f.runtime.session.sessionManager;
  const before = manager.getEntries();
  f.respond(context => { manager.branch(first); return memoryPatch(context); });
  await f.runtime.session.prompt("/nunc compact-for nunc-pi-fixture/small");
  assert.equal(f.calls.length, 1);
  assert.equal(manager.getLeafId(), first);
  assert.equal(manager.getEntries().filter(e => e.type === "compaction").length, 0);
  assert.deepEqual(manager.getEntries(), before);
});

for (const change of ["catalog model", "configured thinking", "session override", "provider error"] as const) test(`compact-for does not save or fall back after Role B ${change}`, async t => {
  const reports: string[] = [];
  const f = await fixture({ config: { model: "acme/extract:low" },
    bus: bus => bus.on("nunc:diagnostic", value => reports.push((value as { message: string }).message)) });
  t.after(() => f.close());
  const b = fauxProvider({ provider: "acme", api: "openai-completions",
    models: [{ id: "extract", contextWindow: 48000, maxTokens: 4096, reasoning: true }] });
  const registry = new ModelRegistry(f.modelRuntime);
  registry.registerProvider(b.provider);
  f.seed();
  const manager = f.runtime.session.sessionManager;
  const before = project(manager.buildContextEntries());
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  b.setResponses([async context => {
    entered.resolve(); await release.promise;
    return change === "provider error" ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "Extraction credentials refused" }) : memoryPatch(context);
  }]);
  const pending = f.runtime.session.prompt("/nunc compact-for nunc-pi-fixture/small");
  await Promise.race([entered.promise, pending]);
  assert.equal(b.state.callCount, 1);
  if (change === "catalog model") registry.registerProvider({ ...b.provider,
    getModels: () => b.provider.getModels().map(model => ({ ...model, contextWindow: model.contextWindow + 1000 })) });
  if (change === "configured thinking") await writeFile(f.configFile, JSON.stringify({ ...f.config, model: "acme/extract:medium" }));
  if (change === "session override") {
    // Same physical model and thinking; ownership/selector alone changed at the shared seam.
    const { sessionManager } = f.runtime.services.resourceLoader.getExtensions().runtime.createContext();
    setSessionModelOverride(sessionManager, sessionManager.getSessionId(), "acme/extract:low");
  }
  release.resolve(); await pending;
  assert.equal(f.calls.length, 0);
  assert.equal(b.state.callCount, 1);
  assert.deepEqual(project(manager.buildContextEntries()), before);
  assert.equal(manager.getBranch().filter(entry => entry.type === "compaction").length, 0);
  assert(!reports.some(report => report.startsWith("Saved compaction")));
  assert(reports.some(report => change === "provider error" ? report.includes("Extraction credentials refused") : report.includes("candidate discarded")));
});

test("target per-model settings are used and changing them during extraction rejects the candidate", async t => {
  const f = await fixture(); t.after(() => f.close()); f.seed();
  f.settings.applyOverrides({ compaction: { enabled: false, reserveTokens: 36000, keepRecentTokens: 1,
    modelOverrides: { "nunc-pi-fixture/small": { reserveTokens: 16000, keepRecentTokens: 1 } } } });
  f.respond(context => {
    f.settings.applyOverrides({ compaction: { enabled: false, reserveTokens: 36000, keepRecentTokens: 1,
      modelOverrides: { "nunc-pi-fixture/small": { reserveTokens: 18000, keepRecentTokens: 1 } } } });
    return memoryPatch(context);
  });
  await f.runtime.session.prompt("/nunc compact-for nunc-pi-fixture/small");
  assert.equal(f.calls.length, 1);
  assert.equal(f.events[0]!.result.observations.target!.plannedInputLimit, 29000);
  assert.equal(f.runtime.session.sessionManager.getEntries().filter(e => e.type === "compaction").length, 0);
  assert.equal(f.runtime.session.model?.id, "large");
});

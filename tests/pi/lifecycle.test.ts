import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile, rename, mkdir, rm, access, mkdtemp, open } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { dirname, resolve, join } from "node:path";
import { emptyMemory, renderMemory } from "../../src/engine/memory.js";
import { EngineError } from "../../src/engine/validation.js";
import type { HostSettingsBinding } from "../../src/pi/index.js";
import { memoryTokens, messageTokens } from "../../src/engine/accounting.js";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai";
import { initTheme, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { sourceRecords, answer } from "../engine/fixtures.js";
import { assertOnlyCalibrationAppend, fixture, memoryPatch, surfacePort, preparedSurface } from "./fixtures.js";
import { NuncUi } from "../../src/ui/index.js";
import type { NuncOverlay } from "../../src/ui/overlay.js";
import { KeybindingsManager, TUI_KEYBINDINGS, type TUI } from "@earendil-works/pi-tui";
import { buildContextNodes } from "../../src/ui/context-tree.js";
import { project, MANUAL_MEMORY_TYPE } from "../../src/pi/projection.js";

for (const reason of ["stop", "length", "error", "aborted", "toolUse"] as const) {
  for (const nonempty of [false, true]) test(`maintenance ${reason} with ${nonempty ? "saved" : "empty"} M preserves failure semantics and rolls only completed responses`, async t => {
    const port = surfacePort();
    const f = await fixture({ extras: port.extras }); t.after(() => f.close()); f.seed();
    const manager = f.runtime.session.sessionManager;
    if (nonempty) manager.appendCustomEntry(MANUAL_MEMORY_TYPE, { nunc: { version: 1, nextId: 8, slots: [{ id: "s7", text: "Keep the full task constraint." }] } });
    const before = project(manager.buildContextEntries());
    f.respond(() => fauxAssistantMessage("broken", { stopReason: reason }));
    if (reason === "error" || reason === "aborted") {
      const entries = manager.getEntries();
      await assert.rejects(f.runtime.session.compact(), /cancel/i);
      if (reason === "aborted") assert.deepEqual(manager.getEntries(), entries);
      else assertOnlyCalibrationAppend(entries, manager.getEntries(), f.events[0]!.result);
      assert.equal(project(manager.buildContextEntries()).mechanicalFallback, undefined);
      const failed = port.context().read(port.ctx());
      assert.equal(failed.lastMaintenance?.native, "failed");
      assert.equal(failed.lastMaintenance?.after, undefined);
      assert.equal(port.memory().read(port.ctx()).status.occupied, false);
    } else {
      const saved = await f.runtime.session.compact();
      const after = project(manager.buildContextEntries());
      assert.deepEqual(after.memory, before.memory);
      assert.deepEqual(after.active, before.active.slice(before.active.findIndex(e => e.entryId === saved.firstKeptEntryId)));
      const calibration = (saved.details as { maintenanceCalibration?: { sourceEntryIds: string[]; providerOverflow?: unknown } }).maintenanceCalibration;
      assert(calibration);
      assert.deepEqual(calibration.sourceEntryIds, after.active.map(e => e.entryId));
      assert.equal(calibration.providerOverflow, undefined);
      assert.notDeepEqual(calibration.sourceEntryIds, before.active.map(e => e.entryId));
      assert.equal(after.mechanicalFallback?.code, "RESPONSE");
      assert.match(saved.summary, /Nunc Mechanical Roll Fallback/);
      const view = port.context().read(port.ctx());
      if (!nonempty) assert((view.current.layout.memory?.tokens ?? 0) > 0, "empty M still accounts for the fallback carrier");
      assert.equal(view.lastMaintenance?.engine, "fail");
      assert.equal(view.lastMaintenance?.native, "saved");
      assert.deepEqual(view.lastMaintenance?.after?.memory, before.memory);
      f.respond(() => fauxAssistantMessage("Continued."));
      await f.runtime.session.prompt("Continue");
      await f.runtime.session.prompt("Continue again");
      assert(f.calls.at(-1)!.messages.some(m => JSON.stringify(m).includes("Nunc Mechanical Roll Fallback")));
      assert.equal(port.admissions.at(-1)?.estimator, "pi-usage-backed", "fallback carrier retains receipt identity");
      assert(project(manager.buildContextEntries()).mechanicalFallback, "main delegation does not clear fallback");
      await f.reopenWithoutConfig();
      assert(project(f.runtime.session.sessionManager.buildContextEntries()).mechanicalFallback, "checkpoint survives reload");
      const memory = port.memory().read(port.ctx());
      const patch = port.memory().patch(port.ctx(), { expectedRevision: memory.revision, add: [{ key: "reconciled", text: "Explicitly reconciled retired history." }] });
      assert(patch.ok);
      assert.equal(project(f.runtime.session.sessionManager.buildContextEntries()).mechanicalFallback, undefined);
    }
    const result = f.events[0]!.result;
    assert(!result.ok); assert.equal(result.code, "RESPONSE");
    assert.equal(f.events.length, 1);
    assert.equal(f.faux.state.callCount, reason === "error" || reason === "aborted" ? 1 : 3, "one extraction plus the two explicit continuation prompts, with no recursive maintenance");
  });
}
for (const bad of ["broken", '{"add":[],"remove":[],"priority":["unknown"],"required":[]}', '{"add":[],"remove":[],"priority":[]}', '{"add":[],"remove":[],"priority":[],"required":["unknown"]}', '{"add":[{"key":"k","text":"note"}],"remove":[],"priority":[],"required":[]}']) test(`invalid patch rolls once: ${bad}`, async t => {
  const f = await fixture(); t.after(() => f.close()); f.seed(); f.respond(() => fauxAssistantMessage(bad));
  const before = project(f.runtime.session.sessionManager.buildContextEntries());
  const saved = await f.runtime.session.compact();
  const after = project(f.runtime.session.sessionManager.buildContextEntries());
  assert.deepEqual(after.memory, before.memory);
  assert(after.mechanicalFallback);
  assert.match(saved.summary, /without updating M/);
  assert.equal(f.events[0]?.result.ok, false);
  assert.equal(f.faux.state.callCount, 1);
});

test("failed disk-settings fixture initialization restores the environment and removes its directory", async () => {
  const inherited = process.env.PI_CODING_AGENT_DIR;
  let dir: string | undefined;
  await assert.rejects(fixture({ diskSettings: true, extras: [{ name: "fail-fixture-init", factory() {
    assert(process.env.PI_CODING_AGENT_DIR);
    dir = dirname(process.env.PI_CODING_AGENT_DIR);
    throw new Error("fixture-init-error");
  } }] }), /fixture-init-error/);
  assert.equal(process.env.PI_CODING_AGENT_DIR, inherited);
  assert(dir);
  await assert.rejects(access(dir), { code: "ENOENT" });
});

test("public abortCompaction propagates to service and leaves saved state unchanged", async t => {
  const f = await fixture(); t.after(() => f.close()); f.seed();
  const started = Promise.withResolvers<void>(); let aborted = false;
  f.respond(async (_context, options) => {
    started.resolve();
    await new Promise<void>(resolve => options?.signal?.addEventListener("abort", () => { aborted = true; resolve(); }, { once: true }));
    return fauxAssistantMessage('{"add":[],"remove":[],"priority":[],"required":[]}');
  });
  const before = f.runtime.session.sessionManager.getEntries();
  const compact = f.runtime.session.compact(); await started.promise;
  f.runtime.session.abortCompaction();
  await assert.rejects(compact, /cancel|abort/i);
  assert(aborted); assert.deepEqual(f.runtime.session.sessionManager.getEntries(), before);
  assert.equal(f.faux.state.callCount, 1);
});

test("abortCompaction settles while policy-file reading is still pending", { timeout: 5000 }, async t => {
  const f = await fixture(); t.after(() => f.close()); f.seed();
  const policy = join(f.dir, "policy.fifo");
  execFileSync("mkfifo", [policy]);
  await writeFile(f.configFile, JSON.stringify({ ...f.config, policyFile: policy }));
  const before = f.runtime.session.sessionManager.getEntries();
  const compact = f.runtime.session.compact();
  const rejected = assert.rejects(compact, /cancel|abort/i);
  // Opening the writer proves loadPolicy reached the real FIFO reader. Keep
  // it open without bytes so cancellation must settle before EOF.
  const deadline = AbortSignal.timeout(2000);
  let writer: Awaited<ReturnType<typeof open>>;
  for (;;) {
    try { writer = await open(policy, constants.O_WRONLY | constants.O_NONBLOCK); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENXIO") throw error;
      await delay(10, undefined, { signal: deadline });
    }
  }
  try {
    f.runtime.session.abortCompaction();
    await rejected;
    assert.equal(f.calls.length, 0);
    assert.deepEqual(f.runtime.session.sessionManager.getEntries(), before);
  } finally { await writer.close(); }
});

for (const change of ["model", "path", "config", "settings", "thinking"] as const) test(`${change} change during extraction cannot hand off stale memory`, async t => {
  const f = await fixture(); t.after(() => f.close()); const { last } = f.seed();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  f.respond(async context => { started.resolve(); await release.promise; return memoryPatch(context); });
  const compact = f.runtime.session.compact(); await started.promise;
  const check = assert.rejects(compact, /cancel|abort/i);
  if (change === "model") await f.runtime.session.setModel(f.faux.getModel("small")!);
  if (change === "path") f.runtime.session.sessionManager.branch(last);
  if (change === "config") await writeFile(f.configFile, JSON.stringify({ memory: { fraction: 0.2 } }));
  if (change === "settings") f.settings.applyOverrides({ compaction: { reserveTokens: 38000 } });
  if (change === "thinking") f.runtime.session.setThinkingLevel("low");
  // A same-leaf selection has no path change. Move to the actual parent for this case.
  if (change === "path") f.runtime.session.sessionManager.branch(f.runtime.session.sessionManager.getEntry(last)!.parentId!);
  release.resolve(); await check;
  assert.equal(f.runtime.session.sessionManager.getEntries().filter(e => e.type === "compaction").length, 0);
  assert.equal(f.faux.state.callCount, 1);
});

for (const kind of ["reminder", "user"] as const) test(`later ${kind} append during extraction stays outside frozen source and survives native handoff once`, async t => {
  const f = await fixture(); t.after(() => f.close()); f.seed();
  const manager = f.runtime.session.sessionManager;
  const before = project(manager.buildContextEntries());
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  f.respond(async context => {
    if (!sourceRecords(context).length) return fauxAssistantMessage("Continued with the later input.");
    started.resolve(); await release.promise; return memoryPatch(context);
  });
  const compact = f.runtime.session.compact();
  compact.catch(() => {});
  await started.promise;
  const text = `LATER ${kind} correction excluded from this extraction`;
  if (kind === "reminder") await f.runtime.session.sendCustomMessage({ customType: "reminder", content: text, display: false }, { triggerTurn: false });
  else manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
  const later = project(manager.buildContextEntries()).active.at(-1)!;
  assert.notEqual(manager.getLeafId(), before.active.at(-1)!.entryId);
  release.resolve();
  const result = await compact;
  assert.equal(f.events.length, 1);
  assert(f.events[0]?.result.ok);
  assert.equal(f.calls.length, 1, "one extraction, no repair or replay");
  assert(!JSON.stringify(sourceRecords(f.calls[0]!)).includes(text), "later D was not consumed by extraction");
  assert.deepEqual(project(manager.buildContextEntries()).active, [
    ...before.active.slice(before.active.findIndex(entry => entry.entryId === result.firstKeptEntryId)), later,
  ], "Pi keeps original K plus unchanged later D");
  assert.equal(manager.getEntries().filter(entry => entry.type === "compaction").length, 1);
  await f.runtime.session.prompt("Continue after append-safe maintenance");
  assert.equal(f.calls.at(-1)!.messages.filter(message => JSON.stringify(message).includes(text)).length, 1);
  assert.equal(f.events.length, 1, "the continuation does not repeat extraction");
});

for (const replacement of [null, { content: "Changed already-frozen requirement" }] as const) test(`append-only context edit ${replacement === null ? "omission" : "replacement"} invalidates the frozen source`, async t => {
  const f = await fixture(); t.after(() => f.close()); const { first } = f.seed();
  const manager = f.runtime.session.sessionManager;
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  f.respond(async context => { started.resolve(); await release.promise; return memoryPatch(context); });
  const compact = f.runtime.session.compact();
  const rejected = assert.rejects(compact, /cancel|abort/i);
  await started.promise;
  manager.appendContextEdit(first, replacement);
  release.resolve(); await rejected;
  assert.equal(f.calls.length, 1);
  assert.equal(manager.getEntries().filter(entry => entry.type === "compaction").length, 0);
});

test("cancelled native navigation leaves the current anchor and report intact", async t => {
  const { f, context, ctx } = await preparedSurface(t, { extras: [{ name: "decline-navigation", factory(pi) {
    pi.on("session_before_switch", () => ({ cancel: true }));
  } }] });
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.compact();
  f.respond(() => fauxAssistantMessage("Current path received."));
  await f.runtime.session.prompt("Establish the current memory anchor");
  const before = context().read(ctx());
  assert.equal(before.lastMaintenance?.native, "saved");
  assert.notEqual(before.current.layout.memoryIndex, undefined);
  const change = await f.runtime.newSession();
  assert.equal(change.cancelled, true);
  const after = context().read(ctx());
  assert.equal(after.current.sessionId, before.current.sessionId);
  assert.equal(after.current.layout.memoryIndex, before.current.layout.memoryIndex);
  assert.deepEqual(after.lastMaintenance, before.lastMaintenance);
});

test("a settings failure before extraction settles its own maintenance report", async t => {
  const { f, context, ctx } = await preparedSurface(t, { diskSettings: true });
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.compact();
  assert.equal(context().read(ctx()).lastMaintenance?.native, "saved");
  f.seed("invalid settings");
  const leaf = f.runtime.session.sessionManager.getLeafId();
  const settingsFile = join(f.agentDir, "settings.json");
  await writeFile(settingsFile, '{"nunc": {');
  await assert.rejects(f.runtime.session.compact(), /cancel/i);
  await writeFile(settingsFile, JSON.stringify({ compaction: f.settings.getCompactionSettings() }));
  const failure = context().read(ctx()).lastMaintenance;
  assert.equal(failure?.leafId, leaf);
  assert.equal(failure.native, "failed");
  assert.equal(failure.engine, "not run");
  assert.equal(failure.code, "CONFIG");
  assert.match(failure.message ?? "", /Cannot load global settings/);
  assert.equal(f.calls.length, 1, "only the first attempt reached the extractor");
});

test("corrupt persisted memory before maintenance start replaces the previous save observation", async t => {
  const { f, context, ctx } = await preparedSurface(t);
  f.seed(); f.respond(memoryPatch);
  const saved = await f.runtime.session.compact();
  assert.equal(context().read(ctx()).lastMaintenance?.native, "saved");

  const manager = f.runtime.session.sessionManager;
  const bad = f.seed("corrupt checkpoint");
  manager.appendCompaction(saved.summary, bad.kept, saved.tokensBefore, { nunc: { ...emptyMemory(), version: 99 } });
  const { kept, last } = f.seed("attempt after corrupt checkpoint");
  await assert.rejects(f.runtime.session.compact(), /cancel/i);
  assert.equal(f.calls.length, 1, "only the prior attempt reached extraction");

  // Restore a valid selected checkpoint without resetting the observer or
  // switching away from the failed attempt's leaf.
  manager.appendCompaction(renderMemory([]), kept, saved.tokensBefore, { nunc: emptyMemory() });
  const view = context().read(ctx());
  assert.equal(view.current.occupied, false);
  assert.equal(view.lastMaintenance?.leafId, last);
  assert.equal(view.lastMaintenance.native, "failed");
  assert.equal(view.lastMaintenance.engine, "not run");
  assert.equal(view.lastMaintenance.code, "INPUT");
  assert.match(view.lastMaintenance.message ?? "", /Invalid memory snapshot/);
  assert.equal(view.lastMaintenance.after, undefined);
});

test("maintenance preserves a foreign EngineError code in its report and diagnostic", async t => {
  const diagnostics: string[] = [];
  const { f, ctx, pi, context } = await preparedSurface(t, { bus: bus =>
    bus.on("nunc:diagnostic", value => diagnostics.push((value as { message: string }).message)),
  });
  f.seed();
  // The default fixture loads Nunc through Pi's loader, not this test module's bundle.
  let broken = true;
  const source: HostSettingsBinding = install => install({ readSettings: () => {
    if (broken) throw new EngineError("CAPACITY", "Foreign settings capacity failure");
    return { compaction: f.settings.getCompactionSettings(), blockImages: false };
  } });
  pi().events.emit("nunc:host-settings", source);
  await assert.rejects(f.runtime.session.compact(), /cancel/i);
  broken = false;
  const failure = context().read(ctx()).lastMaintenance;
  assert.equal(failure?.code, "CAPACITY");
  assert.equal(failure.native, "failed");
  assert.equal(failure.engine, "not run");
  assert(diagnostics.includes("CAPACITY: Foreign settings capacity failure"));
});

test("status reads observe cleanup settings without cancelling the active maintenance request", async t => {
  const { f, memory, context, ctx } = await preparedSurface(t, { diskSettings: true, globalSettings: { nunc: { toolResultCleanup: true } } });
  f.seed();
  const entered = Promise.withResolvers<AbortSignal>();
  const release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  f.respond(async (source, opts) => { entered.resolve(opts.signal); await release.promise; return memoryPatch(source); });
  const compacting = f.runtime.session.compact();
  const rejected = assert.rejects(compacting, /cancel/i);
  const signal = await entered.promise;
  await writeFile(join(f.agentDir, "settings.json"), JSON.stringify({ compaction: f.settings.getCompactionSettings(), nunc: { toolResultCleanup: false } }));
  assert.equal(memory().read(ctx()).cleanup?.enabled, false);
  assert.equal(context().read(ctx()).current.occupied, true);
  assert.equal(signal.aborted, false, "pure reads do not invalidate an active controller");
  release.resolve();
  await rejected;
  assert.equal(f.runtime.session.sessionManager.getBranch().some(entry => entry.type === "compaction"), false);
});

test("automatic pre-prompt threshold freezes delivered R and later sends new D once", async t => {
  const f = await fixture({ enabled: true }); t.after(() => f.close()); f.seed();
  // A persisted aborted response supplies Pi's prior provider usage; this is
  // controlled history, then the actual public prompt/preparation path runs.
  const previous = answer({}, f.faux.getModel()); previous.stopReason = "aborted"; previous.timestamp = Date.now();
  previous.usage = { ...previous.usage, input: 26000, cacheRead: 0, cacheWrite: 0, totalTokens: 26040 };
  f.runtime.session.sessionManager.appendMessage(previous);
  f.runtime.session.agent.state.messages = f.runtime.session.sessionManager.buildSessionContext().messages;
  f.respond(context => sourceRecords(context).length ? memoryPatch(context) : fauxAssistantMessage("Continued."));
  await f.runtime.session.prompt("LATEST pending correction before the next request");
  assert.equal(f.events.length, 1); assert.equal(f.events[0]?.reason, "threshold");
  assert(f.events[0]?.result.ok);
  const sources = sourceRecords(f.calls[0]!);
  assert(!JSON.stringify(sources).includes("LATEST pending correction"));
  assert.equal(f.calls[1]!.messages.filter(m => JSON.stringify(m).includes("LATEST pending correction")).length, 1);
  const keptId = f.events[0].result.candidate.firstKeptEntryId;
  assert(typeof keptId === "string");
  assert(!keptId.startsWith("pending-"));
  assert.equal(f.faux.state.callCount, 2);
});

test("actual overflow response uses same maintenance hook then Pi retries once with rebuilt context", async t => {
  const f = await fixture({ enabled: true }); t.after(() => f.close()); f.seed();
  let main = 0;
  f.respond(context => sourceRecords(context).length ? memoryPatch(context) : ++main === 1
    ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "maximum context length exceeded" })
    : fauxAssistantMessage("Recovered and continued."));
  await f.runtime.session.prompt("Continue the active work");
  assert.equal(f.events.length, 1);
  assert.equal(f.events[0]?.reason, "overflow"); assert.equal(f.events[0]?.willRetry, true);
  assert(f.events[0]?.result.ok);
  assert.equal(main, 2); assert.equal(f.faux.state.callCount, 3);
  assert.equal(f.runtime.session.sessionManager.getEntries().filter(e => e.type === "compaction").length, 1);
  assert.equal(f.calls.at(-1)?.messages.at(-1)?.role, "user");
});

test("Pi 1.7 checkpoint append failure rolls back memory, cleanup and the compaction freeze", async t => {
  const { f, memory, ctx } = await preparedSurface(t);
  f.seed(); f.respond(memoryPatch);
  const manager = f.runtime.session.sessionManager;
  for (const id of ["eligible", "newest"]) {
    manager.appendMessage({ ...answer({}, f.faux.getModel()), stopReason: "toolUse",
      content: [{ type: "toolCall", id, name: "read", arguments: { path: id } }] });
    manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: "read", isError: false,
      content: [{ type: "text", text: '{\n  "value": [1, 2, 3]\n}' }], timestamp: 2 });
  }
  f.runtime.session.agent.state.messages = manager.buildSessionContext().messages;
  const file = f.runtime.session.sessionFile!;
  const previous = project(manager.buildContextEntries());
  const preLeafId = manager.getLeafId();
  // Concrete isolated I/O fault: replace the file target with a directory after
  // successful source loading. SessionManager's real append must encounter it.
  await rename(file, file + ".saved"); await mkdir(file);
  try {
    await assert.rejects(f.runtime.session.compact(), /directory|EISDIR/i);
    assert.equal(f.faux.state.callCount, 1);
    const candidate = f.events[0]?.result;
    assert(candidate?.ok);
    assert((candidate.candidate.toolResultCleanup?.applied.length ?? 0) > 0, "the failed write carried cleanup");
    assert.equal(manager.getLeafId(), preLeafId);
    assert.deepEqual(project(manager.buildContextEntries()), previous);
    assert.deepEqual(memory().read(ctx()).status, { unconfirmed: false, occupied: false });
  } finally {
    await rm(file, { recursive: true }); await rename(file + ".saved", file);
  }
  const view = memory().read(ctx());
  assert(memory().patch(ctx(), { expectedRevision: view.revision, add: [{ key: "after", text: "Save after native rollback" }] }).ok);
  assert.equal(project(manager.buildContextEntries()).cleanup.length, 0);
});

test("ephemeral session and impossible host reserve/keep preparation never call the extractor", async t => {
  const f = await fixture({ ephemeral: true }); t.after(() => f.close()); f.seed();
  await assert.rejects(f.runtime.session.compact(), /cancel/i);
  assert.equal(f.faux.state.callCount, 0);
});

test("a failed native write never announces a completed mechanical roll", async t => {
  const diagnostics: string[] = [];
  const { f, ctx, context } = await preparedSurface(t, { bus: bus => bus.on("nunc:diagnostic", value => diagnostics.push((value as { message: string }).message)) });
  f.seed(); f.respond(() => fauxAssistantMessage("broken"));
  const file = f.runtime.session.sessionFile!;
  await rename(file, file + ".saved"); await mkdir(file);
  try {
    await assert.rejects(f.runtime.session.compact(), /directory|EISDIR/i);
    assert.equal(context().read(ctx()).lastMaintenance?.native, "failed");
    assert(!diagnostics.some(message => message.includes("rolled window mechanically")));
  } finally {
    await rm(file, { recursive: true }); await rename(file + ".saved", file);
  }
});

test("mechanical checkpoint warning survives recovery and clears on a normal compaction", async t => {
  const port = surfacePort();
  const f = await fixture({ extras: port.extras }); t.after(() => f.close()); f.seed();
  f.respond(() => fauxAssistantMessage("broken"));
  const saved = await f.runtime.session.compact();
  let status: string | undefined;
  const ctx = port.ctx();
  const paintCtx = { ...ctx, hasUI: true, ui: { ...ctx.ui,
    theme: { ...ctx.ui.theme, fg: (_tone: string, value: string) => value },
    setStatus: (_key: string, value: string | undefined) => { status = value; },
  } } as typeof ctx;
  const ui = new NuncUi({ memory: { ...port.memory(), beginFreeze: () => true, endFreeze: () => true, noteForeignFailure: () => false },
    context: port.context(), supported() {} });
  ui.attach(paintCtx);
  assert.equal(status, "🧠 !0·roll");
  ui.recover(); ui.refresh(paintCtx);
  assert.equal(status, "🧠 !0·roll");
  assert.match(buildContextNodes(port.context().read(ctx)).get("scope:current")!.preview, /Mechanical fallback: active/);
  f.respond(() => fauxAssistantMessage("Continued."));
  await f.runtime.session.prompt("Continue");
  ui.recover(); ui.refresh(paintCtx);
  assert.equal(status, "🧠 !0·roll");
  const manager = f.runtime.session.sessionManager;
  const checkpoint = manager.getEntries().find(e => e.type === "compaction")!;
  for (const bad of [null, {}, { code: "CAPACITY" }, { ...(checkpoint.details as { mechanicalFallback: object }).mechanicalFallback, retiredEntryCount: -1 },
      { ...(checkpoint.details as { mechanicalFallback: object }).mechanicalFallback, firstKeptEntryId: "wrong" }]) {
    const entries = structuredClone(manager.buildContextEntries());
    const c = entries.find(e => e.id === checkpoint.id);
    assert(c?.type === "compaction");
    c.details = { ...c.details as object, mechanicalFallback: bad };
    assert.throws(() => project(entries), /fallback|snapshot/i);
  }
  f.seed("normal");
  f.respond(memoryPatch);
  const normal = await f.runtime.session.compact();
  assert(!normal.summary.includes("Nunc Mechanical Roll Fallback"));
  assert.equal(project(manager.buildContextEntries()).mechanicalFallback, undefined);
  ui.recover(); ui.refresh(paintCtx);
  assert(!status?.includes("·roll"));
  assert(saved.summary.includes("Nunc Mechanical Roll Fallback"));
});

for (const targeted of [false, true]) test(`repeated unchanged-M native compaction confirms the newest checkpoint: targeted=${targeted}`, async t => {
  const notes: string[] = [];
  const { f, context, ctx } = await preparedSurface(t, { bus: bus => bus.on("nunc:diagnostic", value => notes.push((value as { message: string }).message)) });
  f.respond(memoryPatch);
  let firstSummary: string | undefined;
  for (let i = 0; i < 3; i++) {
    f.seed(`turn-${i}`);
    if (targeted) await f.runtime.session.prompt("/nunc compact-for nunc-pi-fixture/small");
    else await f.runtime.session.compact();
    const branch = f.runtime.session.sessionManager.getBranch();
    const saved = branch.findLast(entry => entry.type === "compaction");
    assert(saved?.type === "compaction");
    firstSummary ??= saved.summary;
    assert.equal(saved.summary, firstSummary);
    assert.equal(branch.filter(entry => entry.type === "compaction").length, i + 1);
    const view = context().read(ctx());
    assert.equal(view.lastMaintenance?.native, "saved");
    assert(view.lastMaintenance.after);
    assert.equal(view.lastMaintenance.candidate!.firstKeptEntryId, saved.firstKeptEntryId);
  }
  if (targeted) assert.equal(notes.filter(note => note.includes("Saved compaction for")).length, 3);
});

for (const field of ["summary", "toolResultCleanup", "maintenanceCalibration"] as const) test(`native checkpoint ownership verifies ${field} as well as memory`, async t => {
  await mkdir(resolve(".scratch"), { recursive: true });
  const dir = await mkdtemp(resolve(".scratch/checkpoint-owner-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const extension = join(dir, "mutate-terminal.mjs");
  await writeFile(extension, `export default pi => pi.on('session_compact', (_event, ctx) => {
    const entry = ctx.sessionManager.getBranch().findLast(e => e.type === 'compaction');
    ${field === "summary" ? "entry.summary += 'foreign summary';" : `entry.details.${field} = { foreign: true };`}
  });`);
  const diagnostics: string[] = [];
  const { f, context, ctx } = await preparedSurface(t, { beforeNunc: [extension], bus: bus => bus.on("nunc:diagnostic", value => diagnostics.push((value as { message: string }).message)) });
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.compact();
  if (field === "summary") {
    const entry = f.runtime.session.sessionManager.getBranch().findLast(e => e.type === "compaction");
    assert(entry?.type === "compaction");
    const result = f.events[0]!.result;
    assert(result.ok);
    entry.summary = renderMemory(result.candidate.memory.slots);
  }
  const view = context().read(ctx());
  assert.equal(view.lastMaintenance?.engine, "ok");
  assert.equal(view.lastMaintenance?.native, "failed");
  assert.equal(view.lastMaintenance?.after, undefined);
  assert(diagnostics.some(message => message.includes("save ownership is unconfirmed")));
});

for (const warning of ["headroom", "runway"] as const) test(`native saves retain deduplicated ${warning} warning until genuine recovery`, async t => {
  const diagnostics: string[] = [];
  const prefix = warning === "headroom" ? "Normal-trigger extraction estimate" : "Candidate post-compaction growth runway";
  const { f } = await preparedSurface(t, { config: { budget: warning === "headroom" ? { extraExtractionInputTokens: 26000 } : { extraMainInputTokens: 16000 } },
    bus: bus => bus.on("nunc:diagnostic", value => diagnostics.push((value as { message: string }).message)),
    // Exercise forecast dedup when the first main request loses projection provenance.
    ...(warning === "runway" ? { extras: [{ name: "clone-projection", factory(pi) {
      pi.on("context", event => ({ messages: structuredClone(event.messages) }));
    } }] } : {}),
  });
  f.respond(memoryPatch);
  for (let i = 0; i < 2; i++) {
    if (i === 0) f.seed("warning");
    else f.runtime.session.sessionManager.appendMessage({ role: "user", content: "Next warning compaction", timestamp: 2 });
    await f.runtime.session.compact();
    const accounting = f.events[i]!.result.observations.accounting!;
    if (warning === "headroom") assert.equal(accounting.normalHeadroomSufficient, false);
    else assert(accounting.growthTokens! < 0.35 * accounting.effectiveTrigger);
    f.respond(() => fauxAssistantMessage("Ordinary main response."));
    await f.runtime.session.prompt("Continue despite maintenance advice");
    f.respond(memoryPatch);
    await f.runtime.session.prompt("/nunc details");
    assert(diagnostics.at(-1)!.includes(`Current warning: ${prefix}`));
    if (warning === "runway") assert.match(diagnostics.at(-1)!, /reported input and trigger margin unknown/);
  }
  assert.equal(diagnostics.filter(message => message.startsWith(prefix)).length, 1, "repeat notification is deduplicated without clearing warning");
  await writeFile(f.configFile, JSON.stringify({ ...f.config, budget: { extraExtractionInputTokens: 0 } }));
  f.seed("recovered");
  await f.runtime.session.compact();
  assert.equal(f.events.at(-1)!.result.observations.accounting?.normalHeadroomSufficient, true);
  await f.runtime.session.prompt("/nunc details");
  assert.match(diagnostics.at(-1)!, /Current warning: none/);
  await writeFile(f.configFile, JSON.stringify(f.config));
  f.runtime.session.sessionManager.appendMessage({ role: "user", content: "Warning regressed", timestamp: 3 });
  await f.runtime.session.compact();
  assert.equal(diagnostics.filter(message => message.startsWith(prefix)).length, 2, "genuine recovery re-arms warning notification");
});

test("startup, native compaction, and live Role B switch reconcile one cross-window advisory", async t => {
  initTheme();
  const diagnostics: { level: string; message: string }[] = [];
  const h = await preparedSurface(t, { config: { model: "acme-readiness/worker-272k" },
    bus: bus => bus.on("nunc:diagnostic", value => diagnostics.push(value as typeof diagnostics[number])) });
  const provider = fauxProvider({ api: "openai-completions", provider: "acme-readiness", models: [
    { id: "main-1m", contextWindow: 1_000_000, maxTokens: 8192 },
    { id: "worker-272k", contextWindow: 272_000, maxTokens: 8192 },
    { id: "worker-1050k", contextWindow: 1_050_000, maxTokens: 8192 },
  ] });
  new ModelRegistry(h.f.modelRuntime).registerProvider(provider.provider);
  const session = h.f.runtime.session;
  await session.setModel(provider.getModel("main-1m")!);
  diagnostics.length = 0;
  let footer: string | undefined;
  await session.bindExtensions({ mode: "tui", uiContext: { ...h.ctx().ui,
    setStatus: (_key: string, text: string | undefined) => { footer = text; }, notify() {},
  } });
  const themed = (tone: "warning" | "dim", text: string) => h.ctx().ui.theme.fg(tone, text);
  const headroom = () => diagnostics.filter(({ message }) => /^(?:Static extraction budget at trigger|Normal-trigger extraction estimate)/.test(message));
  assert.equal(headroom().length, 1);
  assert.equal(footer, themed("warning", "🧠 !0·cap"));
  assert.equal(provider.state.callCount, 0);

  const manager = session.sessionManager;
  for (let i = 0; i < 4; i++) {
    manager.appendMessage({ role: "user", content: `Work unit ${i}: ${"x".repeat(174_000)}`, timestamp: i });
    manager.appendMessage({ ...answer({}, provider.getModel("main-1m")!), timestamp: i });
  }
  session.agent.state.messages = manager.buildSessionContext().messages;
  provider.setResponses([() => fauxAssistantMessage(JSON.stringify({ add: [{ key: "goal", text: "Keep the active goal." },
    { key: "evidence", text: "Preserve the verification receipt." }], remove: [], priority: ["goal", "evidence"], required: ["goal", "evidence"] }))]);
  const saved = await session.compact();
  assert.equal(h.f.events.at(-1)?.result.ok, true);
  assert(saved.tokensBefore >= 200_000 && saved.tokensBefore < 201_000, String(saved.tokensBefore));
  assert.equal(h.context().read(h.ctx()).lastMaintenance?.native, "saved");
  assert.equal(footer, themed("warning", "🧠 !2·cap"));
  assert.equal(headroom().length, 1, "static and measured evidence share the binding's episode");

  await session.prompt("/nunc model acme-readiness/worker-1050k");
  const plain = footer?.replace(/\x1b\[[0-9;]*m/g, "") ?? "";
  assert.match(plain, /^🧠 2·\d+%$/);
  assert.equal(footer, themed("dim", plain));
  await session.prompt("/nunc details");
  assert.match(diagnostics.at(-1)!.message, /Current warning: none/);
  assert.match(diagnostics.at(-1)!.message, /warning: Static extraction budget at trigger/, "resolved advice remains in history");
  assert.equal(session.model?.id, "main-1m");
  assert.equal(provider.state.callCount, 1);
  assert.equal(manager.getEntries().filter(entry => entry.type === "compaction").length, 1);

  const before = diagnostics.length;
  await session.prompt("/nunc model default");
  assert.equal(diagnostics[before]?.level, "warning");
  assert.match(diagnostics[before]!.message, /^Normal-trigger extraction estimate/, "the committed measurement applies again to the restored binding");
  assert.equal(diagnostics.at(-1)?.level, "info");
  assert.match(diagnostics.at(-1)!.message, /worker-272k.*configured/);
  assert.equal(footer, themed("warning", "🧠 !2·cap"));
});

test("projection-only capacity advice reaches footer, F7 and details without latching an operational warning", { timeout: 5000 }, async t => {
  initTheme();
  const diagnostics: string[] = [];
  const { f, ctx } = await preparedSurface(t, { bus: bus => bus.on("nunc:diagnostic", value =>
    diagnostics.push((value as { message: string }).message)) });
  const ample = fauxProvider({ api: "openai-completions", provider: "acme-capacity", models: [
    { id: "ample", contextWindow: 1_000_000, maxTokens: 8192 },
  ] });
  new ModelRegistry(f.modelRuntime).registerProvider(ample.provider);
  const session = f.runtime.session;
  const manager = session.sessionManager;
  manager.appendMessage({ role: "user", content: "x".repeat(280_000), timestamp: 1 });
  const entries = manager.getEntries();
  const opened = Promise.withResolvers<NuncOverlay>();
  const closed = Promise.withResolvers<null>();
  const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
  let footer: string | undefined;
  await session.bindExtensions({ mode: "tui", uiContext: { ...ctx().ui, notify() {},
    setStatus(_key, value) { footer = value === undefined ? undefined : plain(value); },
    custom: async factory => {
      const component = factory({ terminal: { rows: 12, columns: 90 }, requestRender() {} } as TUI,
        ctx().ui.theme, new KeybindingsManager(TUI_KEYBINDINGS) as Parameters<typeof factory>[2], () => closed.resolve(null));
      assert("handleInput" in component);
      opened.resolve(component as NuncOverlay);
      return await closed.promise as never;
    },
  } });
  assert.equal(footer, "🧠 !0·cap");
  const shortcut = f.runtime.services.resourceLoader.getExtensions().extensions.map(extension => extension.shortcuts.get("f7")).find(Boolean);
  assert(shortcut);
  const opening = shortcut.handler(ctx());
  try {
    const overlay = await opened.promise;
    const frame = () => plain(overlay.render(81).join("\n"));
    await session.prompt("/nunc details");
    const report = diagnostics.at(-1)!;
    const summary = /Current warning: (Main estimate: \d+ > 59999 tokens)/.exec(report)?.[1];
    assert(summary, report);
    assert(frame().includes(`Capacity advisory · Current warning: ${summary}`));
    assert.equal(footer, "🧠 !0·cap");

    await session.setModel(ample.getModel("ample")!);
    assert.equal(footer, "🧠 0");
    assert.match(frame(), /Ready · Current warning: none/);
    await session.prompt("/nunc details");
    assert.match(diagnostics.at(-1)!, /Current warning: none/);
    assert.match(diagnostics.at(-1)!, /warning: Selected model context estimate/);
    assert.deepEqual(manager.getEntries().filter(entry => entry.type !== "model_change"), entries.filter(entry => entry.type !== "model_change"));
    assert.equal(f.faux.state.callCount + ample.state.callCount, 0);
  } finally { closed.resolve(null); await opening; }
});

test("fallback carrier occupancy matches current layout and bound receipt", async t => {
  const { f, context, ctx, admissions } = await preparedSurface(t);
  f.seed();
  f.respond(() => fauxAssistantMessage("broken"));
  await f.runtime.session.compact();
  const before = context().read(ctx());
  const fallback = before.current.mechanicalFallback;
  assert(fallback);
  const expected = memoryTokens([], undefined, fallback);
  assert.equal(before.current.layout.memory!.tokens, expected);
  f.respond(() => fauxAssistantMessage("Continued"));
  await f.runtime.session.prompt("Continue");
  const carrier = f.calls.at(-1)!.messages.find(message => JSON.stringify(message).includes("Nunc Mechanical Roll Fallback"));
  assert(carrier);
  assert.equal(messageTokens(carrier), expected);
  await f.runtime.session.prompt("Continue again");
  const receipt = admissions.findLast(row => row.receiptBreakdown);
  assert.equal(receipt?.receiptBreakdown?.currentMTokens, expected);
  assert.equal(receipt?.receiptBreakdown?.oldMTokensEstimate, expected);
  assert.equal(context().read(ctx()).lastMain!.layout.memory!.tokens, expected);
});

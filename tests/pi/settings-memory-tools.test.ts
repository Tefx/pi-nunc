import { test } from "node:test";
import assert from "node:assert/strict";
import { resolveMemoryTools, parseNuncSettings } from "../../src/pi/config.js";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createEventBus, SettingsManager, type EventBus } from "@earendil-works/pi-coding-agent";
import { bindHostSettings, memorySurface, reloadHostSettings, type HostSettingsBinding, type HostSettingsSource } from "pi-nunc/pi";
import { fixture, preparedSurface } from "./fixtures.js";

test("parseNuncSettings validates shape and rejects non-boolean memoryTools", () => {
  // Valid cases
  assert.deepEqual(parseNuncSettings(undefined), {});
  assert.deepEqual(parseNuncSettings({}), {});
  assert.deepEqual(parseNuncSettings({ memoryTools: true }), { memoryTools: true });
  assert.deepEqual(parseNuncSettings({ memoryTools: false }), { memoryTools: false });

  // Invalid root shape
  assert.throws(() => parseNuncSettings("invalid"), /settings\.json: nunc must be an object/);
  assert.throws(() => parseNuncSettings(null), /settings\.json: nunc must be an object/);
  assert.throws(() => parseNuncSettings([1, 2]), /settings\.json: nunc must be an object/);
  assert.throws(() => parseNuncSettings(42), /settings\.json: nunc must be an object/);

  // Unknown keys
  assert.throws(() => parseNuncSettings({ unknownKey: true }), /Unknown settings\.json: nunc\.unknownKey/);

  // Non-boolean memoryTools: must never be coerced by Boolean(...)
  assert.throws(() => parseNuncSettings({ memoryTools: "false" }), /expected boolean, got string/);
  assert.throws(() => parseNuncSettings({ memoryTools: "true" }), /expected boolean, got string/);
  assert.throws(() => parseNuncSettings({ memoryTools: 1 }), /expected boolean, got number/);
  assert.throws(() => parseNuncSettings({ memoryTools: 0 }), /expected boolean, got number/);
  assert.throws(() => parseNuncSettings({ memoryTools: null }), /expected boolean, got object/);
  assert.throws(() => parseNuncSettings({ memoryTools: [] }), /expected boolean, got object/);
  assert.throws(() => parseNuncSettings({ memoryTools: {} }), /expected boolean, got object/);
});

test("resolveMemoryTools implements strict precedence: CLI > trusted project > global > false", () => {
  // 1. Explicit CLI flag true overrides everything
  assert.equal(resolveMemoryTools({ cliFlag: true, projectNunc: { memoryTools: false }, globalNunc: { memoryTools: false }, projectTrusted: true }), true);
  assert.equal(resolveMemoryTools({ cliFlag: "true", projectNunc: { memoryTools: false }, globalNunc: { memoryTools: false }, projectTrusted: true }), true);

  // 2. Trusted project overrides global
  assert.equal(resolveMemoryTools({ cliFlag: undefined, projectNunc: { memoryTools: false }, globalNunc: { memoryTools: true }, projectTrusted: true }), false);
  assert.equal(resolveMemoryTools({ cliFlag: undefined, projectNunc: { memoryTools: true }, globalNunc: { memoryTools: false }, projectTrusted: true }), true);

  // 3. Untrusted project does NOT take effect
  assert.equal(resolveMemoryTools({ cliFlag: undefined, projectNunc: { memoryTools: true }, globalNunc: { memoryTools: false }, projectTrusted: false }), false);
  assert.equal(resolveMemoryTools({ cliFlag: undefined, projectNunc: { memoryTools: true }, globalNunc: undefined, projectTrusted: false }), false);
  assert.equal(resolveMemoryTools({ cliFlag: undefined, projectNunc: { memoryTools: false }, globalNunc: { memoryTools: true }, projectTrusted: false }), true);

  // 4. Global setting takes effect when project does not specify
  assert.equal(resolveMemoryTools({ cliFlag: undefined, projectNunc: {}, globalNunc: { memoryTools: true }, projectTrusted: true }), true);
  assert.equal(resolveMemoryTools({ cliFlag: undefined, projectNunc: undefined, globalNunc: { memoryTools: true }, projectTrusted: true }), true);
  assert.equal(resolveMemoryTools({ cliFlag: undefined, projectNunc: undefined, globalNunc: { memoryTools: false }, projectTrusted: true }), false);

  // 5. Default is false
  assert.equal(resolveMemoryTools({ cliFlag: undefined, projectNunc: undefined, globalNunc: undefined }), false);
  assert.equal(resolveMemoryTools({ cliFlag: undefined, projectNunc: {}, globalNunc: {} }), false);
});

test("stock Pi settings: global settings.json with nunc.memoryTools: true enables tools in session", async t => {
  const f = await fixture({
    diskSettings: true,
    globalSettings: { nunc: { memoryTools: true } },
  });
  t.after(() => f.close());

  const allTools = f.runtime.session.getAllTools();
  const activeTools = f.runtime.session.getActiveToolNames();
  assert(allTools.some(tool => tool.name === "nunc_memory_read"), "nunc_memory_read must be in all tools");
  assert(allTools.some(tool => tool.name === "nunc_memory_patch"), "nunc_memory_patch must be in all tools");
  assert(activeTools.includes("nunc_memory_read"), "nunc_memory_read must be active");
  assert(activeTools.includes("nunc_memory_patch"), "nunc_memory_patch must be active");
});

test("stock Pi settings: trusted project settings with nunc.memoryTools: false overrides global true", async t => {
  const f = await fixture({
    diskSettings: true,
    globalSettings: { nunc: { memoryTools: true } },
    projectSettings: { nunc: { memoryTools: false } },
    projectTrusted: true,
  });
  t.after(() => f.close());

  const allTools = f.runtime.session.getAllTools();
  const activeTools = f.runtime.session.getActiveToolNames();
  assert(!allTools.some(tool => tool.name === "nunc_memory_read"), "nunc_memory_read must not be registered when project overrides false");
  assert(!allTools.some(tool => tool.name === "nunc_memory_patch"), "nunc_memory_patch must not be registered when project overrides false");
  assert(!activeTools.includes("nunc_memory_read"));
  assert(!activeTools.includes("nunc_memory_patch"));
});

test("stock Pi settings: trusted project settings with nunc.memoryTools: true overrides global false", async t => {
  const f = await fixture({
    diskSettings: true,
    globalSettings: { nunc: { memoryTools: false } },
    projectSettings: { nunc: { memoryTools: true } },
    projectTrusted: true,
  });
  t.after(() => f.close());

  const allTools = f.runtime.session.getAllTools();
  const activeTools = f.runtime.session.getActiveToolNames();
  assert(allTools.some(tool => tool.name === "nunc_memory_read"), "nunc_memory_read must be registered when project overrides true");
  assert(allTools.some(tool => tool.name === "nunc_memory_patch"), "nunc_memory_patch must be registered when project overrides true");
  assert(activeTools.includes("nunc_memory_read"));
  assert(activeTools.includes("nunc_memory_patch"));
});

test("stock Pi settings: untrusted project settings with nunc.memoryTools: true does NOT take effect", async t => {
  const f = await fixture({
    diskSettings: true,
    globalSettings: { nunc: { memoryTools: false } },
    projectSettings: { nunc: { memoryTools: true } },
    projectTrusted: false,
  });
  t.after(() => f.close());

  const allTools = f.runtime.session.getAllTools();
  const activeTools = f.runtime.session.getActiveToolNames();
  assert(!allTools.some(tool => tool.name === "nunc_memory_read"), "untrusted project must not enable memory tools");
  assert(!allTools.some(tool => tool.name === "nunc_memory_patch"), "untrusted project must not enable memory tools");
  assert(!activeTools.includes("nunc_memory_read"));
  assert(!activeTools.includes("nunc_memory_patch"));
});

test("stock Pi settings: explicit CLI flag --nunc-memory-tools overrides project false and global false", async t => {
  const f = await fixture({
    diskSettings: true,
    globalSettings: { nunc: { memoryTools: false } },
    projectSettings: { nunc: { memoryTools: false } },
    projectTrusted: true,
    flagValues: [["nunc-memory-tools", "true"]],
  });
  t.after(() => f.close());

  const allTools = f.runtime.session.getAllTools();
  const activeTools = f.runtime.session.getActiveToolNames();
  assert(allTools.some(tool => tool.name === "nunc_memory_read"), "CLI flag must override settings false");
  assert(allTools.some(tool => tool.name === "nunc_memory_patch"), "CLI flag must override settings false");
  assert(activeTools.includes("nunc_memory_read"));
  assert(activeTools.includes("nunc_memory_patch"));
});

test("stock Pi settings: missing settings default to false", async t => {
  const f = await fixture({
    diskSettings: true,
    globalSettings: {},
    projectSettings: {},
    projectTrusted: true,
  });
  t.after(() => f.close());

  const allTools = f.runtime.session.getAllTools();
  const activeTools = f.runtime.session.getActiveToolNames();
  assert(!allTools.some(tool => tool.name === "nunc_memory_read"), "default must be off");
  assert(!allTools.some(tool => tool.name === "nunc_memory_patch"), "default must be off");
  assert(!activeTools.includes("nunc_memory_read"));
  assert(!activeTools.includes("nunc_memory_patch"));
});

test("stock Pi settings: non-boolean memoryTools string 'false' rejects with CONFIG error and does NOT enable tools", async t => {
  const f = await fixture({
    diskSettings: true,
    globalSettings: { nunc: { memoryTools: "false" } },
  });
  t.after(() => f.close());

  const allTools = f.runtime.session.getAllTools();
  assert(!allTools.some(tool => tool.name === "nunc_memory_read"), "string 'false' must not enable tools");
  assert(!allTools.some(tool => tool.name === "nunc_memory_patch"), "string 'false' must not enable tools");

  await f.runtime.session.prompt("Prompt testing invalid settings handling");
  const last = f.runtime.session.messages.at(-1);
  assert.equal(last?.role, "assistant");
  assert.equal(last?.stopReason, "error");
  assert.match(last?.errorMessage ?? "", /Nunc local CONFIG/);
  assert.match(last?.errorMessage ?? "", /expected boolean/);
});

test("stock Pi settings: non-object nunc in settings.json rejects with CONFIG error", async t => {
  const f = await fixture({
    diskSettings: true,
    globalSettings: { nunc: 123 },
  });
  t.after(() => f.close());

  await f.runtime.session.prompt("Prompt testing non-object nunc");
  const last = f.runtime.session.messages.at(-1);
  assert.equal(last?.role, "assistant");
  assert.equal(last?.stopReason, "error");
  assert.match(last?.errorMessage ?? "", /Nunc local CONFIG/);
  assert.match(last?.errorMessage ?? "", /must be an object/);
});

test("shared memory and host-settings bindings require unambiguous owners", async t => {
  const bus = createEventBus();
  const connect = (local: EventBus) => {
    for (const channel of ["nunc:memory-bind", "nunc:host-settings"]) bus.on(channel, value => local.emit(channel, value));
  };
  const a = await preparedSurface(t, { bus: connect });
  const b = await preparedSurface(t, { bus: connect });
  assert.equal(memorySurface({ events: bus }), undefined);
  assert.equal(memorySurface({ events: bus }, a.ctx().sessionManager), a.memory());
  assert.equal(memorySurface({ events: bus }, b.ctx().sessionManager), b.memory());
  await writeFile(join(a.f.agentDir, "settings.json"), JSON.stringify({ nunc: { toolResultCleanup: false } }));
  const source = SettingsManager.create(a.f.cwd, a.f.agentDir);
  assert.throws(() => bindHostSettings(bus, source), /exactly one Nunc owner/);
  assert.equal(a.memory().read(a.ctx()).cleanup?.enabled, true);
  assert.equal(b.memory().read(b.ctx()).cleanup?.enabled, true);
  bindHostSettings(bus, source, { sessionManager: a.ctx().sessionManager });
  assert.equal(a.memory().read(a.ctx()).cleanup?.enabled, false);
  assert.equal(b.memory().read(b.ctx()).cleanup?.enabled, true);
});

for (const scope of ["global", "project"] as const) test(`invalid ${scope} settings stop main admission before transport`, async t => {
  const f = await fixture({ diskSettings: true, configFlag: false, projectTrusted: true, projectSettings: {} });
  t.after(() => f.close());
  await writeFile(join(scope === "global" ? f.agentDir : join(f.cwd, ".pi"), "settings.json"), '{"nunc": {');
  await f.runtime.session.prompt("Remember the configured input limit");
  const reply = f.runtime.session.messages.at(-1);
  assert.equal(reply?.role, "assistant");
  assert.equal(reply.stopReason, "error");
  assert.match(reply.errorMessage ?? "", new RegExp(`Nunc local CONFIG.*Cannot load ${scope} settings`));
  assert.equal(f.faux.state.callCount, 0);
});

for (const scope of ["global", "project"] as const) test(`bound ${scope} settings require mediated reload or a fresh manager`, async t => {
  const { f, pi, ctx, context } = await preparedSurface(t, { diskSettings: true, configFlag: false });
  // Keep the stock fallback healthy, including its cwd's project settings.
  const cwd = join(f.dir, "bound-work"), agentDir = join(f.dir, "bound-agent");
  await mkdir(join(cwd, ".pi"), { recursive: true });
  await mkdir(agentDir);
  const path = join(scope === "global" ? agentDir : join(cwd, ".pi"), "settings.json");
  const broken = '{"nunc": {';
  await writeFile(path, broken);
  const create = () => SettingsManager.create(cwd, agentDir, { projectTrusted: true });
  const manager = create();
  const bind = (source = manager) => bindHostSettings(pi().events, source, { sessionManager: ctx().sessionManager });
  await f.runtime.session.reload({ beforeSessionStart: () => bindHostSettings(pi().events, manager) });

  const blocked = async (step: string) => {
    const before = f.faux.state.callCount;
    await f.runtime.session.prompt(step);
    const reply = f.runtime.session.messages.at(-1);
    assert.equal(reply?.role, "assistant");
    assert.equal(reply.stopReason, "error");
    assert.match(reply.errorMessage ?? "", new RegExp(`Nunc local CONFIG.*Cannot load ${scope} settings`));
    assert(reply.errorMessage?.includes(path));
    assert.equal(f.faux.state.callCount, before, step);
  };
  const delegates = async (step: string, inputLimit?: number) => {
    const before = f.faux.state.callCount;
    await f.runtime.session.prompt(step);
    const reply = f.runtime.session.messages.at(-1);
    assert.equal(reply?.role, "assistant");
    assert.equal(reply.stopReason, "stop", reply.errorMessage ?? step);
    assert.equal(f.faux.state.callCount, before + 1, step);
    const sent = context().read(ctx()).lastMain;
    assert.equal(sent?.outcome, "delegate");
    assert.equal(sent.inputLimitEnforced, inputLimit !== undefined);
    if (inputLimit !== undefined) assert.equal(sent.inputLimit, inputLimit);
  };

  await blocked("Malformed bound settings reject before transport");
  if (scope === "global") manager.setDefaultModel("updated-in-memory");
  else manager.setProjectPackages(["npm:example"]);
  await blocked("In-memory setters do not clear the failure");
  await writeFile(path, "{}");
  await blocked("Editing to an empty document does not clear the failure");
  await manager.reload();
  bind();
  await blocked("Native reload and rebind do not clear the failure");
  await writeFile(path, broken);
  await blocked("Re-corrupting without reload remains blocked");

  for (const rebind of [false, true]) for (const inputLimit of [undefined, 12345]) {
    await writeFile(path, JSON.stringify(inputLimit === undefined ? {} : { nunc: { budget: { inputLimit } } }));
    await reloadHostSettings(manager);
    if (rebind) bind();
    await delegates(`Mediated recovery (${rebind ? "with" : "without"} rebind, limit ${inputLimit ?? "unset"})`, inputLimit);
    await writeFile(path, broken);
    await reloadHostSettings(manager);
    await blocked("Mediated reload of broken settings blocks again");
  }

  await writeFile(path, "{}");
  bind(create());
  await delegates("A fresh manager loads the repaired settings");
  bind();
  await blocked("The previously failed manager still has not reloaded the repair");
});

test("mediated reloads serialize and keep issues drained by a read during reload", async () => {
  const bus = createEventBus();
  let source: HostSettingsSource | undefined;
  bus.on("nunc:host-settings", value => (value as HostSettingsBinding)(settings => { source = settings; }));
  let loads = 0;
  const interleaved = Promise.withResolvers<unknown>();
  const manager = SettingsManager.fromStorage({ withLock(scope, read) {
    if (scope === "global") loads++;
    // Initial load: broken global. First reload: broken project. Second: both healthy.
    read((loads === 1 && scope === "global") || (loads === 2 && scope === "project") ? '{"nunc": {' : "{}");
    if (loads === 2 && scope === "project") queueMicrotask(() => {
      try { source?.readSettings(); interleaved.resolve(undefined); }
      catch (error) { interleaved.resolve(error); }
    });
  } }, { projectTrusted: true });
  bindHostSettings(bus, manager);
  assert(source);
  const first = reloadHostSettings(manager);
  const second = reloadHostSettings(manager);
  await first;
  assert.equal(loads, 2);
  const during = await interleaved.promise;
  assert(during instanceof Error);
  assert.match(during.message, /Cannot load global settings/, "pre-reload failure stays sticky until settlement");
  assert.throws(source.readSettings, { code: "CONFIG", message: /Cannot load project settings/ });
  await second;
  assert.equal(loads, 3);
  assert.equal(source.readSettings().nunc, undefined);
});

test("project trust revocation clears only project failures and re-trust detects a still-broken file", async () => {
  const bus = createEventBus();
  let source: HostSettingsSource | undefined;
  bus.on("nunc:host-settings", value => (value as HostSettingsBinding)(settings => { source = settings; }));
  let globalBroken = false;
  const manager = SettingsManager.fromStorage({ withLock(scope, read) {
    read(scope === "project" || globalBroken ? '{"nunc": {' : "{}");
  } }, { projectTrusted: true });
  bindHostSettings(bus, manager);
  assert(source);
  assert.throws(source.readSettings, { code: "CONFIG", message: /Cannot load project settings/ });
  manager.setProjectTrusted(false);
  assert.equal(source.readSettings().nunc, undefined);
  manager.setProjectTrusted(true);
  assert.throws(source.readSettings, { code: "CONFIG", message: /Cannot load project settings/ });
  globalBroken = true;
  await reloadHostSettings(manager);
  manager.setProjectTrusted(false);
  assert.throws(source.readSettings, { code: "CONFIG", message: /Cannot load global settings/ });
});

for (const configFlag of [false, true]) test(`unknown settings keys are ignored only with an explicit Nunc config (${configFlag})`, async t => {
  const f = await fixture({ configFlag, diskSettings: true,
    globalSettings: { nunc: { memoryTools: true, unknownOption: "bad", budget: { inputLimit: "invalid" } } },
  });
  t.after(() => f.close());

  await f.runtime.session.prompt("Prompt testing unknown nunc key");
  const last = f.runtime.session.messages.at(-1);
  assert.equal(last?.role, "assistant");
  if (configFlag) {
    assert.equal(last?.stopReason, "stop");
    assert(f.runtime.session.getActiveToolNames().includes("nunc_memory_read"));
  } else {
    assert.equal(last?.stopReason, "error");
    assert.match(last?.errorMessage ?? "", /Nunc local CONFIG/);
    assert.match(last?.errorMessage ?? "", /Unknown global settings\.json: nunc\.unknownOption/);
  }
});

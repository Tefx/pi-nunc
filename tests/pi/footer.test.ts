import type { LastMainContext } from "../../src/pi/context.js";
import type { HostSettingsBinding } from "../../src/pi/index.js";
import { test } from "node:test";
import assert from "node:assert/strict";
import { commandCompletions, compactFooter, COMMAND_USAGE, firstLine, lastMainLines } from "../../src/ui/status.js";
import { preparedSurface } from "./fixtures.js";
import { NuncUi } from "../../src/ui/index.js";
import { initTheme, ModelRegistry } from "@earendil-works/pi-coding-agent";

test("single-line status handles CR, LF, and CRLF without leaking another line", () => {
  for (const separator of ["\r", "\n", "\r\n"]) assert.equal(firstLine(`warning${separator}hidden`), "warning");
  assert.equal(firstLine("abcdef", 3), "abc…");
  const lines = lastMainLines({ scope: "last-main", observedAt: 0, sessionId: "s", leafId: null,
    model: { id: "m", provider: "p", api: "a" }, outcome: "delegate", outputCapTokens: 8192,
    layout: { unavailable: true, system: { text: "", tokens: 0 },
      tools: { count: 0, names: [], tokens: 0, unknown: false, definitions: [] },
      messages: [], messageCount: 0, blockCount: 0, packagingTokens: 0, extraInputTokens: 0,
      heuristic: { tokens: 0, unknown: false }, associations: [] } });
  assert(lines.includes("output cap 8,192"));
});

test("last-main labels advisory limits and separates additional M from occupied M", () => {
  const last: LastMainContext = { scope: "last-main", observedAt: 0, sessionId: "s", leafId: null,
    model: { id: "m", provider: "p", api: "a" }, outcome: "delegate", inputTokens: 1200, inputLimit: 1000,
    receiptBreakdown: { observedU: 900, deltaRTokens: 200, currentMTokens: 400, additionalMTokens: 100,
      retainedOldMMargin: true, oldMTokensEstimate: 300 },
    layout: { system: { text: "", tokens: 0 }, tools: { count: 0, names: [], tokens: 0, unknown: false, definitions: [] },
      messages: [], messageCount: 0, blockCount: 0, packagingTokens: 0, extraInputTokens: 0,
      heuristic: { tokens: 0, unknown: false }, associations: [] } };
  for (const enforced of [false, true, undefined]) {
    const report = lastMainLines({ ...last, ...(enforced === undefined ? {} : { inputLimitEnforced: enforced }) }).join("\n");
    assert.match(report, enforced === false ? /\/ advisory 1,000/ : /\/ enforced 1,000/);
    assert.match(report, /\+ delta R 200 \+ additional M 100 \(current M occupancy 400\)/);
    assert.doesNotMatch(report, /\+ current M/);
  }
});

test("compact footer keeps unknown, zero-budget, and over-100 honest", () => {
  const base = { warning: false, unconfirmed: false, slotCount: 8, budget: { tokens: 10, limit: 20, unknown: false } };
  assert.deepEqual(compactFooter({ ...base, unavailable: true, occupied: false }), { text: "🧠 ×", tone: "error" });
  assert.deepEqual(compactFooter({ ...base, unavailable: false, occupied: true, warning: true }), { text: "🧠 ↻8", tone: "accent" });
  assert.deepEqual(compactFooter({ ...base, unavailable: false, occupied: false, warning: true }), { text: "🧠 !8", tone: "warning" });
  assert.deepEqual(compactFooter({ ...base, unavailable: false, occupied: false, unconfirmed: true, budget: { tokens: 20, limit: 2000, unknown: false } }), { text: "🧠 !8", tone: "warning" });
  assert.deepEqual(compactFooter({ unavailable: false, occupied: false, unconfirmed: false, warning: false, slotCount: 8, budget: { tokens: 840, limit: 2000, unknown: false } }), { text: "🧠 8·42%", tone: "dim" });
  assert.deepEqual(compactFooter({ unavailable: false, occupied: false, unconfirmed: false, warning: false, slotCount: 0, budget: { tokens: 0, limit: 2000, unknown: false } }), { text: "🧠 0", tone: "dim" });
  assert.deepEqual(compactFooter({ unavailable: false, occupied: false, unconfirmed: false, warning: false, slotCount: 8, budget: { tokens: 840, limit: null, unknown: true } }), { text: "🧠 8·?", tone: "dim" });
  assert.deepEqual(compactFooter({ unavailable: false, occupied: false, unconfirmed: false, warning: false, slotCount: 8, budget: { tokens: 840, limit: 0, unknown: false } }), { text: "🧠 8", tone: "dim" });
  assert.deepEqual(compactFooter({ unavailable: false, occupied: false, unconfirmed: false, warning: false, slotCount: 8, budget: { tokens: 2840, limit: 2000, unknown: false } }), { text: "🧠 8·142%", tone: "dim" });
});

test("/nunc completes command names without shadowing flush instructions", () => {
  const details = { value: "details", label: "details", description: "Complete memory, budget, maintenance, and diagnostic report" };
  assert.deepEqual(commandCompletions("")?.map(c => c.value), ["details", "model", "compact-for", "flush"]);
  assert.deepEqual(commandCompletions("d"), [details]);
  for (const prefix of ["f", "flush"]) assert.deepEqual(commandCompletions(prefix)?.map(c => c.value), ["flush"]);
  for (const prefix of ["flush ", "flush Close this topic\nKeep the constraint"]) assert.equal(commandCompletions(prefix), null);
  assert.equal(commandCompletions("st"), null);
  assert.equal(commandCompletions("status"), null);
  assert.equal(commandCompletions("unknown"), null);
  assert.equal(commandCompletions("details "), null);
  assert.equal(COMMAND_USAGE, "Usage: /nunc [details | model [<provider/model-id[:thinking]> | session[:thinking] | default] | compact-for <provider/model-id> | flush [<instructions>]]");
  assert.deepEqual(commandCompletions("model ")?.map(c => c.value), ["model session", "model default"]);
});

test("compact footer picks the highest of six tiers, including advisories with empty memory", () => {
  const normal = { unavailable: false, occupied: false, fallback: false, unconfirmed: false, warning: false,
    slotCount: 0, budget: { tokens: 0, limit: null, unknown: true } };
  const capacity = { ...normal, capacityAdvisory: true };
  const warned = { ...capacity, warning: true };
  const fallback = { ...warned, unconfirmed: true, fallback: true };
  const occupied = { ...fallback, occupied: true };
  assert.deepEqual(compactFooter(normal), { text: "🧠 0", tone: "dim" });
  assert.deepEqual(compactFooter(capacity), { text: "🧠 !0·cap", tone: "warning" });
  assert.deepEqual(compactFooter({ ...capacity, slotCount: 8 }), { text: "🧠 !8·cap", tone: "warning" });
  assert.deepEqual(compactFooter(warned), { text: "🧠 !0", tone: "warning" });
  assert.deepEqual(compactFooter({ ...capacity, unconfirmed: true }), { text: "🧠 !0", tone: "warning" });
  assert.deepEqual(compactFooter(fallback), { text: "🧠 !0·roll", tone: "warning" });
  assert.deepEqual(compactFooter(occupied), { text: "🧠 ↻0", tone: "accent" });
  assert.deepEqual(compactFooter({ ...occupied, unavailable: true }), { text: "🧠 ×", tone: "error" });
});

test("real model-scoped configuration notes stay in diagnostics without lighting the footer", async t => {
  initTheme();
  const notes: string[] = [];
  const { f, ctx } = await preparedSurface(t, { config: { memory: { hardMaxTokens: 2000 }, extraction: { outputTokens: 54000 } },
    bus: bus => bus.on("nunc:diagnostic", value => notes.push((value as { message: string }).message)) });
  const dense = { ...f.faux.getModel(), id: "dense-output", maxTokens: 54000 };
  new ModelRegistry(f.modelRuntime).registerProvider({ ...f.faux.provider, getModels: () => [dense] });
  // The deliberately large extraction reserve is for this note test, not a trigger deficit.
  f.settings.applyOverrides({ compaction: { enabled: false, reserveTokens: 56000, keepRecentTokens: 1 } });
  const session = f.runtime.session;
  await session.setModel(dense);
  notes.length = 0;
  let status: string | undefined;
  await session.bindExtensions({ mode: "tui", uiContext: { ...ctx().ui, notify() {}, setStatus(_key, text) { status = text; } } });
  assert.equal(status, ctx().ui.theme.fg("dim", "🧠 0"));
  assert.equal(notes.length, 3);
  assert(notes.some(note => note.includes("memory.hardMaxTokens")));
  assert(notes.some(note => note.includes("extraction.outputTokens=")));
  assert(notes.some(note => note.includes("Oversized catalog output caps")));
  await session.prompt("/nunc details");
  const report = notes.at(-1)!;
  assert.match(report, /Current warning: none/);
  assert.match(report, /Recent diagnostics\n(?:  warning: .*\n){3}/);
});

test("hot footer uses health without reading memory or building a Context layout; notes do not latch", async t => {
  initTheme();
  const h = await preparedSurface(t, { config: { memory: { hardMaxTokens: 2000 } } });
  const memory = h.memory(), context = h.context(), ctx = h.ctx();
  let status: string | undefined;
  let reads = 0;
  const host = { ...ctx, hasUI: true, ui: { ...ctx.ui, setStatus(_key: string, text: string | undefined) { status = text; } } };
  const ui = new NuncUi({ memory: { ...memory, read(ctx) { reads++; return memory.read(ctx); },
    beginFreeze: () => true, endFreeze: () => true, noteForeignFailure: () => false },
    context: { ...context, read() { assert.fail("footer cannot build an inspection layout"); } }, supported() {},
  });
  ui.attach(host);
  const normal = status;
  assert.match(normal ?? "", /🧠 0/);
  assert.equal(reads, 1);
  ui.noteDiagnostic("warning", "Model-scoped configuration note");
  h.f.seed();
  ui.paintFooter(host);
  assert.equal(status, normal);
  assert.equal(reads, 1, "ordinary history growth must not rebuild the memory projection just to paint");
  assert.equal(ui.recentDiagnostics().length, 1);
});

test("message-end and admission paints do not clone config or the physical extraction model", async t => {
  initTheme();
  const { f, ctx, pi } = await preparedSurface(t, { configFlag: false });
  const session = f.runtime.session;
  const route = { model: "nunc-pi-fixture/large", models: ["session"], memory: { targetTokens: 2000 } };
  const bind: HostSettingsBinding = install => install({ readSettings: () => ({
    compaction: f.settings.getCompactionSettings(), blockImages: false, nunc: route,
  }) });
  pi().events.emit("nunc:host-settings", bind);
  const paints = { messageEnd: 0, admission: 0 };
  const paintStack = () => new Error().stack ?? "";
  await session.bindExtensions({ mode: "tui", uiContext: { ...ctx().ui, setStatus(key) {
    const stack = paintStack();
    if (key !== "nunc" || !stack.includes("NuncUi.paintFooter") || stack.includes("NuncUi.refresh")) return;
    if (stack.includes("Admission.observe")) paints.admission++;
    else paints.messageEnd++;
  } } });
  const clone = globalThis.structuredClone;
  const manager = session.sessionManager;
  const build = manager.buildContextEntries.bind(manager);
  let clones = 0, layoutInputs = 0;
  // The full turn still clones for unrelated host, admission, and refresh work.
  const cloneSpy = t.mock.method(globalThis, "structuredClone", <T>(value: T, options?: StructuredSerializeOptions) => {
    if (paintStack().includes("NuncUi.paintFooter")) clones++;
    return clone(value, options);
  });
  const buildSpy = t.mock.method(manager, "buildContextEntries", () => {
    if (paintStack().includes("NuncUi.paintFooter")) layoutInputs++;
    return build();
  });
  const stackLimit = Error.stackTraceLimit;
  Error.stackTraceLimit = 40;
  try { await session.prompt("Paint the footer for an ordinary turn"); }
  finally { Error.stackTraceLimit = stackLimit; cloneSpy.mock.restore(); buildSpy.mock.restore(); }
  assert(paints.messageEnd > 0 && paints.admission > 0, JSON.stringify(paints));
  assert.equal(layoutInputs, 0);
  assert.equal(clones, 0);
});

test("model completion annotates physical candidates without reordering or hiding unknown budgets", async t => {
  const { f, ctx } = await preparedSurface(t);
  const large = f.faux.getModel();
  const small = f.faux.getModel("small");
  assert(small);
  const invalid = { ...small, id: "bad-budget", maxTokens: 1024 };
  const config = { models: ["session:low", `${small.provider}/${small.id}`, `${large.provider}/missing`, `${invalid.provider}/${invalid.id}`],
    extraction: { outputTokens: 2000 }, budget: { safetyTokens: 1000 } };
  const options = { ctx: ctx(), config };
  const catalog = [large, small, invalid];
  const baseline = commandCompletions("model ", catalog, options)!;
  assert.deepEqual(baseline.map(item => item.label), [...config.models, "session", "default"]);
  const atLimit = { ...options, staticTriggerBaseline: 42000 };
  assert.deepEqual(commandCompletions("model ", catalog, atLimit), baseline, "equality is not an inversion");
  const overSmall = commandCompletions("model ", catalog, { ...atLimit, extraExtractionInputTokens: 1 });
  assert.deepEqual(overSmall, baseline.map((item, index) => index === 1 ? { ...item, description: `below trigger · ${item.description}` } : item));
  const overBoth = commandCompletions("model ", catalog, { ...atLimit, staticTriggerBaseline: 57001 });
  assert.deepEqual(overBoth, baseline.map((item, index) => [0, 1, 4].includes(index) ? { ...item, description: `below trigger · ${item.description}` } : item));
  const fallback = commandCompletions("model small", catalog, { ...atLimit, config: { ...config, models: [] }, extraExtractionInputTokens: 1 });
  assert.equal(fallback?.find(item => item.label === config.models[1])?.description, overSmall?.[1]?.description);
});

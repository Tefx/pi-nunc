import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fauxAssistantMessage, fauxToolCall, getCurrentSystemPrompt, normalizeContext, type Api, type Context, type Provider } from "@earendil-works/pi-ai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { convertToLlm, InteractiveMode, SessionManager, type EventBus, type SessionBeforeCompactResult } from "@earendil-works/pi-coding-agent";
import type { Terminal } from "@earendil-works/pi-tui";
import { answer, sourceRecords } from "../engine/fixtures.js";
import { carrierIndexIn, MAINTENANCE_CALIBRATION_TYPE, MANUAL_MEMORY_TYPE, project } from "../../src/pi/projection.js";
import { jsonView } from "../../src/pi/payload.js";
import { COMMAND_USAGE, commandCompletions } from "../../src/ui/index.js";
import { buildContextNodes } from "../../src/ui/context-tree.js";
import { fixture, memoryPatch, preparedSurface } from "./fixtures.js";

type Fixture = Awaited<ReturnType<typeof fixture>>;
function diagnostics() {
  const reports: { level: string; message: string }[] = [];
  return { reports, bus: (bus: EventBus) => bus.on("nunc:diagnostic", value => {
    reports.push(value as typeof reports[number]);
  }) };
}
const toolBody = "Flush tracer: port 7443 remains required.";
const retiredPrompt = "Flush-only historical sentinel";
const nextPrompt = "Begin an unrelated topic.";
const custom = "Cooperative next-turn context.";
function seed(f: Fixture, body = toolBody) {
  const { sessionManager: m, agent } = f.runtime.session;
  const model = f.faux.getModel();
  m.appendMessage({ role: "user", content: "Set up the project.", timestamp: 1 });
  m.appendMessage({ ...answer({}, model), content: [{ type: "text", text: "Setup complete." }] });
  const user = m.appendMessage({ role: "user", content: retiredPrompt, timestamp: 2 });
  m.appendMessage({ ...answer({}, model), stopReason: "toolUse", content: [{ type: "toolCall", id: "read-config", name: "read", arguments: {} }] });
  const tool = m.appendMessage({ role: "toolResult", toolCallId: "read-config", toolName: "read", isError: false,
    content: [{ type: "text", text: body }], timestamp: 3 });
  m.appendMessage({ ...answer({}, model), content: [{ type: "text", text: "Milestone done; integration is paused." }] });
  agent.state.messages = m.buildSessionContext().messages;
  return { user, tool, leaf: seedMemory(f) };
}
function seedMemory(f: Fixture) {
  return f.runtime.session.sessionManager.appendCustomEntry(MANUAL_MEMORY_TYPE, { nunc: { version: 1, nextId: 5, slots: [
    { id: "s1", text: "Always preserve compatibility with existing clients." },
    { id: "s2", text: "Integration is paused pending scheduled verification." },
    { id: "s3", text: "Completed the first connectivity iteration." },
    { id: "s4", text: "Completed the second connectivity iteration; the service listens on port 7443." },
  ] } });
}
async function deliverTracerTurn(f: Fixture) {
  const { session } = f.runtime;
  await writeFile(join(f.cwd, "service.txt"), toolBody);
  let requests = 0;
  f.respond(() => ++requests === 1
    ? fauxAssistantMessage(fauxToolCall("read", { path: "service.txt" }, { id: "flush-tracer-read" }), { stopReason: "toolUse" })
    : fauxAssistantMessage("Milestone done; integration is paused."));
  await session.prompt(retiredPrompt);
  assert.equal(requests, 2);
  const branch = session.sessionManager.getBranch();
  const user = branch.find(e => e.type === "message" && e.message.role === "user");
  const tool = branch.find(e => e.type === "message" && e.message.role === "toolResult" && e.message.toolName === "read");
  assert(user && tool && tool.type === "message" && tool.message.role === "toolResult" && !tool.message.isError);
  assert.deepEqual(tool.message.content, [{ type: "text", text: toolBody }]);
  return { user: user.id, tool: tool.id, leaf: seedMemory(f) };
}
function checkpoints(f: Fixture) {
  return f.runtime.session.sessionManager.getBranch().filter(e => e.type === "compaction");
}
function assertSaved(f: Fixture, leaf: string | null, immediate = true) {
  const m = f.runtime.session.sessionManager;
  const saved = checkpoints(f);
  assert.equal(saved.length, 1);
  const [checkpoint] = saved;
  assert(checkpoint);
  assert.equal(checkpoint.parentId, leaf);
  assert.equal(checkpoint.firstKeptEntryId, checkpoint.id);
  const disk = SessionManager.open(m.getSessionFile()!, f.sessionDir);
  assert.deepEqual(disk.getEntry(checkpoint.id), JSON.parse(JSON.stringify(checkpoint)));
  if (immediate) assert.deepEqual(m.buildContextEntries().map(e => e.id), [checkpoint.id]);
  else assert.equal(m.buildContextEntries()[0]?.id, checkpoint.id);
  const { memory, active, cleanup, mechanicalFallback } = project(m.buildContextEntries());
  assert.deepEqual(active, []);
  assert.deepEqual(cleanup, []);
  assert.equal(mechanicalFallback, undefined);
  assert(!Object.hasOwn(checkpoint.details as object, "maintenanceCalibration"));
  return { checkpoint, memory };
}

for (const mode of ["bare", "multiline", "no memory tools"] as const) test(`flush ${mode} commits a self-retaining checkpoint`, async t => {
  const { reports, bus } = diagnostics();
  const toolsEnabled = mode !== "no memory tools";
  const trace = mode === "multiline";
  const captured = await preparedSurface(t, { bus, configFlag: toolsEnabled, diskSettings: true,
    config: { policyFile: "preferences.md", ...(trace ? { budget: { extraExtractionInputTokens: 26700 } } : {}) },
    globalSettings: { nunc: { memoryTools: toolsEnabled } } });
  const { f } = captured;
  await writeFile(join(dirname(f.configFile), "preferences.md"), "Prefer terse rollout notes.");
  const { leaf, user, tool } = trace ? await deliverTracerTurn(f) : seed(f);
  const { session } = f.runtime;
  const screen = trace ? await openInteractive(t, f) : undefined;
  if (screen) assert((await screen.repaint()).includes(retiredPrompt));
  const preFlushCalls = f.calls.length;
  const sourceIds = project(session.sessionManager.buildContextEntries()).active.map(e => e.entryId);
  const instructions = "Consolidate completed iterations.\nPreserve the enduring compatibility constraint.";
  f.respond(context => {
    const prompt = getCurrentSystemPrompt(context.messages);
    assert.match(prompt, /## Explicit topic-boundary flush/);
    assert.match(prompt, /K is empty and nunc_memory_read may be disabled/);
    assert(!prompt.includes("nunc-command:"));
    assert.deepEqual(sourceRecords(context).map(({ region, entryId }) => [region, entryId]), sourceIds.map(id => ["B", id]));
    assert(sourceRecords(context).some(record => record.entryId === tool));
    if (mode === "multiline") assert(prompt.includes(`Prefer terse rollout notes.\nAdditional user maintenance preferences:\n${instructions}`));
    else assert(!prompt.includes("Additional user maintenance preferences:"));
    return fauxAssistantMessage(JSON.stringify({ add: [], update: [
      { id: "s2", text: "Integration is paused pending verification and must use service port 7443." },
      { id: "s3", text: "Both connectivity iterations completed." },
    ], remove: ["s4"], priority: ["s1", "s2", "s3"], required: ["s1", "s2"] }));
  });
  await session.prompt(trace ? `/nunc flush ${instructions}` : "/nunc flush");
  assert.equal(f.calls.length, preFlushCalls + 1);
  const result = f.events.at(-1)?.result;
  assert(result?.ok, JSON.stringify(reports));
  assert.equal(result.observations.retention, "none");
  assert.equal(result.observations.accounting?.suggestedReserveTokens, undefined);
  assert.equal(result.candidate.firstKeptEntryId, null);
  const { checkpoint, memory } = assertSaved(f, leaf);
  assert.deepEqual(memory.slots.map(s => s.text), ["Always preserve compatibility with existing clients.",
    "Integration is paused pending verification and must use service port 7443.", "Both connectivity iterations completed."]);
  const report = reports.filter(r => r.level === "info" && r.message.startsWith("Saved flush:"));
  const a = result.observations.accounting!;
  assert.deepEqual(report.map(r => r.message), [`Saved flush: 3 slots, ${result.candidate.retiredEntryIds.length} retired entries, main planning estimate ${a.mainBeforeTokens} -> ${a.mainAfterTokens} tokens.`]);
  const ctx = captured.ctx();
  const surface = captured.context();
  const view = surface.read(ctx);
  const last = view.lastMaintenance;
  assert.equal(last?.native, "saved");
  assert.equal(last.retention, "none");
  assert.equal(last.compactionEntryId, checkpoint.id);
  assert.deepEqual(last.cut, { firstKeptEntryId: null, retiredEntryIds: sourceIds, keptEntryIds: [] });
  assert.deepEqual(last.after, { memory, keptEntryIds: [] });
  if (!toolsEnabled) assert(!f.runtime.services.resourceLoader.getExtensions().extensions.some(e => e.tools.has("nunc_memory_read")));
  if (!screen) return;

  const painted = await screen.repaint();
  assert(painted.includes(report[0]!.message), "TUI renders the summary after clearing the transcript");
  assert(!painted.includes(retiredPrompt), "old chat does not survive the native clear");
  assert.equal(a.normalHeadroomSufficient, false, "a real flush deficit would otherwise leak into rolling advice");
  assert.equal(view.current.budget.staticTriggerBudgetDeficit, undefined, "static rolling inputs fit");
  assert.equal(surface.readHealth!(ctx, captured.memory().read(ctx)).headroomAdvisory, undefined);
  await session.prompt("/nunc details");
  const nodes = buildContextNodes(view);
  const cut = `B ${sourceIds.length} · K 0 · firstKept none`;
  for (const rendered of [reports.at(-1)!.message, nodes.get("scope:last-maintenance")!.preview]) {
    assert(rendered.includes(cut), rendered);
    assert.match(rendered, /Input estimate: full .* → selected/);
    assert.match(rendered, /Candidate post-compaction runway/);
    assert.doesNotMatch(rendered, /Normal-trigger headroom|reserveTokens|firstKept null/);
  }
  for (const id of ["maint:cut", "maint:candidate"]) assert(nodes.get(id)?.preview.includes(cut));
  assert.equal(nodes.get("maint:after")?.preview, "native saved · kept 0");
  const outside = session.sessionManager;
  outside.branch(outside.getEntry(user)!.parentId!);
  const other = outside.appendMessage({ role: "user", content: `${retiredPrompt}: sibling`, timestamp: 4 });
  outside.branch(checkpoint.id);
  let requests = 0;
  f.respond(() => ++requests === 1
    ? fauxAssistantMessage(fauxToolCall("nunc_memory_read", { query: retiredPrompt, entryIds: [user, other],
      originals: [{ entryId: tool, messageIndex: 0 }] }, { id: "read-flush" }), { stopReason: "toolUse" })
    : fauxAssistantMessage("Recovery complete."));
  const beforeNext = f.calls.length;
  await session.prompt(nextPrompt);
  assert.equal(requests, 2);
  assert.equal(surface.read(ctx).lastMaintenance?.firstMainInput, undefined, "a retain-none save never arms a rolling observation");
  const next = f.calls[beforeNext]!.messages.filter(m => m.role !== "system");
  assert.deepEqual(next.map(m => m.role), ["user", "user"]);
  assert.equal(JSON.stringify(next[0]?.content).includes(nextPrompt), true);
  assert.equal(JSON.stringify(next[1]?.content).includes(memory.slots[0]!.text), true);
  assert(!JSON.stringify(next).includes(retiredPrompt) && !JSON.stringify(next).includes(toolBody));
  const recovered = f.calls[beforeNext + 1]!.messages.find(m => m.role === "toolResult" && m.toolCallId === "read-flush");
  assert(recovered?.role === "toolResult" && !recovered.isError);
  const details = JSON.parse(recovered.content[0]!.type === "text" ? recovered.content[0]!.text : "") as {
    history: { matches: { entryId: string; snippet: string }[];
      entries: { entryId: string; messages: { text: string }[]; truncated: boolean; error?: string }[] };
    originals: { text?: string }[];
  };
  assert.deepEqual(details.history.matches.map(m => [m.entryId, m.snippet]), [[user, retiredPrompt]]);
  const [retired, outsidePath] = details.history.entries;
  assert.equal(retired?.entryId, user);
  assert.equal(retired.messages[0]?.text, retiredPrompt);
  assert.equal(retired.truncated, false);
  assert.equal(outsidePath?.entryId, other);
  assert.deepEqual(outsidePath.messages, []);
  assert.match(outsidePath.error ?? "", /unavailable in selected branch/);
  assert.equal(details.originals[0]?.text, toolBody);
});

test("bash-only and misspelled flush commands never reach Role B or mutate the session", async t => {
  const { reports, bus } = diagnostics();
  const { f, context, ctx } = await preparedSurface(t, { bus });
  const session = f.runtime.session;
  session.recordBashResult("printf fixture", { output: "fixture", exitCode: 0, cancelled: false, truncated: false });
  const before = session.sessionManager.getEntries(), last = context().read(ctx()).lastMaintenance;
  assert(session.sessionFile && !existsSync(session.sessionFile));
  assert(before.some(e => e.type === "message" && e.message.role === "bashExecution"));
  await session.prompt("/nunc flush");
  assert.match(reports.at(-1)!.message, /^INPUT: .*materialized/);
  assert.deepEqual(commandCompletions(" ")?.map(item => item.value), ["details", "model", "compact-for", "flush"]);
  assert.equal(commandCompletions("flu")?.[0]?.value, "flush");
  for (const prefix of ["flush ", "flush free-form instructions", "flushed"]) assert.equal(commandCompletions(prefix), null);
  assert.match(COMMAND_USAGE, /\| flush \[<instructions>\]\]$/);
  await session.prompt("/nunc flushed not a flush");
  assert.equal(reports.at(-1)!.message, COMMAND_USAGE);
  assert.equal(f.calls.length, 0);
  assert.equal(f.events.length, 0);
  assert.deepEqual(session.sessionManager.getEntries(), before);
  assert.equal(context().read(ctx()).lastMaintenance, last);
  assert(!existsSync(session.sessionFile));
});

test("an in-memory conversation without its session file fails preflight without extraction", async t => {
  const { reports, bus } = diagnostics();
  const { f, context, ctx } = await preparedSurface(t, { bus });
  seed(f);
  const { session } = f.runtime;
  const file = session.sessionFile!;
  const before = session.sessionManager.getEntries();
  await rename(file, `${file}.moved`);
  try {
    await session.prompt("/nunc flush");
    assert.match(reports.at(-1)!.message, /^CONFIG: .*existing session file/);
    assert.equal(context().read(ctx()).lastMaintenance, undefined);
    assert.equal(f.calls.length, 0);
    assert.deepEqual(session.sessionManager.getEntries(), before);
    assert(!existsSync(file));
  } finally { await rename(`${file}.moved`, file); }
});

for (const keepRecent of [1, 22222]) test(`host pre-hook rejection preserves the error at effective keepRecentTokens=${keepRecent}`, async t => {
  const { reports, bus } = diagnostics();
  const { f, context, ctx } = await preparedSurface(t, { bus });
  f.settings.applyOverrides({ compaction: { enabled: false, reserveTokens: 36000, keepRecentTokens: 9999,
    modelOverrides: { "nunc-pi-fixture/large": { keepRecentTokens: keepRecent } } } });
  const { session } = f.runtime;
  session.sessionManager.appendMessage({ role: "user", content: "A single pre-hook unit.", timestamp: 1 });
  await session.prompt("/nunc flush");
  const message = reports.at(-1)!.message;
  assert(message.startsWith("Nothing to compact (session too small)"));
  if (keepRecent === 1) assert.equal(message, "Nothing to compact (session too small)");
  else assert.match(message, /effective keepRecentTokens: 22222.*effective keepRecentTokens: 1 in settings.json/);
  assert.equal(context().read(ctx()).lastMaintenance, undefined);
  assert.equal(f.calls.length, 0);
});

test("flush preserves the prior save on native rejection and applies cleanup changes on hook entry", async t => {
  const { reports, bus } = diagnostics();
  const { f, ctx, context } = await preparedSurface(t, { bus, diskSettings: true,
    globalSettings: { nunc: { toolResultCleanup: true } } });
  const { session } = f.runtime;
  const surface = context();
  const command = "/nunc flush";
  seed(f);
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
  assert.equal(reports.at(-1)?.message, "Already compacted");
  assert.deepEqual(surface.read(ctx()).lastMaintenance, saved);
  assert.deepEqual(await readFile(file), bytes);
  assert.equal(f.calls.length, 1);
  assert.equal(f.events.length, 1);

  for (const enabled of [false, true]) {
    if (enabled) await setCleanup(true);
    const { tool, leaf } = seed(f);
    // Flush has no K. An unsolicited edit exposes the actual engine setting
    // even though neither setting can apply a cleanup edit in this mode.
    f.respond(() => fauxAssistantMessage(JSON.stringify({ add: [], remove: [], priority: ["s1", "s2", "s3", "s4"], required: [],
      toolResultEdits: [{ entryId: tool, messageIndex: 0, action: "omit" }] })));
    await session.prompt(command);
    const count = enabled ? 3 : 2;
    assert.equal(f.calls.length, count);
    assert.equal(f.events.length, count);
    const result = f.events.at(-1)?.result;
    assert(result?.ok, JSON.stringify(reports));
    assert.deepEqual(result.candidate.toolResultCleanup?.applied, []);
    assert.equal(result.candidate.toolResultCleanup?.skipped[0]?.reason, enabled ? "m_unchanged" : "not_in_candidate_scope");
    const checkpoint = checkpoints(f).at(-1);
    assert(checkpoint);
    assert.equal(checkpoint.parentId, leaf);
    assert.equal(checkpoint.firstKeptEntryId, checkpoint.id);
    assert.equal(SessionManager.open(file, f.sessionDir).getLeafId(), checkpoint.id);
    const last = surface.read(ctx()).lastMaintenance;
    assert.equal(last?.native, "saved");
    assert.equal(last.compactionEntryId, checkpoint.id);
    assert.notEqual(last.compactionEntryId, saved.compactionEntryId);
    assert.match(reports.at(-1)!.message, /^Saved flush:/);
  }
});

test("earlier hook drift is cancelled before claiming the one-shot invocation", async t => {
  const { reports, bus } = diagnostics();
  const { f, context, ctx } = await preparedSurface(t, { bus });
  const { session } = f.runtime;
  seed(f);
  // compaction_start fires synchronously after command arming but before native hook dispatch.
  const off = session.subscribe(event => {
    if (event.type === "compaction_start") session.sessionManager.appendCustomEntry("competing-writer", { during: "preparation" });
  });
  t.after(off);
  await session.prompt("/nunc flush");
  assert.match(reports.at(-1)!.message, /^CANCELLED: .*before Nunc could claim/);
  assert.equal(context().read(ctx()).lastMaintenance, undefined);
  assert.equal(f.calls.length, 0);
  assert.deepEqual(checkpoints(f), []);
  off();
  f.respond(memoryPatch);
  await session.compact();
  assert.equal(f.calls.length, 1);
  assert.equal(f.events[0]?.result.observations.retention, "rolling");
});

test("replaying a consumed command marker cannot start rolling maintenance", async t => {
  const { reports, bus } = diagnostics();
  let marker: string | undefined;
  const { f, context, ctx } = await preparedSurface(t, { bus, publicFactory: true, extras: [{ name: "observe-command-marker", factory(pi) {
    pi.on("session_before_compact", event => { marker = event.customInstructions; });
  } }] });
  seed(f);
  f.respond(memoryPatch);
  const { session } = f.runtime;
  await session.prompt("/nunc flush");
  const saved = context().read(ctx()).lastMaintenance;
  assert.equal(saved?.native, "saved");
  assert(marker);
  seed(f); // New conversation makes native preparation possible again.
  const before = session.sessionManager.getEntries();
  await assert.rejects(session.compact(marker), /Compaction cancelled/);
  assert.match(reports.at(-1)!.message, /^CANCELLED: No active invocation/);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(session.sessionManager.getEntries(), before);
  assert.deepEqual(context().read(ctx()).lastMaintenance, saved);
});

for (const code of ["CONFIG", "CAPACITY", "RESPONSE"] as const) test(`claimed flush reports ${code}, not Pi's generic cancellation`, async t => {
  const { reports, bus } = diagnostics();
  const { f, ctx, context } = await preparedSurface(t, { bus, config: code === "CONFIG" ? { policyFile: "missing.md" }
    : code === "CAPACITY" ? { memory: { hardMaxTokens: 1 } } : {} });
  seed(f);
  f.respond(() => fauxAssistantMessage(code === "RESPONSE" ? "This is not a patch"
    : JSON.stringify({ add: [], remove: [], priority: ["s1", "s2", "s3", "s4"], required: ["s1"] })));
  await f.runtime.session.prompt("/nunc flush");
  assert.match(reports.at(-1)!.message, new RegExp(`^${code}: `));
  assert(!reports.some(r => r.message === "Compaction cancelled"));
  const last = context().read(ctx()).lastMaintenance;
  assert.equal(last?.native, "failed");
  assert.equal(last?.code, code);
  assert.equal(last?.retention, "none");
  assert.equal(last?.after, undefined);
  if (code === "CONFIG") assert.equal(last?.cut, undefined);
  if (code === "RESPONSE") assert.equal(last?.cut?.firstKeptEntryId, null);
  assert.deepEqual(checkpoints(f), []);
  if (code === "CONFIG") assert.equal(f.calls.length, 0);
  else {
    const result = f.events.at(-1)?.result;
    assert(result && !result.ok);
    assert.equal(result.code, code);
    assert.equal(result.observations.retention, "none");
  }
});

const refusal = () => fauxAssistantMessage("", { stopReason: "error",
  errorMessage: "400 INVALID_ARGUMENT: The input token count exceeds the maximum number of tokens allowed 60000." });
for (const toolResults of ["auto", "full"] as const) test(`flush honors Role B toolResults: ${toolResults}`, async t => {
  const f = await fixture({ config: { extraction: { toolResults } } });
  t.after(() => f.close());
  const { tool, leaf } = seed(f, "tool head " + "source body ".repeat(800) + " tool tail");
  f.respond(memoryPatch);
  await f.runtime.session.prompt("/nunc flush");
  const result = f.events.at(-1)?.result;
  assert(result?.ok);
  assert.equal(f.calls.length, 1);
  assert.equal(result.observations.omissions.some(o => o.entryId === tool), toolResults === "auto");
  assertSaved(f, leaf);
});

test("flush records a bound refusal once and rejects a matching full retry without dispatch", async t => {
  const f = await fixture({ config: { extraction: { toolResults: "full" } } });
  t.after(() => f.close());
  seed(f);
  const { session } = f.runtime;
  f.respond(refusal);
  await session.prompt("/nunc flush");
  const first = f.events.at(-1)?.result;
  assert(first && !first.ok && first.observations.providerOverflow?.mode === "full");
  const leaf = session.sessionManager.getLeafId();
  const stored = session.sessionManager.getEntry(leaf!);
  assert(stored?.type === "custom" && stored.customType === MAINTENANCE_CALIBRATION_TYPE);
  await session.prompt("/nunc flush");
  const second = f.events.at(-1)?.result;
  assert(second && !second.ok);
  assert.equal(second.code, "CAPACITY");
  assert.equal(f.calls.length, 1);
  assert.equal(session.sessionManager.getLeafId(), leaf);
});

for (const mode of ["candidate", "refusal", "append fault"] as const) test(`flush ${mode} settles without a stale or false checkpoint`, async t => {
  const { reports, bus } = diagnostics();
  const { f, ctx, context, memory } = await preparedSurface(t, { bus });
  const { session } = f.runtime;
  const m = session.sessionManager;
  seed(f);
  const before = m.getEntries();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.after(() => release.resolve());
  f.respond(async context => {
    entered.resolve(); await release.promise;
    return mode === "candidate" ? memoryPatch(context) : refusal();
  });
  const pending = session.prompt("/nunc flush");
  await Promise.race([entered.promise, pending]);
  assert.equal(f.calls.length, 1);
  const file = session.sessionFile!;
  if (mode === "append fault") await chmod(file, 0o400);
  else m.appendCustomEntry("competing-writer", { during: "extraction" });
  const afterWriter = m.getEntries();
  try { release.resolve(); await pending; } finally { if (mode === "append fault") await chmod(file, 0o600); }
  assert.match(reports.at(-1)!.message, mode === "candidate" ? /^CANCELLED: .*candidate discarded/ : /^(?:RESPONSE|CAPACITY): .*input token count/);
  assert.deepEqual(m.getEntries(), afterWriter);
  if (mode === "append fault") {
    const result = f.events.at(-1)?.result;
    assert(result && !result.ok && result.observations.providerOverflow, "the failed append had evidence to write");
    assert(SessionManager.open(file, f.sessionDir).getEntries().every(e => e.type !== "custom" || e.customType !== MAINTENANCE_CALIBRATION_TYPE));
  }
  assert.equal(memory().read(ctx()).status.occupied, false);
  assert.deepEqual(m.getEntries().slice(0, before.length), before);
  assert.equal(context().read(ctx()).lastMaintenance?.native, "failed");
  assert.deepEqual(checkpoints(f), []);
});

test("native persistence failure after handoff releases the freeze without confirming a save", async t => {
  const { reports, bus } = diagnostics();
  let file: string | undefined;
  const { f, ctx, context, memory } = await preparedSurface(t, { bus, publicFactory: true, extras: [{ name: "readonly-at-handoff", factory(pi) {
    pi.on("session_before_compact", async () => { if (file) await chmod(file, 0o400); });
  } }] });
  const { leaf } = seed(f);
  f.respond(memoryPatch);
  let failed = 0;
  const off = f.runtime.session.subscribe(event => {
    if (event.type === "compaction_end" && !event.result && event.errorMessage) failed++;
  });
  t.after(off);
  file = f.runtime.session.sessionFile!;
  try { await f.runtime.session.prompt("/nunc flush"); } finally { await chmod(file, 0o600); }
  assert.equal(failed, 1);
  assert.match(reports.at(-1)!.message, /^PersistenceOrOwnershipUnconfirmed: Native compaction failed/);
  assert(!reports.some(r => r.message.startsWith("Saved flush:")));
  assert.equal(context().read(ctx()).lastMaintenance?.native, "failed");
  assert.equal(memory().read(ctx()).status.occupied, false);
  assert.deepEqual(checkpoints(f), []);
  assert.equal(SessionManager.open(file, f.sessionDir).getLeafId(), leaf);
});

async function openInteractive(t: { after: (fn: () => void) => void }, f: Fixture) {
  const terminalWrites: string[] = [];
  let resize = () => {};
  let columns = 180;
  const terminal: Terminal = {
    start(_input, onResize) { resize = onResize; }, stop() {}, async drainInput() {}, write(data) { terminalWrites.push(data); },
    get columns() { return columns; }, rows: 72, kittyProtocolActive: false,
    moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {}, clearFromCursor() {}, clearScreen() {}, setTitle() {}, setProgress() {}, setProgramStatus() {},
  };
  const tui = new InteractiveMode(f.runtime, { terminal, tuiMode: "fullscreen" });
  t.after(() => tui.stop());
  await tui.init();
  return { async repaint() {
    terminalWrites.length = 0;
    columns = columns === 180 ? 179 : 180;
    resize(); // A width change forces stock TUI to repaint the whole visible frame.
    for (let i = 0; i < 20 && terminalWrites.length === 0; i++) await delay(10);
    return terminalWrites.join("");
  } };
}

for (const mode of ["later writer", "replacement", "observer throws"] as const) test(`native compaction settlement: ${mode}`, async t => {
  const { reports, bus } = diagnostics();
  let laterHook: (() => SessionBeforeCompactResult | void) | undefined;
  const { f, ctx, context } = await preparedSurface(t, { bus, publicFactory: true, extras: [{ name: "later-hook", factory(pi) {
    pi.on("session_before_compact", () => laterHook?.());
  } }] });
  const { leaf, user } = seed(f);
  const { session } = f.runtime;
  f.respond(memoryPatch);
  let ended = 0;
  const off = session.subscribe(event => {
    if (event.type !== "compaction_end" || !event.result) return;
    ended++;
    assert.equal(event.result.firstKeptEntryId, mode === "replacement" ? user : null);
    assert(!reports.some(r => r.message.startsWith("Saved flush:") || r.message.startsWith("PersistenceOrOwnershipUnconfirmed:")));
    if (mode === "observer throws") throw new Error("fixture observer rejected the native result");
  });
  t.after(off);
  const screen = await openInteractive(t, f);
  assert((await screen.repaint()).includes(retiredPrompt), "stock TUI initially renders the old chat");
  if (mode === "later writer") laterHook = () => { session.sessionManager.appendCustomEntry("competing-writer", { during: "handoff" }); };
  if (mode === "replacement") laterHook = () => ({ compaction: { summary: "Replacement checkpoint", firstKeptEntryId: user, tokensBefore: 100 } });
  await session.prompt("/nunc flush");
  assert.equal(ended, 1);
  const saved = reports.filter(r => r.level === "info" && r.message.startsWith("Saved flush:"));
  if (mode !== "observer throws") {
    const checkpoint = checkpoints(f)[0];
    assert(checkpoint);
    assert.equal(saved.length, 0);
    assert.equal(context().read(ctx()).lastMaintenance?.native, "failed");
    assert.equal(context().read(ctx()).lastMaintenance?.after, undefined);
    const frame = await screen.repaint();
    assert(frame.includes("PersistenceOrOwnershipUnconfirmed:"), frame);
    if (mode === "later writer") {
      assert.notEqual(checkpoint.parentId, leaf);
      assert.equal(checkpoint.firstKeptEntryId, checkpoint.id);
      assert.match(reports.at(-1)!.message, /^PersistenceOrOwnershipUnconfirmed: .*parent changed.*already/);
      assert(!frame.includes(retiredPrompt), "the interfered flush already cleared the old transcript");
    } else {
      assert.equal(checkpoint.parentId, leaf);
      assert.equal(checkpoint.firstKeptEntryId, user);
      assert.equal(checkpoint.summary, "Replacement checkpoint");
      assert.match(reports.at(-1)!.message, /^PersistenceOrOwnershipUnconfirmed: .*did not match/);
      assert(frame.includes(retiredPrompt), "the replacement boundary retains the topic");
    }
  } else {
    assertSaved(f, leaf);
    assert.equal(saved.length, 1);
    assert.equal(context().read(ctx()).lastMaintenance?.native, "saved");
    const warning = reports.find(r => r.message.startsWith("Post-save observer warning:"));
    assert.match(warning?.message ?? "", /signal|fixture observer rejected/);
  }
});

async function serialize<A extends Api>(provider: Provider<A>, context: Context) {
  let wire: unknown;
  const model = provider.getModels()[0];
  assert(model);
  const stop = "Offline serializer fixture stop";
  const response = await provider.streamSimple(model, normalizeContext(context), { apiKey: "offline-fixture-key", maxTokens: 128, onPayload: payload => {
    wire = jsonView(payload);
    throw new Error(stop);
  } }).result();
  assert(response.errorMessage?.includes(stop), response.errorMessage ?? "Serializer did not stop at the payload seam");
  assert(wire);
  return wire;
}
const texts = (input: unknown) => JSON.stringify(input);
for (const cooperative of [false, true]) test(`post-flush next-turn projection and native serializers, cooperative=${cooperative}`, async t => {
  let carrierIndex: number | undefined;
  let summaryPresent: boolean | undefined;
  const { f } = await preparedSurface(t, { publicFactory: true, extras: [{ name: "observe-next-context", factory(pi) {
    pi.on("context", event => {
      carrierIndex = carrierIndexIn(convertToLlm(event.messages));
      summaryPresent = event.messages.some(m => m.role === "compactionSummary");
    });
  } }] });
  const { leaf, user } = seed(f);
  f.respond(memoryPatch);
  await f.runtime.session.prompt("/nunc flush");
  const { checkpoint } = assertSaved(f, leaf);
  const originalPath = f.runtime.session.sessionFile!;
  await f.runtime.fork(checkpoint.id, { position: "at" }); // /clone
  assertSaved(f, leaf);
  if (cooperative) {
    const runtime = f.runtime.services.resourceLoader.getExtensions().runtime;
    runtime.sendMessage({ customType: "cooperative", content: custom, display: false }, { deliverAs: "nextTurn" });
  }
  f.respond(() => fauxAssistantMessage("New topic acknowledged."));
  await f.runtime.session.prompt(nextPrompt);
  const call = f.calls.at(-1)!;
  const messages = call.messages.filter(message => message.role === "user" || message.role === "assistant" || message.role === "toolResult");
  const count = cooperative ? 3 : 2;
  assert.deepEqual(messages.map(m => m.role), Array(count).fill("user"));
  assert(texts(messages[0]).includes(nextPrompt));
  if (cooperative) assert(texts(messages[1]).includes(custom));
  assert.equal(carrierIndex, count - 1);
  assert.equal(summaryPresent, false);
  const marker = "Always preserve compatibility with existing clients.";
  const expected = [nextPrompt, ...(cooperative ? [custom] : []), marker];
  const assertOrdered = (rows: unknown) => {
    const wire = texts(rows);
    assert(!wire.includes(retiredPrompt) && !wire.includes(toolBody));
    assert.equal(wire.match(/Always preserve compatibility with existing clients\./g)?.length, 1);
    let offset = -1;
    for (const phrase of expected) { const next = wire.indexOf(phrase); assert(next > offset, wire); offset = next; }
  };
  assertOrdered(messages);
  const context = { systemPrompt: call.systemPrompt, messages };
  const openai = await serialize(openaiProvider(), context) as { input: { role?: string }[] };
  const anthropic = await serialize(anthropicProvider(), context) as { messages: { role: string }[] };
  const google = await serialize(googleProvider(), context) as { contents: { role: string }[] };
  assert(openai.input.some(r => r.role === "user") && openai.input.every(r => ["user", "developer", "system"].includes(r.role ?? "")));
  assert(anthropic.messages.length && anthropic.messages.every(r => r.role === "user"));
  assert(google.contents.length && google.contents.every(r => r.role === "user"));
  for (const rows of [openai.input, anthropic.messages, google.contents]) assertOrdered(rows);
  if (!cooperative) {
    const next = f.runtime.session.getUserMessagesForForking().find(e => e.text === nextPrompt);
    assert(next);
    await f.runtime.fork(next.entryId); // /fork before the new user turn
    assertSaved(f, leaf, false);
    await f.runtime.fork(user); // /fork before the flushed topic's user turn
    assert.deepEqual(checkpoints(f), []);
    assert(project(f.runtime.session.sessionManager.buildContextEntries()).active.length > 0);
    assert.equal(SessionManager.open(originalPath, f.sessionDir).getLeafId(), checkpoint.id);
  }
});

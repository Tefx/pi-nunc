import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, rename, mkdir, rm, writeFile } from "node:fs/promises";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { bindHostSettings, MANUAL_MEMORY_TYPE, memorySurface, type MemorySurface } from "pi-nunc/pi";
import { MEMORY_WRITING_GUIDANCE } from "../../src/engine/policy.js";
import { createMemorySurface, markUnconfirmed } from "../../src/pi/manual.js";
import { isManualMemoryEntry, project, type BranchHistoryResult } from "../../src/pi/projection.js";
import type { AdmissionObservation } from "../../src/pi/admission.js";
import { fixture, memoryPatch, surfacePort as port, preparedSurface } from "./fixtures.js";


async function prepared(t: { after: (fn: () => Promise<void>) => void }, options: Parameters<typeof fixture>[0] = {}, admissions?: AdmissionObservation[]) {
  const { f, ...captured } = await preparedSurface(t, options, admissions);
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.compact();
  return { f, ...captured };
}

for (const mode of ["media", "scoped", "direct"] as const) test(`manual cleanup candidate admission: ${mode}`, async t => {
  const media = mode === "media";
  const h = await preparedSurface(t, { diskSettings: true, globalSettings: { nunc: { memoryTools: true } } });
  const surface = h.memory(), ctx = h.ctx();
  assert(surface.patch(ctx, { expectedRevision: surface.read(ctx).revision,
    add: [{ key: "task", text: "Current task." }] }).ok);
  h.f.respond(() => fauxAssistantMessage("Anchor established."));
  await h.f.runtime.session.prompt("Send memory before cleanup");
  const manager = h.f.runtime.session.sessionManager;
  const refs: string[] = [];
  for (const id of ["eligible-media", "newest"]) {
    const call = fauxToolCall("read", { path: id });
    manager.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
    refs.push(manager.appendMessage({ role: "toolResult", toolCallId: call.id, toolName: "read", isError: false,
      content: media ? [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }] : [{ type: "text", text: `Original evidence for ${id}. `.repeat(30) }], timestamp: 2 }));
  }
  const read = h.f.runtime.session.getToolDefinition("nunc_memory_read");
  assert(read);
  const toolCtx = { ...ctx, tools: [], executeTool: async () => { throw new Error("Memory tools must not execute a nested tool"); } };
  const details = (await read.execute("read-cleanup", {}, undefined, undefined, toolCtx)).details as { cleanupCandidates?: { entryId: string; messageIndex: number }[] };
  if (media) {
    assert.equal(Object.hasOwn(details, "cleanupCandidates"), false);
    return;
  }
  assert.deepEqual(details.cleanupCandidates?.map(ref => ref.entryId), [refs[0]]);
  const ref = details.cleanupCandidates?.[0];
  assert(ref);
  const toolResultEdits = [{ entryId: ref.entryId, messageIndex: ref.messageIndex, action: "replace", text: "Key evidence retained in memory." }];
  const params = { expectedRevision: surface.read(ctx).revision, toolResultEdits,
    add: [{ key: "fact", text: "The evidence supports the working conclusion." }] };
  if (mode === "scoped") {
    const scoped = surface.patch(ctx, { ...params, semanticCandidateScope: [] });
    assert(scoped.ok);
    assert.equal(scoped.cleanup?.applied.length, 0);
    assert.equal(scoped.cleanup?.skipped[0]?.reason, "not_in_candidate_scope");
    assert.deepEqual(project(manager.buildContextEntries()).cleanup, []);
  } else {
    const patch = h.f.runtime.session.getToolDefinition("nunc_memory_patch");
    assert(patch);
    assert(patch.description.startsWith(`${MEMORY_WRITING_GUIDANCE}\n`));
    assert.equal(patch.description.split(MEMORY_WRITING_GUIDANCE).length - 1, 1);
    const result = await patch.execute("direct-patch", params, undefined, undefined, toolCtx);
    assert.deepEqual(project(manager.buildContextEntries()).cleanup.map(decision => decision.entryId), [ref.entryId], JSON.stringify(result.details));
  }
});

test("committed saves isolate refresh/view failures and freeze settlement requires the owner",  async t => {
  const captured = port();
  const f = await fixture({ extras: captured.extras }); t.after(() => f.close());
  const bound = captured.memory();
  const surface = createMemorySurface({ pi: captured.pi(), config: () => ({}),
    cleanup: (_ctx, memory) => {
      if (memory.slots.length) throw new Error("Post-commit view failed");
      return { enabled: false, scope: [] };
    }, onCommitted: () => { throw new Error("Observer failed"); } });
  assert(surface.beginFreeze("owner")); assert.equal(surface.beginFreeze("overlap"), false);
  assert.equal(surface.endFreeze("overlap"), false);
  assert.equal(surface.read(captured.ctx()).status.occupied, true);
  assert(surface.endFreeze("owner"));
  assert.equal(surface.noteForeignFailure(), true, "late overlapping failure remains claimed after owner settlement");
  assert.equal(surface.noteForeignFailure(), false);
  const view = surface.read(captured.ctx());
  const result = surface.patch(captured.ctx(), { expectedRevision: view.revision, add: [{ key: "__proto__", text: "Committed despite observer failure." }] });
  assert(result.ok);
  assert.deepEqual(result.added, JSON.parse('{"__proto__":"s1"}'));
  assert.equal(result.revision, bound.read(captured.ctx()).revision);
  assert.equal(project(f.runtime.session.sessionManager.buildContextEntries()).memory.slots[0]?.text, "Committed despite observer failure.");
});

test("registered read tool retrieves retired source bodies after native compaction without changing memory", async t => {
  const f = await fixture({ diskSettings: true, globalSettings: { nunc: { memoryTools: true } } });
  t.after(() => f.close());
  const manager = f.runtime.session.sessionManager;
  const oldUser = manager.appendMessage({ role: "user", content: "archived-material user source " + "u".repeat(48000), timestamp: 0 });
  const oldAssistant = manager.appendMessage(fauxAssistantMessage("archived-material assistant decision"));
  const call = fauxToolCall("read", { path: "source.txt" });
  manager.appendMessage(fauxAssistantMessage(call, { stopReason: "toolUse" }));
  const original = "archived-material tool source " + "t".repeat(30000);
  const oldTool = manager.appendMessage({ role: "toolResult", toolCallId: call.id,
    toolName: "read", content: [{ type: "text", text: original }], isError: false, timestamp: 0 });
  manager.appendMessage(fauxAssistantMessage("Source read complete."));
  manager.appendMessage({ role: "user", content: "Current work " + "r".repeat(8800), timestamp: 1 });
  manager.appendMessage(fauxAssistantMessage("Current response"));
  f.runtime.session.agent.state.messages = manager.buildSessionContext().messages;
  f.respond(memoryPatch);
  await f.runtime.session.compact();
  const saved = project(manager.buildContextEntries());
  for (const id of [oldUser, oldAssistant, oldTool]) assert(!saved.active.some(entry => entry.entryId === id), "source must really be retired B");
  assert.equal(manager.getBranch().filter(entry => entry.type === "compaction").length, 1);
  let issued = false;
  f.respond(() => !issued ? (issued = true, fauxAssistantMessage(fauxToolCall("nunc_memory_read", {
    query: "ARCHIVED-MATERIAL", entryIds: [oldUser, oldAssistant, oldTool], limit: 10,
    originals: [{ entryId: oldTool, messageIndex: 0 }],
  }), { stopReason: "toolUse" })) : fauxAssistantMessage("Read completed."));
  await f.runtime.session.prompt("Inspect the earlier source material.");
  const result = f.runtime.session.messages.findLast(message => message.role === "toolResult" && message.toolName === "nunc_memory_read");
  assert(result?.role === "toolResult");
  assert.equal(result.isError, false);
  const output = JSON.parse(result.content.filter(block => block.type === "text").map(block => block.text).join("")) as {
    history: BranchHistoryResult; originals: { text: string }[];
  };
  assert.deepEqual(new Set(output.history.matches.map(hit => hit.role)), new Set(["user", "assistant", "toolResult"]));
  assert(output.history.matches.every(hit => hit.snippet.length <= 1200));
  assert.equal(output.history.entries[0]?.messages[0]?.text.length, 4000);
  assert.equal(output.history.entries[0]?.truncated, true);
  assert.equal(output.history.entries[1]?.messages[0]?.text, "archived-material assistant decision");
  assert.equal(output.originals[0]?.text, original);
  assert.deepEqual(project(manager.buildContextEntries()).memory, saved.memory);
  assert.equal(manager.getBranch().filter(isManualMemoryEntry).length, 0, "read never appends manual M");
});

test("overbudget growth keeps saved memory and permits update/remove recovery", async t => {
  const captured = port();
  const f = await fixture({ diskSettings: true, globalSettings: { nunc: { memoryTools: true } }, extras: captured.extras });
  t.after(() => f.close());
  const surface = captured.memory(), ctx = captured.ctx();
  const read = (f.runtime.session as any).getToolDefinition("nunc_memory_read");
  const budget = async () => JSON.parse((await read.execute("budget", {}, undefined, undefined, ctx)).content[0].text).budget;
  const added = surface.patch(ctx, { expectedRevision: surface.read(ctx).revision,
    add: Array.from({ length: 9 }, (_, i) => ({ key: `topic-${i}`, text: `Independent useful task ${i}.` })) });
  assert(added.ok, JSON.stringify(added));
  assert.deepEqual((await budget()).usedTokens, surface.read(ctx).budget.tokens);
  const slots = surface.read(ctx).memory.slots;
  const combined = surface.patch(ctx, { expectedRevision: surface.read(ctx).revision,
    remove: slots.slice(1).map(slot => slot.id), update: [{ id: slots[0]!.id, text: "Combined current task obligations." }] });
  assert(combined.ok, JSON.stringify(combined));
  const grown = surface.patch(ctx, { expectedRevision: surface.read(ctx).revision,
    update: [{ id: slots[0]!.id, text: "Retained fact. ".repeat(1750) }] });
  assert(grown.ok, JSON.stringify(grown));
  const before = surface.read(ctx);
  const rejected = surface.patch(ctx, { expectedRevision: before.revision, add: [{ key: "too-large", text: "Necessary detail with spaces. ".repeat(3000) }] });
  assert(!rejected.ok); assert.equal(rejected.code, "overbudget");
  assert.match(rejected.message, /update\/remove/); assert.match(rejected.message, /never strip spaces/);
  assert.deepEqual(surface.read(ctx).memory, before.memory);
  assert(surface.patch(ctx, { expectedRevision: before.revision, update: [{ id: slots[0]!.id, text: "Current obligations consolidated without losing word spaces." }] }).ok);
  const recovered = await budget();
  assert(recovered.usedTokens < before.budget.tokens);
  assert(recovered.usedTokens <= recovered.limitTokens);
});

test("multilingual Markdown bodies survive manual save, disk restore and actual main injection verbatim", async t => {
  const captured = port();
  const f = await fixture({ extras: captured.extras });
  t.after(() => f.close());
  const body = "## \u540e\u7eed\u9a8c\u6536\n\n- Keep normal spaces\uff1b\u7981\u6b62 push\uff0c42 ms\u3002🙂\n- \u8def\u5f84 `/tmp/\u8d44\u6599 α.json`\uff0cAPI `sourceRefs`\uff0c\u7cbe\u786e\u5f15\u6587 ‘not ready’\u3002";
  const before = captured.memory().read(captured.ctx());
  const saved = captured.memory().patch(captured.ctx(), { expectedRevision: before.revision, add: [{ key: "task", text: body }] });
  assert(saved.ok, JSON.stringify(saved));
  const manager = f.runtime.session.sessionManager;
  const file = manager.getSessionFile(); assert(file);
  f.respond(context => {
    const text = context.messages.flatMap(message => typeof message.content === "string" ? [message.content] : message.content.filter(block => block.type === "text").map(block => block.text)).join("\n");
    assert(text.includes(JSON.stringify(body).slice(1, -1)), "actual host Context must contain the exact saved text");
    return fauxAssistantMessage("Recorded.");
  });
  await f.runtime.session.prompt("\u7ee7\u7eed\u6267\u884c\u540e\u7eed\u9a8c\u6536\u3002");
  assert.equal(project(SessionManager.open(file).buildContextEntries()).memory.slots[0]?.text, body);
  const updated = body + "\n\n\u9a8c\u8bc1\u4ecd\u5f85\u5b8c\u6210\uff0c\u4e0d\u80fd\u7701\u7565\u5426\u5b9a\u3002";
  const view = captured.memory().read(captured.ctx());
  const edited = captured.memory().patch(captured.ctx(), { expectedRevision: view.revision, update: [{ id: view.memory.slots[0]!.id, text: updated }] });
  assert(edited.ok, JSON.stringify(edited));
  assert.equal(project(SessionManager.open(file).buildContextEntries()).memory.slots[0]?.text, updated);
});

test("no-system-history manual M saves grow under the independent hard cap and reach native maintenance", async t => {
  const captured = port();
  const f = await fixture({ config: { memory: { maxTokens: 40, hardMaxTokens: 1200 } }, extras: captured.extras });
  t.after(() => f.close());
  const { memory: surface, ctx } = captured;
  assert.equal(f.runtime.session.sessionManager.getEntries().some(e => e.type === "message" && e.message.role === "system"), false);
  const before = surface().read(ctx());
  assert.equal(before.budget.unknown, false, "saved-M hard cap is known independently of incomplete F");
  const first = surface().patch(ctx(), { expectedRevision: before.revision, add: [{ key: "first", text: "x".repeat(180) }] });
  assert.equal(first.ok, true, JSON.stringify(first));
  if (!first.ok) return;
  const second = surface().patch(ctx(), { expectedRevision: first.revision, add: [{ key: "second", text: "y".repeat(180) }] });
  assert.equal(second.ok, true, JSON.stringify(second));
  assert(second.ok && second.budget.usedTokens > 40);
  f.seed();
  f.respond(context => {
    const source = context.messages.flatMap(m => typeof m.content === "string" ? [] : m.content.flatMap(b => {
      if (b.type !== "text") return [];
      try { return [JSON.parse(b.text) as Record<string, unknown>]; } catch { return []; }
    }));
    const fm = source.find(r => r.source === "F/M");
    const existing = fm?.M as { id: string; text: string }[];
    assert.deepEqual(existing.map(s => s.text), ["x".repeat(180), "y".repeat(180)]);
    assert.equal((fm?.F as { toolState?: string }).toolState, "partial", "F is marked incomplete, never presented as exact");
    return fauxAssistantMessage(JSON.stringify({ add: [], remove: [], priority: existing.map(s => s.id), required: existing.map(s => s.id) }));
  });
  await f.runtime.session.compact();
  assert.equal(f.events[0]?.result.ok, true);
  assert.deepEqual(project(f.runtime.session.sessionManager.buildContextEntries()).memory.slots.map(s => s.text), ["x".repeat(180), "y".repeat(180)]);
});

test("actual main overcap after a successful independent save terminates through native recovery without duplicating the prompt", async t => {
  const admissions: AdmissionObservation[] = [];
  let effects = 0;
  const { f, memory: surface, ctx } = await prepared(t, { enabled: true, config: { memory: { maxTokens: 40, hardMaxTokens: 3000 } },
    tools: [{ name: "once", label: "Once", description: "Count a single settled effect", parameters: Type.Object({}),
      execute: async () => { effects++; return { content: [{ type: "text", text: "done" }], details: {} }; } }] }, admissions);
  let issued = false;
  f.respond(() => !issued ? (issued = true, fauxAssistantMessage(fauxToolCall("once", {}), { stopReason: "toolUse" })) : fauxAssistantMessage("Prior tool settled"));
  await f.runtime.session.prompt("Settle prior tool before saved-M overflow");
  assert.equal(effects, 1);
  const view = surface().read(ctx());
  const oversized = "m".repeat(2800);
  const saved = surface().replace(ctx(), view.revision, view.memory.slots[0]!.id, oversized);
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(project(f.runtime.session.sessionManager.buildContextEntries()).memory.slots[0]?.text, oversized);
  await writeFile(f.configFile, JSON.stringify({ ...f.config, budget: { inputLimit: 1100 }, memory: { maxTokens: 40, hardMaxTokens: 3000 } }));
  const beforeCalls = f.faux.state.callCount;
  const beforeEvents = f.events.length;
  f.respond(context => memoryPatch(context));
  await f.runtime.session.prompt("Post-save overcap request");
  const entries = f.runtime.session.sessionManager.getEntries();
  assert.equal(entries.filter(e => e.type === "message" && e.message.role === "user" && JSON.stringify(e.message.content).includes("Post-save overcap request")).length, 1);
  assert(admissions.some(a => a.kind === "main" && a.outcome === "reject" && a.code === "CAPACITY"), "actual constructed main request exceeded its input guard");
  assert.equal(f.faux.state.callCount - beforeCalls, 0, "local main admission and extraction input reject before provider transport");
  assert.equal(f.events.length - beforeEvents, 1, "Pi attempts only one overflow recovery for this prompt");
  const recovery = f.events.at(-1);
  assert.equal(recovery?.reason, "overflow");
  assert(recovery && !recovery.result.ok);
  assert.equal(recovery.result.code, "CAPACITY");
  assert.equal(project(f.runtime.session.sessionManager.buildContextEntries()).memory.slots[0]?.text, oversized);
  assert.equal(effects, 1, "native recovery neither replays the prior tool nor executes a new one");
});

test("public appendEntry save is the only M carrier, stays out of R, and survives native reopen", async t => {
  const { f, memory: surface, ctx } = await prepared(t, { publicFactory: true });
  const before = project(f.runtime.session.sessionManager.buildContextEntries());
  const view = surface().read(ctx());
  const slot = view.memory.slots[0]!;
  const saved = surface().replace(ctx(), view.revision, slot.id, "Edited constraint.");
  assert.equal(saved.ok, true, JSON.stringify(saved));
  const after = project(f.runtime.session.sessionManager.buildContextEntries());
  assert.equal(after.memory.slots[0]?.text, "Edited constraint.");
  assert.equal(after.memory.slots[0]?.id, slot.id);
  assert.deepEqual(after.active.map(e => e.entryId), before.active.map(e => e.entryId));
  assert.equal(after.active.some(e => {
    const entry = f.runtime.session.sessionManager.getEntry(e.entryId);
    return entry ? isManualMemoryEntry(entry) : false;
  }), false);
  const raw = await readFile(f.runtime.session.sessionFile!, "utf8");
  assert(raw.includes(MANUAL_MEMORY_TYPE));
  assert(raw.includes("Edited constraint."));
  const loaded = SessionManager.open(f.runtime.session.sessionFile!, f.sessionDir);
  assert.equal(project(loaded.buildContextEntries()).memory.slots[0]?.text, "Edited constraint.");
  await f.runtime.session.prompt("Continue with the edited memory.");
  const main = f.calls.at(-1)!;
  assert(JSON.stringify(main.messages).includes("Edited constraint."));
  assert.equal(main.messages.filter(m => JSON.stringify(m).includes(MANUAL_MEMORY_TYPE)).length, 0);
});

test("resume/reload/new/tree/fork/clone follow the selected path; new is empty", async t => {
  const { f, memory: surface, ctx } = await prepared(t);
  const view = surface().read(ctx());
  assert.equal(surface().replace(ctx(), view.revision, view.memory.slots[0]!.id, "Path-local edit.").ok, true);
  const snapshotId = f.runtime.session.sessionManager.getLeafId()!;
  const originalId = f.runtime.session.sessionId;
  const originalFile = f.runtime.session.sessionFile!;
  const memory = project(f.runtime.session.sessionManager.buildContextEntries()).memory;
  const beforeMemory = f.runtime.session.sessionManager.getBranch().find(e => e.type === "compaction")!.parentId!;
  await f.runtime.switchSession(originalFile);
  assert.equal(f.runtime.session.sessionId, originalId);
  assert.deepEqual(project(f.runtime.session.sessionManager.buildContextEntries()).memory, memory);
  await f.runtime.session.navigateTree(beforeMemory, { summarize: false });
  assert.notEqual(project(f.runtime.session.sessionManager.buildContextEntries()).memory.slots[0]?.text, "Path-local edit.");
  await f.runtime.session.navigateTree(snapshotId, { summarize: false });
  assert.equal(project(f.runtime.session.sessionManager.buildContextEntries()).memory.slots[0]?.text, "Path-local edit.");
  await f.runtime.fork(snapshotId, { position: "at" });
  assert.notEqual(f.runtime.session.sessionId, originalId);
  assert.equal(project(f.runtime.session.sessionManager.buildContextEntries()).memory.slots[0]?.text, "Path-local edit.");
  await f.runtime.fork(beforeMemory, { position: "at" });
  assert.notEqual(project(f.runtime.session.sessionManager.buildContextEntries()).memory.slots[0]?.text, "Path-local edit.");
  await f.runtime.newSession();
  assert.equal(project(f.runtime.session.sessionManager.buildContextEntries()).memory.slots.length, 0);
});

test("next native checkpoint absorbs effective M and does not replay older manual records", async t => {
  const { f, memory: surface, ctx } = await prepared(t);
  const view = surface().read(ctx());
  assert.equal(surface().replace(ctx(), view.revision, view.memory.slots[0]!.id, "Manual before absorb.").ok, true);
  f.seed("after-edit");
  f.respond(context => {
    const records = context.messages.flatMap(m => typeof m.content === "string" ? [] : m.content.flatMap(b => {
      if (b.type !== "text") return [];
      try { return [JSON.parse(b.text) as Record<string, unknown>]; } catch { return []; }
    }));
    const slots = ((records.find(r => r.M)?.M ?? []) as { id: string; text: string }[]);
    assert.equal(slots[0]?.text, "Manual before absorb.");
    return fauxAssistantMessage(JSON.stringify({ add: [{ key: "absorbed", text: "Checkpoint absorbed text." }], remove: slots.map(s => s.id), priority: ["absorbed"], required: ["absorbed"] }));
  });
  await f.runtime.session.compact();
  const projected = project(f.runtime.session.sessionManager.buildContextEntries());
  assert.equal(projected.memory.slots[0]?.text, "Checkpoint absorbed text.");
  assert.equal(f.runtime.session.sessionManager.getEntries().filter(isManualMemoryEntry).length, 1);
});

test("new constructed requests see saved M; in-flight context and queue stay legitimate", async t => {
  const { f, memory: surface, ctx } = await prepared(t);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let inflightHasEdit = false;
  let first = true;
  f.respond(async context => {
    if (first) {
      first = false;
      inflightHasEdit = JSON.stringify(context.messages).includes("Post-save memory");
      started.resolve();
      await release.promise;
    }
    return fauxAssistantMessage("In-flight turn.");
  });
  const turn = f.runtime.session.prompt("In-flight request");
  await started.promise;
  await f.runtime.session.followUp("queued-follow-up");
  assert.equal(f.runtime.session.getFollowUpMessages().length, 1);
  const view = surface().read(ctx());
  const saved = surface().replace(ctx(), view.revision, view.memory.slots[0]!.id, "Post-save memory");
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(f.runtime.session.getFollowUpMessages().length, 1);
  release.resolve();
  await turn;
  assert.equal(inflightHasEdit, false);
  f.respond(context => {
    assert(JSON.stringify(context.messages).includes("Post-save memory"));
    return fauxAssistantMessage("Next constructed request.");
  });
  await f.runtime.session.prompt("Request after save");
  assert(JSON.stringify(f.calls.at(-1)!.messages).includes("Post-save memory"));
});

test("saving preserves pre-save usage attribution with updated M on the next constructed main request", async t => {
  const admissions: AdmissionObservation[] = [];
  const { f, memory: surface, ctx } = await prepared(t, {}, admissions);
  f.respond(() => fauxAssistantMessage("Prefix established."));
  await f.runtime.session.prompt("Establish usage prefix");
  const view = surface().read(ctx());
  assert.equal(surface().replace(ctx(), view.revision, view.memory.slots[0]!.id, "Attribution cut").ok, true);
  admissions.length = 0;
  f.respond(() => fauxAssistantMessage("After attribution cut."));
  await f.runtime.session.prompt("First constructed request after save");
  const afterSave = admissions.filter(a => a.kind === "main");
  assert(afterSave.length > 0, JSON.stringify(afterSave));
  assert(afterSave.every(a => a.estimator === "pi-usage-backed"), JSON.stringify(afterSave));
  assert(afterSave.every(a => a.estimateReason === "matching-receipt"), JSON.stringify(afterSave));
});

test("candidate-to-native terminal gap occupies save; ordinary agent run does not", async t => {
  const gap: { result?: ReturnType<MemorySurface["replace"]> } = {};
  const captured = port();
  const f = await fixture({ publicFactory: true, extras: [
    ...captured.extras,
    { name: "nunc-memory-gap", factory(pi) {
      pi.on("session_before_compact", (_event, ctx) => {
        const surface = captured.memory();
        const view = surface.read(ctx);
        gap.result = surface.replace(ctx, view.revision, view.memory.slots[0]?.id ?? "s1", "illegal-gap");
      });
    } },
  ] });
  t.after(() => f.close());
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.compact();
  assert.equal(gap.result?.ok, false);
  assert.equal(gap.result && !gap.result.ok ? gap.result.code : "", "occupied");
  const view = captured.memory().read(captured.ctx());
  const after = captured.memory().replace(captured.ctx(), view.revision, view.memory.slots[0]!.id, "After native terminal");
  assert.equal(after.ok, true, JSON.stringify(after));
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.respond(async () => { started.resolve(); await release.promise; return fauxAssistantMessage("agent run"); });
  const turn = f.runtime.session.prompt("Ordinary run");
  await started.promise;
  const during = captured.memory().read(captured.ctx());
  const runSave = captured.memory().replace(captured.ctx(), during.revision, during.memory.slots[0]!.id, "During ordinary run");
  assert.equal(runSave.ok, true, JSON.stringify(runSave));
  release.resolve();
  await turn;
});

test("revision conflicts on memory changes; unrelated custom entries do not", async t => {
  const { f, memory: surface, ctx } = await prepared(t);
  const first = surface().read(ctx());
  f.runtime.session.sessionManager.appendCustomEntry("other.extension", { note: "unrelated" });
  const still = surface().replace(ctx(), first.revision, first.memory.slots[0]!.id, "Allowed after unrelated entry");
  assert.equal(still.ok, true, JSON.stringify(still));
  const stale = surface().replace(ctx(), first.revision, first.memory.slots[0]!.id, "Stale revision");
  assert.equal(stale.ok, false);
  assert.equal(stale.ok ? "" : stale.code, "conflict");
});

test("tree switch between branches sharing a checkpoint rejects a stale path draft", async t => {
  const { f, memory: surface, ctx } = await prepared(t);
  const checkpoint = f.runtime.session.sessionManager.getLeafId()!;
  f.seed("branch-a");
  const draft = surface().read(ctx());
  await f.runtime.session.navigateTree(checkpoint, { summarize: false });
  f.seed("branch-b");
  assert.notEqual(f.runtime.session.sessionManager.getLeafId(), checkpoint);
  const result = surface().replace(ctx(), draft.revision, draft.memory.slots[0]!.id, "from-other-branch");
  assert.equal(result.ok, false);
  assert.equal(result.ok ? "" : result.code, "conflict");
  const current = surface().read(ctx());
  const ok = surface().replace(ctx(), current.revision, current.memory.slots[0]!.id, "on-selected-branch");
  assert.equal(ok.ok, true, JSON.stringify(ok));
});

test("growing edits obey M budget; delete/shorten may reduce over-budget M without moving K", async t => {
  const { f, memory: surface, ctx } = await prepared(t);
  const beforeActive = project(f.runtime.session.sessionManager.buildContextEntries()).active.map(e => e.entryId);
  await writeFile(f.configFile, JSON.stringify({ memory: { hardMaxTokens: 8 } }));
  const view = surface().read(ctx());
  assert.equal(view.budget.unknown, false);
  const grow = surface().replace(ctx(), view.revision, view.memory.slots[0]!.id, "too large ".repeat(400));
  assert.equal(grow.ok, false);
  assert.equal(grow.ok ? "" : grow.code, "overbudget");
  const shrink = surface().replace(ctx(), view.revision, view.memory.slots[0]!.id, "tiny");
  assert.equal(shrink.ok, true, JSON.stringify(shrink));
  assert.equal(shrink.ok ? shrink.memory.slots[0]?.text : "", "tiny");
  const over = surface().read(ctx());
  const removed = surface().delete(ctx(), over.revision, over.memory.slots[0]!.id);
  assert.equal(removed.ok, true, JSON.stringify(removed));
  assert.equal(removed.ok ? removed.memory.slots.length : -1, 0);
  assert.deepEqual(project(f.runtime.session.sessionManager.buildContextEntries()).active.map(e => e.entryId), beforeActive);
});

test("empty text and invalid-config unknown budget do not append", async t => {
  const { f, memory: surface, ctx } = await prepared(t);
  const before = f.runtime.session.sessionManager.getEntries().length;
  const view = surface().read(ctx());
  const empty = surface().replace(ctx(), view.revision, view.memory.slots[0]!.id, "   ");
  assert.equal(empty.ok, false);
  assert.equal(empty.ok ? "" : empty.code, "invalid");
  f.settings.applyOverrides({ compaction: { reserveTokens: 100000, keepRecentTokens: 1 } });
  await writeFile(f.configFile, JSON.stringify({ memory: { hardMaxTokens: 0 } }));
  const unknown = surface().replace(ctx(), view.revision, view.memory.slots[0]!.id, `${view.memory.slots[0]!.text} and more`);
  assert.equal(unknown.ok, false);
  assert.equal(unknown.ok ? "" : unknown.code, "unknown-budget");
  assert.equal(f.runtime.session.sessionManager.getEntries().length, before);
});

test("Pi 1.7 rolls back a failed native append, allowing another save without resume", async t => {
  const { f, memory: surface, ctx } = await prepared(t);
  const file = f.runtime.session.sessionFile!;
  const beforeText = surface().read(ctx()).memory.slots[0]!.text;
  await rename(file, file + ".saved"); await mkdir(file);
  const view = surface().read(ctx());
  try {
    const result = surface().replace(ctx(), view.revision, view.memory.slots[0]!.id, "Failed write");
    assert(!result.ok);
    assert.equal(result.code, "unconfirmed");
    assert.equal(result.view.status.unconfirmed, false);
    assert.deepEqual(result.view.memory, view.memory);
    assert.equal(result.view.revision, view.revision);
  } finally {
    await rm(file, { recursive: true }); await rename(file + ".saved", file);
  }
  const restored = surface().read(ctx());
  assert.equal(restored.status.unconfirmed, false);
  assert.equal(restored.memory.slots[0]?.text, beforeText);
  const reopened = SessionManager.open(file, f.sessionDir);
  assert.equal(project(reopened.buildContextEntries()).memory.slots[0]?.text, beforeText);
  const saved = surface().replace(ctx(), restored.revision, restored.memory.slots[0]!.id, "After session file resume");
  assert.equal(saved.ok, true, JSON.stringify(saved));
  assert.equal(project(SessionManager.open(file, f.sessionDir).buildContextEntries()).memory.slots[0]?.text, "After session file resume");
});

test("legacy dirty-leaf fence survives resource reload and skips native maintenance", async t => {
  const captured = port();
  const f = await fixture({ extras: captured.extras });
  t.after(() => f.close());
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.compact();
  f.seed("legacy dirty save after mechanical fallback");
  f.respond(() => fauxAssistantMessage("broken"));
  await f.runtime.session.compact();
  const file = f.runtime.session.sessionFile!;
  const before = captured.memory().read(captured.ctx());
  const beforeText = before.memory.slots[0]!.text;
  assert(before.mechanicalFallback);
  // Model the legacy host boundary: the entry was installed before the
  // append threw. Restore the disk pre-image to leave only the dirty leaf.
  const manager = f.runtime.session.sessionManager;
  const oldFile = await readFile(file);
  const preLeafId = manager.getLeafId();
  manager.appendCustomEntry(MANUAL_MEMORY_TYPE, { nunc: { version: 1, nextId: 2, slots: [{ id: "s1", text: "Legacy dirty M" }] } });
  await writeFile(file, oldFile);
  assert(markUnconfirmed(manager, preLeafId));
  await f.runtime.session.reload({
    beforeSessionStart: () => { bindHostSettings(captured.pi().events, f.settings); },
  });
  const fresh = memorySurface(captured.pi());
  assert(fresh);
  const view = fresh.read(captured.ctx());
  assert.equal(view.status.unconfirmed, true);
  assert.deepEqual(view.mechanicalFallback, before.mechanicalFallback, "a dirty manual write cannot clear a confirmed roll notice");
  const again = fresh.replace(captured.ctx(), view.revision, view.memory.slots[0]!.id, "Follow-up after resource reload");
  assert.equal(again.ok, false);
  assert.equal(again.ok ? "" : again.code, "unconfirmed");
  for (const targeted of [false, true]) {
    const before = f.runtime.session.sessionManager.getEntries();
    const calls = f.calls.length;
    if (targeted) await f.runtime.session.prompt("/nunc compact-for nunc-pi-fixture/small");
    else await assert.rejects(f.runtime.session.compact(), /cancel/i);
    assert.equal(f.calls.length, calls, "unconfirmed memory must not enter maintenance transport");
    assert.deepEqual(f.runtime.session.sessionManager.getEntries(), before, "neither calibration nor checkpoint may be appended");
    assert.equal(fresh.read(captured.ctx()).status.unconfirmed, true);
  }
  assert.equal(project(SessionManager.open(file, f.sessionDir).buildContextEntries()).memory.slots[0]?.text, beforeText);
  manager.setSessionFile(file);
  assert.equal(fresh.read(captured.ctx()).status.unconfirmed, false, "removal of the dirty entry clears the fence");
});

for (const targeted of [false, true]) for (const failedResponse of [false, true]) test(`unconfirmed native append during maintenance blocks post-await handoff: targeted=${targeted}, failedResponse=${failedResponse}`, async t => {
  const notes: string[] = [];
  const captured = port();
  const f = await fixture({ extras: captured.extras, bus: bus => bus.on("nunc:diagnostic", value => notes.push((value as { message: string }).message)) });
  t.after(() => f.close());
  f.seed();
  const manager = f.runtime.session.sessionManager;
  const file = f.runtime.session.sessionFile!;
  f.respond(async context => {
    const oldFile = await readFile(file);
    const preLeafId = manager.getLeafId();
    manager.appendCustomEntry("other.extension", { note: "legacy dirty append" });
    await writeFile(file, oldFile);
    assert(markUnconfirmed(manager, preLeafId));
    return failedResponse ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "Controlled failure" }) : memoryPatch(context);
  });
  const before = manager.getEntries();
  if (targeted) await f.runtime.session.prompt("/nunc compact-for nunc-pi-fixture/small");
  else await assert.rejects(f.runtime.session.compact(), /cancel/i);
  assert.equal(f.calls.length, 1);
  assert.deepEqual(manager.getEntries().slice(0, before.length), before);
  assert.equal(manager.getEntries().length, before.length + 1, "only the unconfirmed foreign append remains; no calibration or checkpoint");
  assert(notes.some(note => note.includes("Resource /reload does not reread the session file")));
  assert.equal(captured.memory().read(captured.ctx()).status.unconfirmed, true);
  assert.equal(SessionManager.open(file, f.sessionDir).getEntries().length, before.length);
});

test("successful save stays confirmed after resource /reload", async t => {
  const captured = port();
  const f = await fixture({ extras: captured.extras });
  t.after(() => f.close());
  f.seed(); f.respond(memoryPatch);
  await f.runtime.session.compact();
  const file = f.runtime.session.sessionFile!;
  const view = captured.memory().read(captured.ctx());
  assert.equal(captured.memory().replace(captured.ctx(), view.revision, view.memory.slots[0]!.id, "Confirmed before reload").ok, true);
  await f.runtime.session.reload({
    beforeSessionStart: () => { bindHostSettings(captured.pi().events, f.settings); },
  });
  const fresh = memorySurface(captured.pi());
  assert(fresh);
  const after = fresh.read(captured.ctx());
  assert.equal(after.status.unconfirmed, false);
  assert.equal(after.memory.slots[0]?.text, "Confirmed before reload");
  assert.equal(project(SessionManager.open(file, f.sessionDir).buildContextEntries()).memory.slots[0]?.text, "Confirmed before reload");
});

test("abortCompaction failed terminal unlocks save; overlapping compact does not stick occupied", async t => {
  const { f, memory: surface, ctx } = await prepared(t);
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.respond(async context => {
    started.resolve();
    await release.promise;
    return memoryPatch(context);
  });
  f.seed("freeze");
  const compacting = f.runtime.session.compact();
  await started.promise;
  const during = surface().read(ctx());
  const blocked = surface().replace(ctx(), during.revision, during.memory.slots[0]!.id, "during freeze");
  assert.equal(blocked.ok, false);
  assert.equal(blocked.ok ? "" : blocked.code, "occupied");
  const second = f.runtime.session.compact();
  f.runtime.session.abortCompaction();
  release.resolve();
  await Promise.allSettled([compacting, second]);
  const after = surface().read(ctx());
  assert.equal(ctx().isIdle(), true, "native overlapping compactions have settled");
  assert.equal(after.status.occupied, false);
  const saved = surface().replace(ctx(), after.revision, after.memory.slots[0]!.id, "after failed terminal");
  assert.equal(saved.ok, true, JSON.stringify(saved));
});

test("legacy summary plus later manual revision is effective M", async t => {
  const { f, memory: surface, ctx } = await prepared(t);
  const kept = f.runtime.session.sessionManager.getLeafId()!;
  f.runtime.session.sessionManager.appendCompaction("Legacy constraints.", kept, 5000);
  f.seed("after-legacy");
  const view = surface().read(ctx());
  assert.equal(view.memory.slots[0]?.id, "legacy");
  const saved = surface().replace(ctx(), view.revision, "legacy", "Legacy edited.");
  assert.equal(saved.ok, true, JSON.stringify(saved));
  f.respond(() => fauxAssistantMessage("After legacy edit."));
  await f.runtime.session.prompt("Use the edited legacy memory");
  assert(JSON.stringify(f.calls.at(-1)!.messages).includes("Legacy edited."));
});

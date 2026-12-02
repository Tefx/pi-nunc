import { test } from "node:test";
import { writeFile, rename, mkdir, rm } from "node:fs/promises";
import { historyPlanningEstimate, memoryTokens } from "../../src/engine/accounting.js";
import { engineConfig } from "../../src/pi/config.js";
import assert from "node:assert/strict";
import { SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import { answer } from "../engine/fixtures.js";
import { createMemorySurface, memorySurface } from "../../src/pi/manual.js";
import { compactionCleanupScope, effectiveActive, project, withEffectiveMemory } from "../../src/pi/projection.js";
import { contextSurface } from "../../src/pi/context.js";
import { buildContextNodes } from "../../src/ui/context-tree.js";
import { fixture } from "./fixtures.js";

async function setup(t: { after(fn: () => unknown): unknown }, substantialPrefix = false) {
  let ctx: ExtensionContext | undefined, api: ExtensionAPI | undefined;
  const f = await fixture({ diskSettings: true, globalSettings: { nunc: { memoryTools: true } },
    extras: [{ name: "source-binding", factory(pi) {
      api = pi; pi.on("session_start", (_event, current) => { ctx = current; });
    } }] });
  t.after(() => f.close());
  assert(ctx && api);
  const surface = memorySurface(api)!;
  const created = surface.patch(ctx, { expectedRevision: surface.read(ctx).revision,
    add: [{ key: "task", text: "Keep the diagnostic result for the current task." }] });
  assert(created.ok);
  f.respond(() => fauxAssistantMessage("Memory anchor established."));
  await f.runtime.session.prompt("Send current memory");
  const manager = f.runtime.session.sessionManager;
  if (substantialPrefix) manager.appendMessage({ role: "user", content: "Earlier requirements. ".repeat(1000), timestamp: 1 });
  const bodies = ["Keeper full source. ".repeat(80), "Target full source. ".repeat(80), "Newest full source. ".repeat(80)];
  const ids = bodies.map((body, i) => {
    const callId = `binding-${i}`;
    manager.appendMessage({ ...answer({}, f.faux.getModel()), stopReason: "toolUse",
      content: [{ type: "toolCall", id: callId, name: "read", arguments: { path: callId } }] });
    return manager.appendMessage({ role: "toolResult", toolCallId: callId, toolName: "read", isError: false,
      content: [{ type: "text", text: body }], timestamp: 2 });
  });
  f.runtime.session.agent.state.messages = manager.buildSessionContext().messages;
  return { f, ctx, api, surface, manager, bodies, ids };
}

test("manual saves protect existing sourceRefs and report cleanup on unchanged M", async t => {
  const { ctx, surface, manager, ids, api } = await setup(t);
  const first = surface.read(ctx);
  const saved = surface.patch(ctx, { expectedRevision: first.revision,
    update: [{ id: first.memory.slots[0]!.id, text: "Consume target with protected keeper." }],
    toolResultEdits: [{ entryId: ids[1], messageIndex: 0, action: "omit", sourceRefs: [{ entryId: ids[0], messageIndex: 0 }] }] });
  assert(saved.ok && saved.cleanup?.applied.length === 1);
  const current = surface.read(ctx);
  const noop = surface.patch(ctx, { expectedRevision: current.revision, toolResultEdits: [{ entryId: ids[0], messageIndex: 0, action: "omit" }] });
  assert(noop.ok); assert.equal(noop.cleanup?.skipped[0]?.reason, "m_unchanged");
  assert.equal(noop.revision, current.revision);
  const projected = project(manager.buildContextEntries());
  assert(!compactionCleanupScope(projected.active, projected.cleanup).some(ref => ref.entryId === ids[0]));
  // A stale/foreign scope cannot bypass the patch owner's own dependency guard.
  const permissive = createMemorySurface({ pi: api, config: () => ({}), onCommitted() {},
    cleanup: () => ({ enabled: true, scope: [{ entryId: ids[0]!, messageIndex: 0 }] }) });
  const next = permissive.patch(ctx, { expectedRevision: current.revision,
    update: [{ id: current.memory.slots[0]!.id, text: "Keep source dependency unchanged." }],
    toolResultEdits: [{ entryId: ids[0], messageIndex: 0, action: "omit" }] });
  assert(next.ok); assert.equal(next.cleanup?.applied.length, 0);
  assert.equal(project(manager.buildContextEntries()).cleanup.length, 1);
});

test("a mapped cleanup target requires an intact keeper in the actual request", async t => {
  const { ctx, surface, manager, ids, bodies } = await setup(t);
  const before = surface.read(ctx);
  const saved = surface.patch(ctx, { expectedRevision: before.revision,
    update: [{ id: before.memory.slots[0]!.id, text: "Keep corroborating source in the request." }],
    toolResultEdits: [{ entryId: ids[1], messageIndex: 0, action: "omit", sourceRefs: [{ entryId: ids[0], messageIndex: 0 }] }] });
  assert(saved.ok && saved.cleanup?.applied.length === 1);
  const entries = manager.buildContextEntries();
  const projected = project(entries);
  const session = { sessionId: manager.getSessionId(), sessionManager: manager, entries, decisions: projected.cleanup };
  const native = manager.buildSessionContext().messages;
  const complete = withEffectiveMemory(native, projected.memory, session);
  const remainsFull = (messages: typeof native) => messages.some(message => message.role === "toolResult" && message.toolCallId === "binding-1" &&
    message.content.some(block => block.type === "text" && block.text === bodies[1]));
  assert.equal(remainsFull(complete), false);
  const filtered = complete.filter(message => message.role !== "toolResult" || message.toolCallId !== "binding-0");
  assert.equal(remainsFull(withEffectiveMemory(filtered, projected.memory, session)), true,
    "loss of the keeper restores our exact previously cleaned target");
});

test("Pi 1.7 failed manual append rolls back both M and the proposed cleanup",  async t => {
  const { f, ctx, surface, manager, ids, bodies } = await setup(t);
  const before = surface.read(ctx), file = manager.getSessionFile()!;
  await rename(file, file + ".saved"); await mkdir(file);
  try {
    const result = surface.patch(ctx, { expectedRevision: before.revision,
      update: [{ id: before.memory.slots[0]!.id, text: "Unconfirmed memory remains visible." }],
      toolResultEdits: [{ entryId: ids[1], messageIndex: 0, action: "omit" }] });
    assert(!result.ok); assert.equal(result.code, "unconfirmed");
    assert.equal(result.view.status.unconfirmed, false);
    assert.deepEqual(result.view.memory, before.memory);
    assert.equal(result.view.revision, before.revision);
    const projected = project(manager.buildContextEntries());
    assert.equal(projected.cleanup.length, 0);
    assert(JSON.stringify(effectiveActive(projected, true)).includes(bodies[1]!));
  } finally {
    await rm(file, { recursive: true }); await rename(file + ".saved", file);
  }
  await f.runtime.switchSession(file);
  assert.equal(project(f.runtime.session.sessionManager.buildContextEntries()).cleanup.length, 0);
});

test("native compaction expires saved source-dependent cleanup before measuring K", async t => {
  const { f, ctx, surface, manager, ids, bodies } = await setup(t, true);
  const read = surface.read(ctx);
  const patch = surface.patch(ctx, { expectedRevision: read.revision,
    update: [{ id: read.memory.slots[0]!.id, text: "Keep the consumed result and its source binding." }],
    toolResultEdits: [{ entryId: ids[1], messageIndex: 0, action: "replace", text: "Consumed result.", sourceRefs: [{ entryId: ids[0], messageIndex: 0 }] }] });
  assert(patch.ok && patch.cleanup?.applied.length === 1);
  const before = project(manager.buildContextEntries());
  const cut = before.active.findIndex(entry => entry.entryId === ids[1]) - 1;
  const rawKept = before.active.slice(cut);
  const targetTokens = historyPlanningEstimate(rawKept, ctx.model!).tokens;
  await writeFile(f.configFile, JSON.stringify({ rolling: { targetTokens }, extraction: { toolResults: "full" } }));
  f.respond(() => fauxAssistantMessage(JSON.stringify({ priority: patch.memory.slots.map(slot => slot.id), required: [] })));
  await f.runtime.session.compact();
  const result = f.events.at(-1)!.result;
  assert(result.ok, result.ok ? "" : result.message);
  assert(result.candidate.retiredEntryIds.includes(ids[0]!));
  assert(result.candidate.kept.some(entry => entry.entryId === ids[1]));
  const after = project(manager.buildContextEntries());
  assert.equal(after.cleanup.length, 0);
  assert(JSON.stringify(effectiveActive(after, true)).includes(bodies[1]!));
  const config = engineConfig({ rolling: { targetTokens } }, ctx.model!, f.settings.getCompactionSettings());
  assert.equal(result.observations.accounting!.mainAfterTokens,
    result.observations.accounting!.fixedTokens + memoryTokens(after.memory.slots, config.imageTokens) +
      historyPlanningEstimate(effectiveActive(after, true), ctx.model!, config.imageTokens).tokens);
});

for (const changed of ["target", "dependency", "unrelated"] as const) test(`manual cleanup binds current native sources: ${changed}`, async t => {
  const { f, ctx, surface, manager, ids } = await setup(t);
  const read = surface.read(ctx);
  const tool = (f.runtime.session as any).getToolDefinition("nunc_memory_patch");
  manager.appendContextEdit(ids[changed === "target" ? 1 : changed === "dependency" ? 0 : 2]!,
    { content: [{ type: "text", text: "Corrected native result. ".repeat(80) }] });
  const result = await tool.execute("binding-patch", { expectedRevision: read.revision,
    update: [{ id: read.memory.slots[0]!.id, text: "Legal memory update after native edit." }],
    toolResultEdits: [{ entryId: ids[1], messageIndex: 0, action: "replace", text: "Consumed result; complete source retained.",
      sourceRefs: [{ entryId: ids[0], messageIndex: 0 }] }] }, undefined, undefined, ctx);
  assert.equal(result.isError, undefined, JSON.stringify(result));
  const saved = JSON.parse(result.content[0].text);
  assert.equal(surface.read(ctx).memory.slots[0]!.text, "Legal memory update after native edit.");
  assert.equal(saved.toolResultCleanup.applied.length, changed === "unrelated" ? 1 : 0);
  if (changed !== "unrelated") assert(saved.toolResultCleanup.skipped.some((row: { details?: string }) => row.details?.includes("context_edit")));
});

test("saved dependency snapshots restore target on native keeper edit and same-length source drift", async t => {
  const { f, ctx, api, surface, manager, bodies, ids } = await setup(t);
  const read = surface.read(ctx);
  const result = surface.patch(ctx, { expectedRevision: read.revision,
    update: [{ id: read.memory.slots[0]!.id, text: "Source consumed; keeper remains available." }],
    toolResultEdits: [{ entryId: ids[1], messageIndex: 0, action: "replace", text: "Consumed result.", sourceRefs: [{ entryId: ids[0], messageIndex: 0 }] }] });
  assert(result.ok);
  assert.equal(result.cleanup?.applied.length, 1);
  const reopened = () => project(SessionManager.open(f.runtime.session.sessionFile!, f.sessionDir).buildContextEntries());
  assert.equal(reopened().cleanup.length, 1);
  assert.deepEqual(surface.read(ctx).cleanup, { enabled: true, saved: 1, applied: 1, unavailable: [] });
  for (const change of ["body", "toolCallId", "toolName", "role"] as const) {
    const entries = structuredClone(manager.buildContextEntries());
    const source = entries.find(e => e.id === ids[0]);
    assert(source?.type === "message" && source.message.role === "toolResult");
    if (change === "body") source.message.content = [{ type: "text", text: `${bodies[0]!.slice(0, -1)}X` }];
    else if (change === "role") source.message = { role: "user", content: bodies[0]!, timestamp: 2 };
    else source.message[change] = "different-association";
    const changed = project(entries);
    assert.equal(changed.cleanup.length, 0, change);
    assert(changed.unavailable.includes(`${ids[1]}:0`));
    assert(JSON.stringify(effectiveActive(changed, true)).includes(bodies[1]!));
  }
  manager.appendContextEdit(ids[0]!, { content: [{ type: "text", text: "Native keeper correction." }] });
  const changed = reopened();
  assert.equal(changed.cleanup.length, 0);
  assert(JSON.stringify(effectiveActive(changed, true)).includes(bodies[1]!));
  const expectedCleanup = { enabled: true, saved: 1, applied: 0, unavailable: [`${ids[1]}:0`] };
  assert.deepEqual(surface.read(ctx).cleanup, expectedCleanup);
  const view = contextSurface(api, ctx)?.read(ctx);
  assert(view);
  assert.deepEqual(view.current.cleanup, expectedCleanup);
  assert.match(buildContextNodes(view).get("scope:current")!.preview, /1 saved \/ 0 applied · 1 unavailable/);
  assert.equal(view.current.layout.entries?.find(entry => entry.entryId === ids[1])?.messages[0]?.blocks[0]?.text, bodies[1]);
  f.respond(() => fauxAssistantMessage("Continued with the original target."));
  await f.runtime.session.prompt("Continue after the native keeper edit");
  const delivered = f.calls.at(-1)?.messages.find(message => message.role === "toolResult" && message.toolCallId === "binding-1");
  assert.deepEqual(delivered?.content, [{ type: "text", text: bodies[1] }]);
});

for (const malformed of [{}, [null], [{ entryId: "keeper", messageIndex: -1 }], [{ entryId: 7, messageIndex: 0 }]]) {
  test(`invalid persisted sourceRefs skip only the malformed decision: ${JSON.stringify(malformed)}`, async t => {
    const { ctx, surface, manager, api, ids, bodies } = await setup(t);
    const read = surface.read(ctx);
    const result = surface.patch(ctx, { expectedRevision: read.revision,
      update: [{ id: read.memory.slots[0]!.id, text: "Persist independently valid memory." }],
      toolResultEdits: [0, 1].map(i => ({ entryId: ids[i], messageIndex: 0, action: "replace", text: `Result ${i} consumed.` })) });
    assert(result.ok);
    assert.equal(result.cleanup?.applied.length, 2);
    const saved = manager.getEntry(manager.getLeafId()!);
    assert(saved?.type === "custom");
    const data = structuredClone(saved.data) as { toolResultCleanup: Record<string, unknown>[] };
    data.toolResultCleanup[0]!.sourceRefs = malformed;
    api.appendEntry(saved.customType, data);
    const projected = project(manager.buildContextEntries());
    assert.equal(projected.memory.slots[0]!.text, "Persist independently valid memory.");
    assert.deepEqual(projected.cleanup.map(d => d.entryId), [ids[1]]);
    assert(projected.unavailable.includes(`${ids[0]}:0`));
    assert(JSON.stringify(effectiveActive(projected, true)).includes(bodies[0]!));
  });
}

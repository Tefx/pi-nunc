import { test } from "node:test";
import { semanticEvidence } from "../../bench/live/scenarios.js";
import assert from "node:assert/strict";
import type { Context } from "@earendil-works/pi-ai";
import { legalCuts, mainContext, maintain, validateInterruptedToolBatch } from "../../src/engine/index.js";
import { reduceToolBodies } from "../../src/engine/request.js";
import { chooseCut, messageTokens } from "../../src/engine/accounting.js";
import type { ActiveEntry } from "../../src/engine/index.js";
import { answer, assistant, input, noChange, responder, sourceRecords, tool, user } from "./fixtures.js";

test("complete effective source includes pending latest user, custom messages, full tool body/arguments/status", async () => {
  const source = await input();
  const body = "head" + "exact evidence ".repeat(600) + "tail";
  source.active = [user("old", "old"), assistant("calls", [
    { type: "thinking", thinking: "hypothesis" },
    { type: "toolCall", id: "call1", name: "read", arguments: { path: "/fixture/entire.txt", nested: { exact: "arg".repeat(800) } } },
  ]), tool("result", "call1", body), { entryId: "custom", sourceRole: "custom", messages: [{ role: "user", content: "An injected effective observation", timestamp: 0 }] }, user("pending", "Latest user correction, not yet sent")];
  const resultMessage = source.active[2]!.messages[0]!;
  assert(resultMessage.role === "toolResult"); resultMessage.isError = true;
  const before = structuredClone(source.active);
  const main = mainContext(source.fixed, source.memory.slots, source.active);
  assert.deepEqual(source.memory.slots.length ? main.messages.slice(0, -1) : main.messages, source.active.flatMap(e => e.messages));
  const result = await maintain(source, async request => {
    const records = sourceRecords(request.context);
    assert.deepEqual(records.map(({ entryId, sourceRole, messages }) => ({ entryId, sourceRole, messages })), before.map(e => ({ ...e, messages: e.messages.map(semanticEvidence) })));
    assert.deepEqual(request.context.tools, []);
    return answer(noChange, request.model);
  });
  assert(result.ok, result.ok ? "" : result.message);
  assert.deepEqual(result.observations.omissions, []);
  assert.deepEqual(result.candidate.kept, before.slice(before.findIndex(e => e.entryId === result.candidate.firstKeptEntryId)));
  assert.deepEqual(source.active, before);
});

test("parallel tool results cannot be separated from their calls, including interleaved custom records", () => {
  const entries = [user("u", "start"), assistant("a", [{ type: "toolCall", id: "x", name: "read", arguments: {} }, { type: "toolCall", id: "y", name: "read", arguments: {} }]), tool("y", "y", "out"), user("injected", "correction"), tool("x", "x", "out"), assistant("next", [{ type: "text", text: "finish" }])];
  assert.deepEqual(legalCuts(entries), [1, 5]);
});

test("native tool batches reject interruptions even when the archival associations eventually close", () => {
  const start = user("open", "start").messages[0]!;
  const call = assistant("call", [{ type: "toolCall", id: "x", name: "read", arguments: {} },
    { type: "toolCall", id: "y", name: "read", arguments: {} }]).messages[0]!;
  const first = tool("first", "y", "out").messages[0]!;
  const last = tool("last", "x", "out").messages[0]!;
  const next = user("next", "follow up").messages[0]!;
  const done = assistant("done", [{ type: "text", text: "done" }]).messages[0]!;
  for (const suffix of [[], [next, last], [done, last]]) {
    assert.throws(() => validateInterruptedToolBatch([start, call, first, ...suffix]), { code: "INPUT", message: /Unresolved tool calls: x/ });
  }
  assert.doesNotThrow(() => validateInterruptedToolBatch([start, call, first, { role: "system", content: "hint", timestamp: 0 }, last, next, call, last, first]));
});

test("maintenance transcript preserves tool argument parse errors without inventing arguments", async () => {
  const source = await input();
  source.active = [user("u", "start"), assistant("call", [{ type: "toolCall", id: "x", name: "read", arguments: {},
    argumentsError: "Invalid JSON at column 7" }]), tool("result", "x", "reported error")];
  const result = await maintain(source, async request => {
    assert.deepEqual(sourceRecords(request.context).find(record => record.entryId === "call")?.messages[0]?.content,
      source.active[1]!.messages[0]!.content);
    return answer();
  });
  assert(result.ok);
});

test("host-path retained-boundary restrictions cannot resurrect earlier compactions or override tool legality", async () => {
  const source = await input(); source.eligibleKeptEntryIds = ["latest"];
  const result = await maintain(source, responder()); assert(result.ok); assert.equal(result.candidate.firstKeptEntryId, "latest");
  source.eligibleKeptEntryIds = [];
  const none = await maintain(source, responder()); assert(!none.ok); assert.equal(none.code, "CAPACITY");
  source.eligibleKeptEntryIds = ["unseen"];
  const invalid = await maintain(source, responder()); assert(!invalid.ok); assert.equal(invalid.code, "INPUT");
  source.active = [user("u", "u"), assistant("c", [{ type: "toolCall", id: "x", name: "read", arguments: {} }]), tool("r", "x", "out")];
  source.eligibleKeptEntryIds = ["r"];
  const orphan = await maintain(source, responder()); assert(!orphan.ok); assert.equal(orphan.code, "CAPACITY");
});

test("engine rounds the retained target to a whole tool unit and permits long-task split at an assistant", async () => {
  const source = await input(); source.config.keepRecentFraction = 0.08;
  source.active = [user("start", "long task".repeat(1000)), assistant("call", [{ type: "toolCall", id: "x", name: "read", arguments: {} }]), tool("result", "x", "recent".repeat(200))];
  const result = await maintain(source, responder());
  assert(result.ok, result.ok ? "" : result.message);
  assert.equal(result.candidate.firstKeptEntryId, "call");
  assert.deepEqual(result.candidate.retiredEntryIds, ["start"]);
  assert.deepEqual(result.candidate.kept, source.active.slice(1));
});

test("an unfinished later turn retains its user when a turn-aligned boundary is feasible", async () => {
  const source = await input();
  const active = [user("previous", "previous request"), assistant("finished", [{ type: "text", text: "done" }]),
    user("current", "current requirements".repeat(100)),
    assistant("call", [{ type: "toolCall", id: "x", name: "read", arguments: {} }]), tool("result", "x", "observation")];
  const lastUserIndex = 2;
  const keepTarget = active.slice(lastUserIndex).flatMap(e => e.messages).reduce((sum, message) => sum + messageTokens(message), 0);
  const trigger = active.flatMap(e => e.messages).reduce((sum, message) => sum + messageTokens(message), 0) + source.config.growthTokens;
  assert.equal(chooseCut(active, legalCuts(active), 0, 0, keepTarget, trigger, source.config).cut, lastUserIndex);
  const smallerTarget = active.slice(lastUserIndex + 1).flatMap(e => e.messages).reduce((sum, message) => sum + messageTokens(message), 0);
  const infeasibleTrigger = smallerTarget + source.config.growthTokens;
  assert.equal(chooseCut(active, legalCuts(active), 0, 0, smallerTarget, infeasibleTrigger, source.config).cut, lastUserIndex + 1);
  active.push(assistant("final", [{ type: "text", text: "completed" }]));
  const completedTarget = active.slice(lastUserIndex + 1).flatMap(e => e.messages).reduce((sum, message) => sum + messageTokens(message), 0);
  assert.equal(chooseCut(active, legalCuts(active), 0, 0, completedTarget, trigger + completedTarget, source.config).cut, lastUserIndex + 1);
});

test("an oversized unfinished turn releases alignment while an in-target turn may retain a small preceding response", async () => {
  const source = await input();
  const active = [user("previous", "previous request"), assistant("completed", [{ type: "text", text: "completed response" }]),
    user("current", "current requirements".repeat(100)),
    assistant("call", [{ type: "toolCall", id: "x", name: "read", arguments: {} }]), tool("result", "x", "observation")];
  const size = (cut: number) => active.slice(cut).flatMap(e => e.messages).reduce((n, m) => n + messageTokens(m), 0);
  const keepTarget = size(3);
  const trigger = size(1) + source.config.growthTokens;
  assert(size(2) > keepTarget);
  assert.equal(chooseCut(active, legalCuts(active), 0, 0, keepTarget, trigger, source.config).cut, 3);
  assert.equal(chooseCut(active, legalCuts(active), 0, 0, keepTarget, trigger - 1, source.config).cut, 3);
  const smallIncrement = size(1) - size(2);
  const roomyTarget = size(2);
  assert.equal(chooseCut(active, legalCuts(active), 0, smallIncrement, roomyTarget, trigger + smallIncrement, source.config).cut, 1);
  assert.equal(chooseCut(active, legalCuts(active), 0, 0, roomyTarget, trigger, source.config).cut, 2);
});

const invalidSources: ActiveEntry[][] = [
  [user("u", "u"), tool("r", "missing", "orphan")],
  [assistant("a", [{ type: "toolCall", id: "x", name: "read", arguments: {} }]), tool("r", "x", "out", "write")],
  [assistant("a", [{ type: "toolCall", id: "x", name: "read", arguments: {} }]), tool("r", "x", "out"), tool("r2", "x", "duplicate")],
  [user("u", "u"), assistant("a", [{ type: "toolCall", id: "x", name: "read", arguments: {} }])],
  [assistant("a", [{ type: "toolCall", id: "x", name: "read", arguments: {} }, { type: "toolCall", id: "x", name: "read", arguments: {} }]), tool("r", "x", "out")],
  [assistant("a1", [{ type: "toolCall", id: "x", name: "read", arguments: {} }]), assistant("a2", [{ type: "toolCall", id: "x", name: "read", arguments: {} }]), tool("r", "x", "out")],
  [user("dup", "u"), user("dup", "u")],
  [{ entryId: "empty", sourceRole: "custom", messages: [] }, user("u", "u")],
];
for (const [i, active] of invalidSources.entries()) test(`unusable association/projection ${i} is rejected before service call`, async () => {
  const source = await input(); source.active = active;
  const result = await maintain(source, async () => { assert.fail("must not call provider"); });
  assert(!result.ok); assert.equal(result.code, "INPUT"); assert.equal(result.observations.requests, 0);
});

test("Stage 1 shortens an oversized retiring tool result and preserves the retained suffix", async () => {
  const source = await input();
  const giant = "FIRST" + "x".repeat(320000) + "LAST";
  source.active = [user("u", "original requirement"), assistant("call", [{ type: "toolCall", id: "x", name: "read", arguments: { required: "intact" } }]), tool("giant", "x", giant), user("latest", "newest correction, preserve me")];
  const original = structuredClone(source.active);
  const result = await maintain(source, async request => {
    const records = sourceRecords(request.context);
    const record = records.find(r => r.entryId === "giant")!;
    const message = record.messages[0]!;
    assert(message.role === "toolResult"); assert.equal(message.toolCallId, "x");
    const text = message.content[0]!; assert(text.type === "text");
    assert(text.text.startsWith("FIRST")); assert(text.text.endsWith("LAST")); assert(text.text.length < giant.length);
    assert(text.text.includes(`\n[Nunc omitted ${giant.length - 2000} middle code points from this maintenance request for capacity; the main agent received this tool output in the live turn, while the omitted middle was not shown to maintenance]\n`));
    assert.deepEqual(records.find(r => r.entryId === "call")!.messages, original[1]!.messages.map(semanticEvidence));
    assert.deepEqual(records.find(r => r.entryId === "latest")!.messages, original[3]!.messages.map(semanticEvidence));
    return answer(noChange, request.model);
  });
  assert(result.ok, result.ok ? "" : result.message);
  assert.deepEqual(result.observations.omissions, [{ entryId: "giant", messageIndex: 0, blockIndex: 0, toolCallId: "x", headChars: 1000, tailChars: 1000, omittedCodePoints: giant.length - 2000 }]);
  const accounting = result.observations.accounting!;
  assert(accounting.fullExtractionTokens > accounting.extractionInputLimit);
  assert(accounting.extractionTokens < accounting.extractionInputLimit);
  assert.deepEqual(source.active, original);
  assert.deepEqual(result.candidate.kept, original.slice(3));
});

test("Stage 1's strict Unicode threshold shares untouched entries and never splits a surrogate pair", () => {
  const astral = "\u{1F989}", boundary = astral.repeat(4000);
  const long = astral.repeat(1000) + "m".repeat(2001) + astral.repeat(1000);
  const mixed = tool("mixed", "mixed", long);
  const mixedMessage = mixed.messages[0]!;
  assert(mixedMessage.role === "toolResult");
  mixedMessage.content.push({ type: "image", mimeType: "image/png", data: "AAAA" });
  const active = [tool("at-limit", "exact", boundary), tool("over-limit", "large", long), mixed, tool("retained", "keep", long)];
  const projected = reduceToolBodies(active, 1000, { cut: 3 });
  assert.equal(projected.source[0], active[0]);
  assert.notEqual(projected.source[1], active[1]);
  assert.equal(projected.source[2], active[2]);
  assert.equal(projected.source[3], active[3]);
  assert.deepEqual(projected.omissions.map(({ entryId, omittedCodePoints }) => ({ entryId, omittedCodePoints })),
    [{ entryId: "over-limit", omittedCodePoints: 2001 }]);
  const block = projected.source[1]?.messages[0]?.content[0];
  assert(typeof block !== "string" && block?.type === "text");
  assert(block.text.startsWith(astral.repeat(1000) + "\n[Nunc omitted 2001"));
  assert(block.text.endsWith("]\n" + astral.repeat(1000)));
  assert.deepEqual(active[1]?.messages[0]?.content, [{ type: "text", text: long }]);
});

test("explicit extraction overhead activates auto reduction even when the raw heuristic fits", async () => {
  const source = await input();
  source.active = [user("u", "original requirement"), assistant("call", [{ type: "toolCall", id: "x", name: "read", arguments: { required: "intact" } }]), tool("body", "x", "HEAD" + "x".repeat(20000) + "TAIL"), user("latest", "latest correction")];
  const original = structuredClone(source.active);
  const baseline = await maintain(source, responder());
  assert(baseline.ok);
  assert.deepEqual(baseline.observations.omissions, []);
  const accounting = baseline.observations.accounting!;
  source.config.extraction.extraInputTokens = accounting.extractionInputLimit - accounting.fullExtractionTokens + 1;
  let calls = 0;
  const recovered = await maintain(source, async request => {
    calls++;
    const records = sourceRecords(request.context);
    const body = records.find(r => r.entryId === "body")!.messages[0]!;
    assert(body.role === "toolResult");
    assert(body.content[0]?.type === "text");
    assert.match(body.content[0].text, /Nunc omitted/);
    for (const id of ["u", "call", "latest"]) assert.deepEqual(records.find(r => r.entryId === id)!.messages, original.find(e => e.entryId === id)!.messages.map(semanticEvidence));
    return answer(noChange, request.model);
  });
  assert(recovered.ok, recovered.ok ? "" : recovered.message);
  assert.equal(calls, 1);
  assert.equal(recovered.observations.omissions.length, 1);
  assert(recovered.observations.accounting!.fullExtractionTokens > recovered.observations.accounting!.extractionInputLimit);
  assert.deepEqual(source.active, original);
  source.config.extraction.toolResults = "full";
  const strict = await maintain(source, async () => { assert.fail("explicit full mode cannot reduce or dispatch"); });
  assert(!strict.ok);
  assert.equal(strict.code, "CAPACITY");
  assert.equal(strict.observations.requests, 0);
});

test("full mode refuses oversized tool source; auto cannot truncate user instructions or tool arguments", async () => {
  for (const mode of ["full", "auto"] as const) {
    const source = await input(); source.config.extraction.toolResults = mode;
    source.active = [user("u", mode === "auto" ? "u".repeat(320000) : "u"), assistant("call", [{ type: "toolCall", id: "x", name: "read", arguments: {} }]), tool("r", "x", "x".repeat(mode === "full" ? 320000 : 10)), user("last", "recent")];
    const result = await maintain(source, async () => { assert.fail("capacity failure must precede dispatch"); });
    assert(!result.ok); assert.equal(result.code, "CAPACITY"); assert.equal(result.observations.requests, 0); assert.deepEqual(result.observations.omissions, []);
  }
  const source = await input();
  source.active = [user("u", "u"), assistant("call", [{ type: "toolCall", id: "x", name: "read", arguments: { exact: "a".repeat(320000) } }]), tool("r", "x", "small"), user("last", "recent")];
  const result = await maintain(source, responder()); assert(!result.ok); assert.equal(result.code, "CAPACITY");
});

test("supported native images remain real blocks associated with their source; no media placeholders", async () => {
  const source = await input(); source.config.imageTokens = 1200;
  const image = { type: "image" as const, data: "aGVsbG8=", mimeType: "image/png" };
  source.active[2]!.messages = [{ role: "user", content: [{ type: "text", text: "What changed here?" }, image], timestamp: 0 }];
  const { signal, ...snapshot } = source;
  const before = structuredClone(snapshot);
  let dispatched: { context: Context; before: Context } | undefined;
  const result = await maintain(source, async request => {
    assert(request.context.messages[0]);
    const content = request.context.messages[0].content; assert(Array.isArray(content));
    assert.deepEqual(content.filter(b => b.type === "image"), [image]);
    dispatched = { context: request.context, before: structuredClone(request.context) };
    return answer({ ...noChange, add: [{ key: "note", text: "Image remains in K" }], priority: ["note"] }, request.model);
  });
  assert(result.ok, result.ok ? "" : result.message);
  const { signal: afterSignal, ...after } = source;
  assert.deepEqual(after, before);
  assert.equal(afterSignal, signal);
  assert(dispatched);
  assert.deepEqual(dispatched.context, dispatched.before);
  assert.deepEqual(result.candidate.memory.slots, [{ id: "s1", text: "Image remains in K" }]);
  assert.deepEqual(result.candidate.kept.at(-1)!.messages, source.active[2]!.messages);
  assert.notEqual(result.candidate.kept.at(-1)!.messages[0], source.active[2]!.messages[0]);
  delete source.config.imageTokens;
  const noBudget = await maintain(source, responder()); assert(noBudget.ok, noBudget.ok ? "" : noBudget.message);
  assert.deepEqual(noBudget.candidate.kept.at(-1)!.messages, source.active[2]!.messages);
  source.config.imageTokens = 1_000_000;
  const tooLarge = await maintain(source, responder()); assert(!tooLarge.ok); assert.equal(tooLarge.code, "CAPACITY");
  assert.equal(tooLarge.observations.requests, 0);
  source.config.imageTokens = 1200; source.model.input = ["text"];
  const noModel = await maintain(source, responder()); assert(!noModel.ok); assert.equal(noModel.code, "UNSUPPORTED_INPUT");
});

test("reduction of extraction K never rewrites the original retained tool body", async () => {
  const source = await input();
  source.active = [user("old", "old"), assistant("bc", [{ type: "toolCall", id: "b", name: "read", arguments: {} }]), tool("br", "b", "b".repeat(320000)),
    user("recent", "latest requirements"), assistant("kc", [{ type: "toolCall", id: "k", name: "read", arguments: {} }]), tool("kr", "k", "\u{1F989}".repeat(900)), user("latest", "correction")];
  source.eligibleKeptEntryIds = ["recent"];
  const first = await maintain(source, responder());
  assert(first.ok); assert.deepEqual(first.observations.omissions.map(o => o.entryId), ["br"]);
  source.config.extraction.inputLimit = first.observations.accounting!.extractionTokens + source.config.extraction.safetyTokens - 1;
  const result = await maintain(source, async request => {
    const records = sourceRecords(request.context); const kr = records.find(r => r.entryId === "kr")!;
    assert.equal(kr.region, "K");
    assert.notDeepEqual(kr.messages, source.active[5]!.messages);
    return answer(noChange, request.model);
  });
  assert(result.ok, result.ok ? "" : result.message);
  assert(result.observations.omissions.some(o => o.entryId === "kr" && o.omittedCodePoints === 500));
  assert.deepEqual(result.candidate.kept.find(e => e.entryId === "kr")!.messages, source.active[5]!.messages);
});

test("unrepresentable tool arguments and malformed F cannot be silently lost during transcript serialization", async () => {
  for (const value of [undefined, NaN, () => {}]) {
    const source = await input();
    source.active = [user("u", "u"), assistant("c", [{ type: "toolCall", id: "x", name: "read", arguments: { invalid: value } as any }]), tool("r", "x", "out"), user("last", "last")];
    const result = await maintain(source, responder()); assert(!result.ok); assert.equal(result.code, "INPUT");
    assert.equal(result.observations.requests, 0);
  }
  const source = await input(); Object.assign(source.fixed.tools[0]!, { parameters: null });
  const invalid = await maintain(source, responder()); assert(!invalid.ok); assert.equal(invalid.code, "INPUT");
});

test("unsupported block and old compaction in R fail explicitly", async () => {
  const source = await input();
  // Simulate untrusted JS/custom-extension data at the public typed boundary.
  Object.assign(source.active[2]!.messages[0]!, { content: [{ type: "audio", data: "audio bytes" }] });
  const result = await maintain(source, responder()); assert(!result.ok); assert.equal(result.code, "UNSUPPORTED_INPUT");
  Object.assign(source.active[2]!, { sourceRole: "compaction" });
  const old = await maintain(source, responder()); assert(!old.ok); assert.equal(old.code, "INPUT");
});

test("sequential completed tool calls can reuse the same tool call ID across turns without breaking maintenance or cut legality", async () => {
  const source = await input();
  source.config.keepRecentFraction = 0.35;
  source.active = [
    user("u1", "First turn inquiry: " + "a".repeat(1000)),
    assistant("a1", [{ type: "toolCall", id: "call1", name: "read", arguments: { path: "first.txt" } }]),
    tool("r1", "call1", "First result body: " + "1".repeat(500)),
    assistant("ans1", [{ type: "text", text: "First turn complete." }]),
    user("u2", "Second turn inquiry: " + "b".repeat(1000)),
    assistant("a2", [{ type: "toolCall", id: "call1", name: "read", arguments: { path: "second.txt" } }]),
    tool("r2", "call1", "Second result body: " + "2".repeat(500)),
    assistant("ans2", [{ type: "text", text: "Second turn complete." }]),
    user("latest", "Third turn recent instructions: " + "c".repeat(500)),
  ];

  const cuts = legalCuts(source.active);
  // Entry indices:
  // 0: u1, 1: a1, 2: r1, 3: ans1, 4: u2, 5: a2, 6: r2, 7: ans2, 8: latest
  // Legal cut boundaries where pending.size === 0:
  // After r1 (before ans1, index 3), before u2 (index 4), after ans1 (before u2),
  // after r2 (before ans2, index 7), before latest (index 8).
  // Indices 1 (between u1 and a1) is pending 0, so cut at 1.
  // Neither index 2 (inside call1 pair 1) nor index 6 (inside call1 pair 2) may be cuts!
  assert(!cuts.includes(2), "cut cannot separate a1 call from r1 result");
  assert(!cuts.includes(6), "cut cannot separate a2 call from r2 result");
  assert(cuts.includes(3), "cut after completed first tool call pair is legal");
  assert(cuts.includes(4), "cut between turns is legal");
  assert(cuts.includes(7), "cut after completed second tool call pair is legal");
  assert(cuts.includes(8), "cut before latest user is legal");

  const result = await maintain(source, async request => {
    const records = sourceRecords(request.context);
    const r1 = records.find(r => r.entryId === "r1");
    const r2 = records.find(r => r.entryId === "r2");
    assert(r1 && r2, "both tool result occurrences must be in transcript");
    const a1 = records.find(r => r.entryId === "a1");
    const a2 = records.find(r => r.entryId === "a2");
    assert.deepEqual((a1?.messages[0]?.content as any[])?.find(b => b.type === "toolCall")?.arguments, { path: "first.txt" });
    assert.deepEqual((a2?.messages[0]?.content as any[])?.find(b => b.type === "toolCall")?.arguments, { path: "second.txt" });
    return responder()(request);
  });
  assert(result.ok, result.ok ? "" : result.message);
  assert(result.candidate.kept.length > 0);
  assert(!result.candidate.retiredEntryIds.includes("r2"), "recent second tool pair retained");
});

test("tool reduction preserves distinct omissions when multiple tool results reuse the same call ID", async () => {
  const source = await input();
  const giant1 = "AAAA" + "1".repeat(320000) + "ZZZZ";
  const giant2 = "BBBB" + "2".repeat(320000) + "YYYY";
  source.active = [
    user("u1", "Start task"),
    assistant("a1", [{ type: "toolCall", id: "shared-id", name: "read", arguments: { path: "one.txt" } }]),
    tool("r1", "shared-id", giant1),
    assistant("ans1", [{ type: "text", text: "Finished one." }]),
    user("u2", "Next task"),
    assistant("a2", [{ type: "toolCall", id: "shared-id", name: "read", arguments: { path: "two.txt" } }]),
    tool("r2", "shared-id", giant2),
    user("latest", "Keep recent work"),
  ];
  const { source: reduced, omissions } = reduceToolBodies(source.active, 200);
  assert.equal(omissions.length, 2);
  assert.equal(omissions[0]?.entryId, "r1");
  assert.equal(omissions[0]?.toolCallId, "shared-id");
  assert.equal(omissions[1]?.entryId, "r2");
  assert.equal(omissions[1]?.toolCallId, "shared-id");
  assert.notEqual(omissions[0]?.entryId, omissions[1]?.entryId);
  assert.equal(omissions[0]?.omittedCodePoints, giant1.length - 400);
  assert.equal(omissions[1]?.omittedCodePoints, giant2.length - 400);
});

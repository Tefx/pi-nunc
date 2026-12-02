import { test } from "node:test";
import assert from "node:assert/strict";
import {
  applyPatch,
  applyToolResultCleanup,
  cleanTerminalText,
  compactInvarDocToc,
  decodeInvarDocToc,
  decideToolResultCleanup,
  emptyMemory,
  formatBoilerplateMarker,
  formatDeduplicateMarker,
  formatOmitMarker,
  formatReplaceMarker,
  formatTocMarker,
  isMemoryUnchanged,
  KNOWN_LAUNCH_BOILERPLATES,
  losslessCompactJson,
  maintain,
  parsePatch,
  type ActiveEntry,
  type CleanupDecisionOptions,
  type Memory,
  type ToolResultDecision,
  type ToolResultEdit,
} from "../../src/engine/index.js";
import { extractionContext, readSourceRecords, reduceToolBodies } from "../../src/engine/request.js";
import { memoryPlan, requestTokens, mainPlanningEstimate } from "../../src/engine/accounting.js";
import { activeUsageObservation } from "../../src/engine/calibration.js";
import { messageTextContent } from "../../src/engine/cleanup.js";
import { answer, input, responder, tool, user, assistant, sourceRecords } from "./fixtures.js";

for (const reduced of [false, true]) test(`capacity suppresses cleanup candidates on ${reduced ? "reduced" : "full"} source and rejects unsolicited edits`, async () => {
  const value = await input();
  value.active = [user("old", "Older source"),
    assistant("large-call", [{ type: "toolCall", id: "big", name: "read", arguments: {} }]),
    tool("large-body", "big", "unreduced evidence ".repeat(1500)),
    user("current", "Keep current work"),
    assistant("small-call", [{ type: "toolCall", id: "small", name: "read", arguments: {} }]),
    tool("small-body", "small", "x".repeat(450))];
  value.eligibleKeptEntryIds = ["current"];
  value.eligibleUsageEntryIds = [];
  value.cleanupCandidateScope = [{ entryId: "small-body", messageIndex: 0 }];
  value.config.extraction.toolResults = "auto";
  const plan = memoryPlan(value.fixed, value.model, value.config, value.memory.slots);
  const candidate = reduced ? reduceToolBodies(value.active, value.config.extraction.headTailChars) : { source: value.active, omissions: [] };
  const withCandidates = extractionContext(value, 3, plan.organizingTarget, candidate.source, candidate.omissions);
  const without = extractionContext(value, 3, plan.organizingTarget, candidate.source, candidate.omissions, undefined, false);
  const tokens = requestTokens(without);
  assert(requestTokens(withCandidates) > tokens);
  value.config.extraction.inputLimit = tokens + value.config.extraction.safetyTokens;
  const result = await maintain(value, async request => {
    const message = request.context.messages[0]!; assert(Array.isArray(message.content));
    const records = message.content.flatMap(block => block.type === "text" ? readSourceRecords(block.text) : []);
    const fm = records.find(record => record.source === "F/M")!;
    assert.equal("omissions" in fm, false);
    assert.equal(message.content.some(block => block.type === "text" && block.text.startsWith('{"cleanupCandidates":')), false);
    assert(!JSON.stringify(request.context.systemPrompt).includes("You may include toolResultEdits for the supplied eligible candidates."));
    assert.equal(JSON.stringify(request.context).includes("[Nunc omitted"), reduced);
    return answer({ add: [{ key: "note", text: "Continue current work with complete evidence." }], remove: [], priority: ["note"], required: ["note"], toolResultEdits: [{ entryId: "small-body", messageIndex: 0, action: "omit" }] }, request.model);
  });
  assert(result.ok, result.ok ? "" : result.message);
  assert.equal(result.observations.requests, 1);
  assert.equal(result.observations.omissions.length, reduced ? 1 : 0);
  assert.equal(result.observations.accounting!.extractionTokens, tokens);
  assert.equal(result.candidate.toolResultCleanup!.applied.length, 0);
  assert.equal(result.candidate.toolResultCleanup!.skipped.length, 1);
  assert.equal(result.candidate.toolResultCleanup!.skipped[0]!.reason, "not_in_candidate_scope");
  assert.equal(messageText(result.candidate.kept.at(-1)!.messages[0]!), "x".repeat(450));
});

function messageText(msg: ActiveEntry["messages"][number]): string {
  if (typeof msg.content === "string") return msg.content;
  const first = msg.content[0];
  if (first && typeof first === "object" && "text" in first && typeof first.text === "string") {
    return first.text;
  }
  return "";
}


test("parsePatch accepts optional toolResultEdits and maintains backwards compatibility with 4 fields", () => {
  const mem: Memory = { version: 1, slots: [{ id: "s1", text: "Note" }], nextId: 2 };
  // Old 4-field patch
  const oldPatch = parsePatch({ add: [], remove: [], priority: ["s1"], required: [] }, mem);
  assert.equal(oldPatch.toolResultEdits, undefined);

  // New patch with toolResultEdits
  const edits: ToolResultEdit[] = [{
    entryId: "e1",
    messageIndex: 0,
    action: "omit",
  }];
  const newPatch = parsePatch({ add: [], remove: [], priority: ["s1"], required: [], toolResultEdits: edits }, mem);
  assert.deepEqual(newPatch.toolResultEdits, edits);

  // Invalid key still fails
  assert.throws(() => parsePatch({ add: [], remove: [], priority: ["s1"], required: [], unknownKey: true }, mem), (err: any) => err.code === "RESPONSE");
});

test("isMemoryUnchanged correctly compares memory slots", () => {
  const m1: Memory = { version: 1, slots: [{ id: "s1", text: "Alpha" }, { id: "s2", text: "Beta" }], nextId: 3 };
  const m2: Memory = { version: 1, slots: [{ id: "s1", text: "Alpha" }, { id: "s2", text: "Beta" }], nextId: 4 };
  const m3: Memory = { version: 1, slots: [{ id: "s1", text: "Alpha" }, { id: "s2", text: "Beta Modified" }], nextId: 3 };
  const m4: Memory = { version: 1, slots: [{ id: "s1", text: "Alpha" }], nextId: 3 };

  assert.equal(isMemoryUnchanged(m1, m2), true);
  assert.equal(isMemoryUnchanged(m1, m3), false);
  assert.equal(isMemoryUnchanged(m1, m4), false);
});

test("semantic omit and replace apply uniform markers and calculate net savings", () => {
  const longText1 = "A".repeat(500);
  const longText2 = "B".repeat(500);
  const t1 = tool("t1", "c1", longText1);
  const t2 = tool("t2", "c2", longText2);
  const active = [t1, t2];
  const memBefore: Memory = { version: 1, slots: [], nextId: 1 };
  const memAfter: Memory = { version: 1, slots: [{ id: "s1", text: "New goal" }], nextId: 2 };

  const edits: ToolResultEdit[] = [
    { entryId: "t1", messageIndex: 0, action: "omit" },
    { entryId: "t2", messageIndex: 0, action: "replace", text: "Summary of B" },
  ];

  const result = decideToolResultCleanup({
    active,
    candidateScope: [{ entryId: "t1", messageIndex: 0 }, { entryId: "t2", messageIndex: 0 }],
    retainedEntries: active,
    initialMemory: memBefore,
    finalMemory: memAfter,
    semanticEdits: edits,
  });

  assert.equal(result.skipped.length, 0);
  assert.equal(result.applied.length, 2);

  const omitDecision = result.applied.find(d => d.entryId === "t1");
  assert(omitDecision);
  assert.equal(omitDecision.kind, "semantic");
  assert.equal(omitDecision.action, "omit");
  assert.equal(omitDecision.text, formatOmitMarker({ entryId: "t1", messageIndex: 0 }));
  assert.equal(omitDecision.netSavings, longText1.length - omitDecision.text.length);

  const replaceDecision = result.applied.find(d => d.entryId === "t2");
  assert(replaceDecision);
  assert.equal(replaceDecision.kind, "semantic");
  assert.equal(replaceDecision.action, "replace");
  assert.equal(replaceDecision.text, formatReplaceMarker({ entryId: "t2", messageIndex: 0 }, "Summary of B"));
  assert.equal(replaceDecision.netSavings, longText2.length - replaceDecision.text.length);

  // Test applyToolResultCleanup projection
  const projected = applyToolResultCleanup(active, result.applied);
  assert.equal(projected.length, 2);
  assert.equal(messageText(projected[0]!.messages[0]!), omitDecision.text);
  assert.equal(messageText(projected[1]!.messages[0]!), replaceDecision.text);
  // Original active entries must not be mutated
  assert.equal(messageText(active[0]!.messages[0]!), longText1);
  assert.equal(messageText(active[1]!.messages[0]!), longText2);
});

test("memoryRefs are mapped to final slot IDs and budget-dropped slots skip only dependent edits", () => {
  const t1 = tool("t1", "c1", "X".repeat(300));
  const t2 = tool("t2", "c2", "Y".repeat(300));
  const active = [t1, t2];

  const memBefore: Memory = { version: 1, slots: [{ id: "s1", text: "Existing" }], nextId: 2 };
  // Simulated applyPatch: 'new-kept' was kept as s2, 'new-dropped' was dropped due to budget
  const memAfter: Memory = { version: 1, slots: [{ id: "s1", text: "Existing" }, { id: "s2", text: "Kept added" }], nextId: 3 };
  const keyToSlotMap = new Map([["new-kept", "s2"], ["s1", "s1"]]);
  const retainedKeys = new Set(["s1", "new-kept"]);

  const edits: ToolResultEdit[] = [
    { entryId: "t1", messageIndex: 0, action: "replace", text: "Depends on kept", memoryRefs: ["new-kept"] },
    { entryId: "t2", messageIndex: 0, action: "replace", text: "Depends on dropped", memoryRefs: ["new-dropped"] },
  ];

  const result = decideToolResultCleanup({
    active,
    candidateScope: [{ entryId: "t1", messageIndex: 0 }, { entryId: "t2", messageIndex: 0 }],
    retainedEntries: active,
    initialMemory: memBefore,
    finalMemory: memAfter,
    keyToSlotMap,
    retainedKeys,
    semanticEdits: edits,
  });

  assert.equal(result.applied.length, 1);
  assert.equal(result.applied[0]!.entryId, "t1");
  assert.deepEqual(result.applied[0]!.memoryRefs, ["s2"]); // mapped from new-kept to s2

  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0]!.entryId, "t2");
  assert.equal(result.skipped[0]!.reason, "missing_memory_dependency");
});

test("final M budget selection revokes only edits depending on dropped additions", () => {
  const before = emptyMemory();
  const patch = { add: [{ key: "kept", text: "Important note" }, { key: "dropped", text: "Optional note" }],
    remove: [], priority: ["kept", "dropped"], required: ["kept"],
    toolResultEdits: [
      { entryId: "a", messageIndex: 0, action: "omit", memoryRefs: ["kept"] },
      { entryId: "b", messageIndex: 0, action: "omit", memoryRefs: ["dropped"] },
    ] };
  const selected = applyPatch(before, patch, 1, slots => slots.length);
  assert.deepEqual(selected.memory.slots.map(s => s.text), ["Important note"]);
  const entries = [tool("a", "ca", "A".repeat(400)), tool("b", "cb", "B".repeat(400))];
  const result = decideToolResultCleanup({ active: entries, retainedEntries: entries,
    candidateScope: [{ entryId: "a", messageIndex: 0 }, { entryId: "b", messageIndex: 0 }],
    initialMemory: before, finalMemory: selected.memory, keyToSlotMap: selected.keyToSlotMap,
    retainedKeys: selected.retainedKeys, semanticEdits: selected.patch.toolResultEdits });
  assert.deepEqual(result.applied.map(d => [d.entryId, d.memoryRefs]), [["a", ["s1"]]]);
  assert.deepEqual(result.skipped.map(s => [s.entryId, s.reason]), [["b", "missing_memory_dependency"]]);
});

test("sourceRefs must point to fully retained non-omitted messages", () => {
  const t1 = tool("t1", "c1", "Z".repeat(300));
  const t2 = tool("t2", "c2", "W".repeat(300));
  const t3 = tool("t3", "c3", "V".repeat(300));
  const active = [t1, t2, t3];

  const memBefore: Memory = { version: 1, slots: [], nextId: 1 };
  const memAfter: Memory = { version: 1, slots: [{ id: "s1", text: "Goal" }], nextId: 2 };

  // t3 is retained and unedited; t2 is in retired entries (not in retainedEntries)
  const retainedEntries = [t1, t3];

  const edits: ToolResultEdit[] = [
    { entryId: "t1", messageIndex: 0, action: "replace", text: "Summary 1", sourceRefs: [{ entryId: "t3", messageIndex: 0 }] },
    { entryId: "t3", messageIndex: 0, action: "replace", text: "Summary 3", sourceRefs: [{ entryId: "t2", messageIndex: 0 }] }, // t2 retired
  ];

  const result = decideToolResultCleanup({
    active,
    candidateScope: [{ entryId: "t1", messageIndex: 0 }, { entryId: "t3", messageIndex: 0 }],
    retainedEntries,
    initialMemory: memBefore,
    finalMemory: memAfter,
    semanticEdits: edits,
  });

  // The edit of t3 is locally invalid; t3 stays full and t1 can rely on it.
  assert.deepEqual(result.applied.map(d => d.entryId), ["t1"]);
  assert.deepEqual(result.skipped.map(s => [s.entryId, s.reason]), [["t3", "missing_source_dependency"]]);
});

test("mutual source dependencies in same batch are both skipped", () => {
  const t1 = tool("t1", "c1", "A".repeat(300));
  const t2 = tool("t2", "c2", "B".repeat(300));
  const active = [t1, t2];

  const memBefore: Memory = { version: 1, slots: [], nextId: 1 };
  const memAfter: Memory = { version: 1, slots: [{ id: "s1", text: "Goal" }], nextId: 2 };

  const edits: ToolResultEdit[] = [
    { entryId: "t1", messageIndex: 0, action: "replace", text: "Note 1", sourceRefs: [{ entryId: "t2", messageIndex: 0 }] },
    { entryId: "t2", messageIndex: 0, action: "replace", text: "Note 2", sourceRefs: [{ entryId: "t1", messageIndex: 0 }] },
  ];

  const result = decideToolResultCleanup({
    active,
    candidateScope: [{ entryId: "t1", messageIndex: 0 }, { entryId: "t2", messageIndex: 0 }],
    retainedEntries: active,
    initialMemory: memBefore,
    finalMemory: memAfter,
    semanticEdits: edits,
  });

  assert.equal(result.applied.length, 0);
  assert.equal(result.skipped.length, 2);
  assert.equal(result.skipped[0]!.reason, "missing_source_dependency");
  assert.equal(result.skipped[1]!.reason, "missing_source_dependency");
});

test("mechanical deduplication protects keeper from same-batch semantic edits", () => {
  const identicalText = "Identical listing output:\n" + "file.txt\n".repeat(30);
  const call1 = assistant("call-1-entry", [{ type: "toolCall", id: "call-1", name: "find_files", arguments: { path: "." } }]);
  const t1 = tool("t1", "call-1", identicalText, "find_files");
  const call2 = assistant("call-2-entry", [{ type: "toolCall", id: "call-2", name: "find_files", arguments: { path: "." } }]);
  const t2 = tool("t2", "call-2", identicalText, "find_files");
  const active = [call1, t1, call2, t2];

  const memBefore: Memory = { version: 1, slots: [], nextId: 1 };
  const memAfter: Memory = { version: 1, slots: [{ id: "s1", text: "Goal" }], nextId: 2 };

  // Model attempts to omit the first occurrence (the mechanical keeper)
  const edits: ToolResultEdit[] = [
    { entryId: "t1", messageIndex: 0, action: "omit" },
  ];

  const result = decideToolResultCleanup({
    active,
    candidateScope: [{ entryId: "t1", messageIndex: 0 }, { entryId: "t2", messageIndex: 0 }],
    retainedEntries: active,
    initialMemory: memBefore,
    finalMemory: memAfter,
    semanticEdits: edits,
  });

  // t1 semantic edit is rejected because t1 is a protected keeper
  const t1Skipped = result.skipped.find(s => s.entryId === "t1");
  assert(t1Skipped);
  assert.equal(t1Skipped.reason, "keeper_protected");

  // t2 is mechanically deduplicated
  const t2Applied = result.applied.find(d => d.entryId === "t2");
  assert(t2Applied);
  assert.equal(t2Applied.kind, "mechanical");
  assert.equal(t2Applied.action, "deduplicate");
  assert.equal(t2Applied.text, formatDeduplicateMarker({ entryId: "t2", messageIndex: 0 }, { entryId: "t1", messageIndex: 0 }));

  // t1 is kept intact (not in applied)
  assert(!result.applied.some(d => d.entryId === "t1"));
});

test("duplicate or conflicting edits in the same batch are rejected", () => {
  const t1 = tool("t1", "c1", "D".repeat(400));
  const active = [t1];
  const memBefore: Memory = { version: 1, slots: [], nextId: 1 };
  const memAfter: Memory = { version: 1, slots: [{ id: "s1", text: "Goal" }], nextId: 2 };

  const edits: ToolResultEdit[] = [
    { entryId: "t1", messageIndex: 0, action: "omit" },
    { entryId: "t1", messageIndex: 0, action: "replace", text: "Conflict" },
  ];

  const result = decideToolResultCleanup({
    active,
    candidateScope: [{ entryId: "t1", messageIndex: 0 }],
    retainedEntries: active,
    initialMemory: memBefore,
    finalMemory: memAfter,
    semanticEdits: edits,
  });

  assert.equal(result.applied.length, 0);
  assert.equal(result.skipped.length, 2);
  assert(result.skipped.every(s => s.reason === "duplicate_edit"));
});

test("tool results with omissions cannot be semantically cleaned", () => {
  const t1 = tool("t1", "c1", "E".repeat(400));
  const active = [t1];
  const memBefore: Memory = { version: 1, slots: [], nextId: 1 };
  const memAfter: Memory = { version: 1, slots: [{ id: "s1", text: "Goal" }], nextId: 2 };

  const edits: ToolResultEdit[] = [
    { entryId: "t1", messageIndex: 0, action: "omit" },
  ];

  const result = decideToolResultCleanup({
    active,
    candidateScope: [{ entryId: "t1", messageIndex: 0 }],
    retainedEntries: active,
    initialMemory: memBefore,
    finalMemory: memAfter,
    semanticEdits: edits,
    omissions: [{
      entryId: "t1",
      messageIndex: 0,
      blockIndex: 0,
      toolCallId: "c1",
      omittedCodePoints: 200,
      headChars: 100,
      tailChars: 100,
    }],
  });

  assert.equal(result.applied.length, 0);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0]!.reason, "has_omissions");
});

test("tool results with non-text or outside candidate scope are rejected", () => {
  const t1: ActiveEntry = {
    entryId: "t1",
    sourceRole: "toolResult",
    messages: [{
      role: "toolResult",
      toolCallId: "c1",
      toolName: "read",
      isError: false,
      timestamp: 0,
      content: [
        { type: "text", text: "Image caption: " },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
    }],
  };
  const t2 = tool("t2", "c2", "Normal text ".repeat(30));
  const active = [t1, t2];

  const memBefore: Memory = { version: 1, slots: [], nextId: 1 };
  const memAfter: Memory = { version: 1, slots: [{ id: "s1", text: "Goal" }], nextId: 2 };

  const edits: ToolResultEdit[] = [
    { entryId: "t1", messageIndex: 0, action: "omit" },
    { entryId: "t2", messageIndex: 0, action: "omit" }, // t2 omitted from candidateScope
  ];

  const result = decideToolResultCleanup({
    active,
    candidateScope: [{ entryId: "t1", messageIndex: 0 }], // only t1 in scope
    retainedEntries: active,
    initialMemory: memBefore,
    finalMemory: memAfter,
    semanticEdits: edits,
  });

  assert.equal(result.applied.length, 0);
  const s1 = result.skipped.find(s => s.entryId === "t1");
  assert(s1);
  assert.equal(s1.reason, "non_text_content");

  const s2 = result.skipped.find(s => s.entryId === "t2");
  assert(s2);
  assert.equal(s2.reason, "not_in_candidate_scope");
});

test("invalid edit shapes are locally rejected without blocking legal M", () => {
  const t1 = tool("t1", "c1", "G".repeat(400));
  const active = [t1];
  const memBefore: Memory = { version: 1, slots: [], nextId: 1 };
  const memAfter: Memory = { version: 1, slots: [{ id: "s1", text: "Goal" }], nextId: 2 };

  const invalidEdits = [
    { entryId: "t1", messageIndex: 0, action: "unknown_action" },
    { entryId: "t1", messageIndex: 0, action: "replace", text: "" },
    { entryId: "t1", messageIndex: 0, action: "omit", text: "Illegal text for omit" },
    { entryId: "t1", messageIndex: 0, action: "omit", text: undefined },
    { entryId: "t1", messageIndex: 0, action: "replace", text: "Summary", sourceRefs: [{ entryId: "t1", messageIndex: 0, extra: "unexpected" }] },
    { entryId: "t1", messageIndex: -1, action: "omit" },
    { entryId: 123, messageIndex: 0, action: "omit" },
    { entryId: "t1", messageIndex: 0, action: "replace", text: "Valid text", memoryRefs: [123] },
  ];

  for (const edit of invalidEdits) {
    const result = decideToolResultCleanup({
      active,
      candidateScope: [{ entryId: "t1", messageIndex: 0 }],
      retainedEntries: active,
      initialMemory: memBefore,
      finalMemory: memAfter,
      semanticEdits: [edit],
    });
    assert.equal(result.applied.length, 0);
    assert.equal(result.skipped.length, 1);
    assert.equal(result.skipped[0]!.reason, "invalid_shape");
  }
});

test("edits without net savings are rejected", () => {
  const shortText = "ok"; // 2 characters
  const t1 = tool("t1", "c1", shortText);
  const active = [t1];
  const memBefore: Memory = { version: 1, slots: [], nextId: 1 };
  const memAfter: Memory = { version: 1, slots: [{ id: "s1", text: "Goal" }], nextId: 2 };

  // Omit marker is ~90 chars, which is longer than 2 chars!
  const edits: ToolResultEdit[] = [
    { entryId: "t1", messageIndex: 0, action: "omit" },
  ];

  const result = decideToolResultCleanup({
    active,
    candidateScope: [{ entryId: "t1", messageIndex: 0 }],
    retainedEntries: active,
    initialMemory: memBefore,
    finalMemory: memAfter,
    semanticEdits: edits,
  });

  assert.equal(result.applied.length, 0);
  assert.equal(result.skipped.length, 1);
  assert.equal(result.skipped[0]!.reason, "no_net_savings");
});

test("no cleanups applied when M is unchanged or feature is disabled", () => {
  const longText = "H".repeat(400);
  const t1 = tool("t1", "c1", longText);
  const active = [t1];
  const mem: Memory = { version: 1, slots: [{ id: "s1", text: "Same note" }], nextId: 2 };

  const edits: ToolResultEdit[] = [
    { entryId: "t1", messageIndex: 0, action: "omit" },
  ];

  // Case 1: M unchanged
  const mUnchangedResult = decideToolResultCleanup({
    active,
    candidateScope: [{ entryId: "t1", messageIndex: 0 }],
    retainedEntries: active,
    initialMemory: mem,
    finalMemory: mem,
    semanticEdits: edits,
  });
  assert.equal(mUnchangedResult.applied.length, 0);
  assert.equal(mUnchangedResult.skipped.length, 1);
  assert.equal(mUnchangedResult.skipped[0]!.reason, "m_unchanged");

  // Case 2: Feature disabled
  const memNew: Memory = { version: 1, slots: [{ id: "s1", text: "New note" }], nextId: 2 };
  const disabledResult = decideToolResultCleanup({
    active,
    candidateScope: [{ entryId: "t1", messageIndex: 0 }],
    retainedEntries: active,
    initialMemory: mem,
    finalMemory: memNew,
    semanticEdits: edits,
    disabled: true,
  });
  assert.equal(disabledResult.applied.length, 0);
  assert.equal(disabledResult.skipped.length, 1);
  assert.equal(disabledResult.skipped[0]!.reason, "not_in_candidate_scope");
});

test("mechanical rules compactly format JSON and clean terminal ANSI escapes", () => {
  const rawJson = '{\n  "status": "success",\n  "count": 42,\n  "data": [\n    1,\n    2,\n    3\n  ]\n}';
  const rawTerminal = "\x1b[32mSUCCESS:\x1b[0m Build passed in 1.2s\r\n\x1b[33mWarning:\x1b[0m 0 issues\r\n";
  const unknownFormat = "Just some arbitrary text output with no special format.";

  const t1 = tool("t1", "c1", rawJson);
  const t2 = tool("t2", "c2", rawTerminal);
  const t3 = tool("t3", "c3", unknownFormat);
  const active = [t1, t2, t3];

  const memBefore: Memory = { version: 1, slots: [], nextId: 1 };
  const memAfter: Memory = { version: 1, slots: [{ id: "s1", text: "Goal" }], nextId: 2 };

  const result = decideToolResultCleanup({
    active,
    candidateScope: [
      { entryId: "t1", messageIndex: 0 },
      { entryId: "t2", messageIndex: 0 },
      { entryId: "t3", messageIndex: 0 },
    ],
    retainedEntries: active,
    initialMemory: memBefore,
    finalMemory: memAfter,
  });

  // t1: compact_json
  const d1 = result.applied.find(d => d.entryId === "t1");
  assert(d1);
  assert.equal(d1.kind, "mechanical");
  assert.equal(d1.action, "compact_json");
  assert.equal(d1.text, '{"status":"success","count":42,"data":[1,2,3]}');
  assert(d1.netSavings > 0);

  // t2: clean_terminal
  const d2 = result.applied.find(d => d.entryId === "t2");
  assert(d2);
  assert.equal(d2.kind, "mechanical");
  assert.equal(d2.action, "clean_terminal");
  assert(!d2.text.includes("\x1b"));
  assert(!d2.text.includes("\r"));
  assert(d2.text.includes("SUCCESS: Build passed in 1.2s"));
  assert(d2.netSavings > 0);

  // t3: unknown format preserved intact
  assert(!result.applied.some(d => d.entryId === "t3"));
});

test("maintain() integrates cleanup into candidate and observations, preserving original kept entries", async () => {
  const source = await input();
  const longResult = "File contents line\n".repeat(40);
  // Insert a completed tool call and tool result in active history before latest user
  const tCall = assistant("call-entry", [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "foo.txt" } }]);
  const tResult = tool("result-entry", "call-1", longResult);
  source.active = [user("u1", "First"), tCall, tResult, user("u2", "Second question")];
  source.cleanupCandidateScope = [{ entryId: "result-entry", messageIndex: 0 }];

  // Model returns M change AND a toolResultEdit
  const patchWithEdit = {
    add: [{ key: "k1", text: "Important fact discovered" }],
    remove: [],
    priority: ["k1"],
    required: ["k1"],
    toolResultEdits: [
      { entryId: "result-entry", messageIndex: 0, action: "replace", text: "Read 40 lines of foo.txt", memoryRefs: ["k1"] },
    ],
  };

  const result = await maintain(source, responder(patchWithEdit));
  assert(result.ok, result.ok ? "" : result.message);

  // Candidate memory updated
  assert.equal(result.candidate.memory.slots.length, 1);
  assert.equal(result.candidate.memory.slots[0]!.id, "s1");
  assert.equal(result.candidate.memory.slots[0]!.text, "Important fact discovered");

  // candidate.kept retains the original unreduced tool result body
  const keptTool = result.candidate.kept.find(e => e.entryId === "result-entry");
  assert(keptTool);
  assert.equal(messageText(keptTool.messages[0]!), longResult);

  // candidate.toolResultCleanup records the decision
  const cleanup = result.candidate.toolResultCleanup;
  assert(cleanup);
  assert.equal(cleanup.applied.length, 1);
  assert.equal(cleanup.applied[0]!.entryId, "result-entry");
  assert.equal(cleanup.applied[0]!.kind, "semantic");
  assert.equal(cleanup.applied[0]!.action, "replace");
  assert.deepEqual(cleanup.applied[0]!.memoryRefs, ["s1"]); // mapped k1 -> s1

  // observations also contain toolResultCleanup
  assert.deepEqual(result.observations.toolResultCleanup, cleanup);
});

test("maintain() does not apply cleanup when M is unchanged or config.toolResultCleanup is false", async () => {
  const source = await input();
  const longResult = "Repetitive log line\n".repeat(30);
  const tCall = assistant("call-entry", [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "bar.txt" } }]);
  const tResult = tool("result-entry", "call-1", longResult);
  source.active = [user("u1", "First"), tCall, tResult, user("u2", "Second question")];

  // Response with no M change (empty add/remove/priority/required)
  const noMChangePatch = {
    add: [],
    remove: [],
    priority: [],
    required: [],
    toolResultEdits: [
      { entryId: "result-entry", messageIndex: 0, action: "omit" },
    ],
  };

  const res1 = await maintain(source, responder(noMChangePatch));
  assert(res1.ok);
  assert.equal(res1.candidate.toolResultCleanup?.applied.length, 0);
  assert.equal(res1.candidate.toolResultCleanup?.skipped.length, 1);
  assert.equal(res1.candidate.toolResultCleanup?.skipped[0]!.reason, "m_unchanged");

  // Response with M change but toolResultCleanup: false
  source.config.toolResultCleanup = false;
  const mChangePatch = {
    add: [{ key: "k1", text: "New note" }],
    remove: [],
    priority: ["k1"],
    required: ["k1"],
    toolResultEdits: [
      { entryId: "result-entry", messageIndex: 0, action: "omit" },
    ],
  };
  const res2 = await maintain(source, responder(mChangePatch));
  assert(res2.ok);
  assert.equal(res2.candidate.toolResultCleanup?.applied.length, 0);
});

test("decideToolResultCleanup with NO candidateScope fails closed and never manufactures scope", () => {
  const jsonText = '{\n  "status": "ok",\n  "code": 200\n}';
  const t = tool("t1", "c1", jsonText);
  const active = [t];
  const memBefore: Memory = { version: 1, slots: [], nextId: 1 };
  const memAfter: Memory = { version: 1, slots: [{ id: "s1", text: "Goal" }], nextId: 2 };

  // Call with NO candidateScope (undefined)
  const resNoScope = decideToolResultCleanup({
    active,
    retainedEntries: active,
    initialMemory: memBefore,
    finalMemory: memAfter,
  });
  // Must fail closed with 0 applied cleanups!
  assert.equal(resNoScope.applied.length, 0);

  // Call with empty array
  const resEmptyScope = decideToolResultCleanup({
    active,
    candidateScope: [],
    retainedEntries: active,
    initialMemory: memBefore,
    finalMemory: memAfter,
  });
  assert.equal(resEmptyScope.applied.length, 0);

  // Candidate references not in final retained history must be rejected
  const resRetiredScope = decideToolResultCleanup({
    active,
    candidateScope: [{ entryId: "t1", messageIndex: 0 }],
    retainedEntries: [], // t1 not in retainedEntries
    initialMemory: memBefore,
    finalMemory: memAfter,
  });
  assert.equal(resRetiredScope.applied.length, 0);
});

test("losslessCompactJson validates JSON syntax before stripping whitespace and preserves exact lexemes", () => {
  // Syntax validation: invalid JSON syntax with missing comma must NOT be stripped or altered into valid data
  assert.equal(losslessCompactJson('{ "value": 1 2 }'), null);
  assert.equal(losslessCompactJson('{\n  "unclosed": "string\n}'), null);
  assert.equal(losslessCompactJson('not json at all'), null);
  assert.equal(losslessCompactJson('\u00a0{ "validInside": true }'), null, "non-JSON whitespace must not rescue invalid syntax");
  assert.equal(losslessCompactJson('\ufeff[ 1 ]'), null);
  assert.equal(losslessCompactJson('\t{"a":1}\r\n'), '{"a":1}', "outer JSON whitespace alone is removable");

  // Valid JSON with large integer > Number.MAX_SAFE_INTEGER (9007199254740993)
  const largeIntJson = '{\n  "value": 9007199254740993\n}';
  const compactedLarge = losslessCompactJson(largeIntJson);
  assert(compactedLarge);
  assert.equal(compactedLarge, '{"value":9007199254740993}');
  assert(compactedLarge.includes("9007199254740993"));
  assert(!compactedLarge.includes("9007199254740992"));

  // Duplicate keys preserved verbatim
  const dupKeyJson = '{\n  "a": 1,\n  "a": 2\n}';
  assert.equal(losslessCompactJson(dupKeyJson), '{"a":1,"a":2}');

  // High precision floats preserved verbatim
  const floatJson = '{\n  "ratio": 1.0000000000000000001\n}';
  assert.equal(losslessCompactJson(floatJson), '{"ratio":1.0000000000000000001}');

  // Strings with spaces and escaped quotes preserved verbatim
  const stringJson = '{\n  "msg": "hello   world",\n  "quote": "he said \\"hi\\""\n}';
  assert.equal(losslessCompactJson(stringJson), '{"msg":"hello   world","quote":"he said \\"hi\\""}');

  // Already compact JSON returns null (no net savings)
  assert.equal(losslessCompactJson('{"a":1}'), null);
});

test("cleanTerminalText cleans ANSI SGR and CRLF but preserves unsupported terminal control streams", () => {
  const sgrText = "\x1b[1;32mSUCCESS:\x1b[0m Build passed\r\n\x1b[33mWarning:\x1b[0m None\r\n";
  const cleanedSgr = cleanTerminalText(sgrText);
  assert(cleanedSgr);
  assert.equal(cleanedSgr, "SUCCESS: Build passed\nWarning: None\n");

  // Unsupported terminal escape sequences (cursor movement, clear screen) must be preserved verbatim (returns null)
  const cursorStream = "Updating...\x1b[2J\x1b[1;1HRow 1\x1b[2;1HRow 2";
  assert.equal(cleanTerminalText(cursorStream), null);
  assert.equal(cleanTerminalText("\x1b[32mDone\x1b[?25l\r\n"), null);
  assert.equal(cleanTerminalText("\x1b[32mDone\x1bX\r\n"), null);

  // OSC escape codes (window title setting) preserved verbatim
  const oscStream = "\x1b]0;Current Process\x07Running command...";
  assert.equal(cleanTerminalText(oscStream), null);

  // Plain text without SGR or CRLF returns null
  assert.equal(cleanTerminalText("Plain output without codes\n"), null);
});

test("deduplication requires keeper in retainedEntries and demonstrable source identity from call association", () => {
  const bodyText = "Line of output\n".repeat(30);

  // Case A: Earlier entry b is retired (not in retainedEntries); c is in retainedEntries
  const callB = assistant("call-b-entry", [{ type: "toolCall", id: "call-b", name: "read", arguments: { path: "data.txt" } }]);
  const entryB = tool("b", "call-b", bodyText, "read");
  const callC = assistant("call-c-entry", [{ type: "toolCall", id: "call-c", name: "read", arguments: { path: "data.txt" } }]);
  const entryC = tool("c", "call-c", bodyText, "read");
  const activeA = [callB, entryB, callC, entryC];

  const memBefore: Memory = { version: 1, slots: [], nextId: 1 };
  const memAfter: Memory = { version: 1, slots: [{ id: "s1", text: "Goal" }], nextId: 2 };

  const resRetiredKeeper = decideToolResultCleanup({
    active: activeA,
    candidateScope: [{ entryId: "c", messageIndex: 0 }],
    retainedEntries: [callC, entryC], // entryB is retired
    initialMemory: memBefore,
    finalMemory: memAfter,
  });
  // c CANNOT deduplicate to retired b!
  assert.equal(resRetiredKeeper.applied.length, 0);

  // Case B: Same toolName but DIFFERENT arguments (read file1 vs read file2)
  const callDiff1 = assistant("call-diff-1-entry", [{ type: "toolCall", id: "c-diff-1", name: "read", arguments: { path: "file1.txt" } }]);
  const entryDiff1 = tool("d1", "c-diff-1", bodyText, "read");
  const callDiff2 = assistant("call-diff-2-entry", [{ type: "toolCall", id: "c-diff-2", name: "read", arguments: { path: "file2.txt" } }]);
  const entryDiff2 = tool("d2", "c-diff-2", bodyText, "read");
  const activeB = [callDiff1, entryDiff1, callDiff2, entryDiff2];

  const resDiffArgs = decideToolResultCleanup({
    active: activeB,
    candidateScope: [{ entryId: "d1", messageIndex: 0 }, { entryId: "d2", messageIndex: 0 }],
    retainedEntries: activeB,
    initialMemory: memBefore,
    finalMemory: memAfter,
  });
  // Must NOT deduplicate because call arguments differ!
  assert.equal(resDiffArgs.applied.filter(d => d.action === "deduplicate").length, 0);

  // Case C: Same toolName and SAME arguments (both read file1.txt) and both retained
  const callSame1 = assistant("call-same-1-entry", [{ type: "toolCall", id: "c-same-1", name: "read", arguments: { path: "file1.txt" } }]);
  const entrySame1 = tool("s1", "c-same-1", bodyText, "read");
  const callSame2 = assistant("call-same-2-entry", [{ type: "toolCall", id: "c-same-2", name: "read", arguments: { path: "file1.txt" } }]);
  const entrySame2 = tool("s2", "c-same-2", bodyText, "read");
  const activeC = [callSame1, entrySame1, callSame2, entrySame2];

  const resSameArgs = decideToolResultCleanup({
    active: activeC,
    candidateScope: [{ entryId: "s1", messageIndex: 0 }, { entryId: "s2", messageIndex: 0 }],
    retainedEntries: activeC,
    initialMemory: memBefore,
    finalMemory: memAfter,
  });
  const dedup = resSameArgs.applied.find(d => d.entryId === "s2" && d.action === "deduplicate");
  assert(dedup);
  assert.equal(dedup.text, formatDeduplicateMarker({ entryId: "s2", messageIndex: 0 }, { entryId: "s1", messageIndex: 0 }));
  // s1 is a protected keeper and has ZERO modifications applied
  assert(!resSameArgs.applied.some(d => d.entryId === "s1"));
});

test("sequential tool calls reusing toolCallId with different arguments do not deduplicate", () => {
  const commonBody = "Output matching across sequential calls\n".repeat(20);

  // Turn 1: call-reused reads path A
  const call1 = assistant("a1", [{ type: "toolCall", id: "call-reused", name: "read", arguments: { path: "path_A.txt" } }]);
  const res1 = tool("r1", "call-reused", commonBody, "read");
  // Turn 2: call-reused reads path B (different argument, same toolCallId)
  const call2 = assistant("a2", [{ type: "toolCall", id: "call-reused", name: "read", arguments: { path: "path_B.txt" } }]);
  const res2 = tool("r2", "call-reused", commonBody, "read");

  const active = [call1, res1, call2, res2];
  const memBefore: Memory = { version: 1, slots: [], nextId: 1 };
  const memAfter: Memory = { version: 1, slots: [{ id: "s1", text: "Goal" }], nextId: 2 };

  const result = decideToolResultCleanup({
    active,
    candidateScope: [{ entryId: "r1", messageIndex: 0 }, { entryId: "r2", messageIndex: 0 }],
    retainedEntries: active,
    initialMemory: memBefore,
    finalMemory: memAfter,
  });

  // Linear association correctly pairs r1 -> path_A and r2 -> path_B: they must NOT deduplicate!
  assert.equal(result.applied.filter(d => d.action === "deduplicate").length, 0);
});

test("applyToolResultCleanup replaces text body exactly once and preserves all host message metadata", () => {
  const originalMessage = {
    role: "toolResult" as const,
    toolCallId: "call-custom",
    toolName: "fetch_data",
    isError: false,
    timestamp: 123456789,
    content: [
      { type: "text" as const, text: "Chunk 1 of output\n" },
      { type: "text" as const, text: "Chunk 2 of output\n" },
    ],
    details: { executionTimeMs: 150, exitCode: 0, customFlag: true },
  };

  const entry: ActiveEntry = {
    entryId: "e-multi",
    sourceRole: "toolResult",
    messages: [originalMessage],
  };

  const replacement = "Short summary";
  const originalLength = originalMessage.content.map(block => block.text).join("\n").length;
  const decision: ToolResultDecision = {
    entryId: "e-multi",
    messageIndex: 0,
    toolCallId: "call-custom",
    toolName: "fetch_data",
    kind: "semantic",
    action: "replace",
    text: replacement,
    originalLength,
    cleanedLength: replacement.length,
    netSavings: originalLength - replacement.length,
  };

  const projected = applyToolResultCleanup([entry], [decision]);
  assert.equal(projected.length, 1);
  const projMsg = projected[0]!.messages[0]! as typeof originalMessage;

  // Body replaced EXACTLY ONCE (content array has length 1, not 2!)
  assert.equal(projMsg.content.length, 1);
  assert.equal(projMsg.content[0]!.type, "text");
  assert.equal(projMsg.content[0]!.text, decision.text);

  // All metadata preserved via copying
  assert.equal(projMsg.toolCallId, "call-custom");
  assert.equal(projMsg.toolName, "fetch_data");
  assert.equal(projMsg.isError, false);
  assert.equal(projMsg.timestamp, 123456789);
  assert.deepEqual(projMsg.details, { executionTimeMs: 150, exitCode: 0, customFlag: true });

  const differentCall = structuredClone(entry);
  (differentCall.messages[0] as typeof originalMessage).toolCallId = "another-call";
  assert.deepEqual(applyToolResultCleanup([differentCall], [decision]), [differentCall]);
});

test("request.ts extractionContext preserves prefix stability, puts candidates at tail, and pre-filters omissions/mixed", async () => {
  const baseInput = await input();
  const tCall = assistant("call-entry", [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "data.txt" } }]);
  const tResultClean = tool("res-clean", "call-1", "A".repeat(500));
  const tResultOmission = tool("res-omission", "call-1", "B".repeat(500));
  const tResultImage: ActiveEntry = {
    entryId: "res-image",
    sourceRole: "toolResult",
    messages: [{
      role: "toolResult",
      toolCallId: "call-1",
      toolName: "read",
      isError: false,
      timestamp: 0,
      content: [
        { type: "text", text: "Caption: " },
        { type: "image", data: "AAAA", mimeType: "image/png" },
      ],
    }],
  };
  baseInput.active = [user("u1", "Start"), tCall, tResultClean, tResultOmission, tResultImage, user("u2", "Next")];
  baseInput.cleanupCandidateScope = [
    { entryId: "res-clean", messageIndex: 0 },
    { entryId: "res-omission", messageIndex: 0 },
    { entryId: "res-image", messageIndex: 0 },
  ];

  const omissions = [{
    entryId: "res-omission", messageIndex: 0, blockIndex: 0, toolCallId: "call-1",
    omittedCodePoints: 200, headChars: 100, tailChars: 100,
  }];

  // 1. Prefix stability: system prompt must be fixed conditional statement (does not vary with candidate count)
  const ctxWithCandidates = extractionContext(baseInput, 1, 1000, baseInput.active, omissions);
  const baseInputEmpty = structuredClone(baseInput);
  baseInputEmpty.cleanupCandidateScope = [];
  const ctxEmptyCandidates = extractionContext(baseInputEmpty, 1, 1000, baseInputEmpty.active, []);
  assert.equal(ctxWithCandidates.systemPrompt, ctxEmptyCandidates.systemPrompt);

  // 2. First block (source: "F/M") is stable ahead of transcript and does NOT contain cleanupCandidates
  const firstBlock = JSON.parse((ctxWithCandidates.messages[0]!.content[0]! as { text: string }).text);
  assert.equal(firstBlock.cleanupCandidates, undefined);

  // 3. Varying cleanupCandidates is placed AFTER transcript at the tail
  const userContent = ctxWithCandidates.messages[0]!.content;
  const tailCandBlock = JSON.parse((userContent.at(-2)! as { text: string }).text);
  assert(Array.isArray(tailCandBlock.cleanupCandidates));

  // 4. Pre-filtering: safeCandidates must ONLY contain clean text results (omissions and mixed/image blocks filtered out)
  assert.equal(tailCandBlock.cleanupCandidates.length, 1);
  assert.equal(tailCandBlock.cleanupCandidates[0].entryId, "res-clean");

  // 5. Disabled configuration exposes no candidates
  baseInput.config.toolResultCleanup = false;
  const ctxDisabled = extractionContext(baseInput, 1, 1000, baseInput.active, []);
  assert(!JSON.stringify(ctxDisabled.messages[0]!.content).includes("cleanupCandidates"));
});

test("compactInvarDocToc and decodeInvarDocToc provide guaranteed roundtrip invertibility", () => {
  const originalPayload = {
    frontmatter: null,
    sections: [
      {
        level: 1,
        title: "Root Title",
        slug: "root-title",
        line_start: 1,
        line_end: 10,
        char_count: 500,
        path: "root-title",
        children: [
          {
            level: 2,
            title: "Child Section",
            slug: "child-section",
            line_start: 11,
            line_end: 25,
            char_count: 1200,
            path: "root-title/child-section",
            children: [],
          },
        ],
      },
    ],
  };

  const jsonText = JSON.stringify(originalPayload, null, 2);
  const compact = compactInvarDocToc(jsonText);
  assert(compact);
  assert(compact.includes(formatTocMarker()));
  assert(compact.length < jsonText.length);

  // Decode and assert exact roundtrip equality
  const decoded = decodeInvarDocToc(compact);
  assert.deepEqual(decoded, originalPayload);

  // Negative cases: arbitrary text with slashes or invalid JSON return null
  assert.equal(compactInvarDocToc("/a/long/path/repeated/".repeat(30)), null);
  assert.equal(compactInvarDocToc(JSON.stringify({ notSections: true })), null);
});

test("TOC representation preserves unusual titles, explicit paths, optional fields and metadata or declines unsupported input", () => {
  const canonical = {
    frontmatter: { description: "quoted | \n metadata", version: 3 },
    sections: [{ level: 1, title: "A | B\nheading", slug: "x", line_start: 1, line_end: 30, char_count: 900,
      path: "different/location", children: [
        { level: 2, title: "Child", slug: "other", line_start: 2, line_end: 4, char_count: 9 },
      ] },
      { level: 1, title: "No path", slug: "y", line_start: 31, line_end: 32, char_count: 2, children: [] }],
  };
  const encoded = compactInvarDocToc(JSON.stringify(canonical, null, 4));
  assert(encoded);
  assert.deepEqual(decodeInvarDocToc(encoded), canonical);
  assert.equal(decodeInvarDocToc(`${formatTocMarker()}\n[1,null,[[0,1,2]]]`), null);
  assert.equal(compactInvarDocToc(JSON.stringify({ sections: [{ ...canonical.sections[0], unknown: "must survive" }] }, null, 4)), null);
  assert.equal(compactInvarDocToc(JSON.stringify({ sections: canonical.sections, unknown: "must survive" }, null, 4)), null);
  assert.equal(compactInvarDocToc('{"sections":[{"level":1,"level":2,"title":"x","slug":"x","line_start":1,"line_end":2,"char_count":3}]}'), null);
  assert.equal(compactInvarDocToc('{"sections":[{"level":1,"title":"x","slug":"x","line_start":1,"line_end":2,"char_count":3}],"frontmatter":{"precision":1.0000000000000000001}}'), null);
  assert.equal(compactInvarDocToc(JSON.stringify({ frontmatter: { counter: 9007199254740993 }, sections: canonical.sections }, null, 4)), null);
  const reverseRoot = { sections: canonical.sections, frontmatter: null };
  const reverseEncoded = compactInvarDocToc(JSON.stringify(reverseRoot, null, 4));
  assert(reverseEncoded);
  assert.deepEqual(decodeInvarDocToc(reverseEncoded), reverseRoot);
});

test("observed Invar TOC field order compacts without changing JSON values", () => {
  const observed = { sections: [{ title: "完整来源与正常路径", slug: "5-1", level: 3,
    line_start: 179, line_end: 196, char_count: 935, path: "nunc/5/5-1", children: [] }], frontmatter: null };
  const encoded = compactInvarDocToc(JSON.stringify(observed, null, 2));
  assert(encoded, "actual sections-first/title-first Invar output must be recognized");
  assert(encoded.length < JSON.stringify(observed, null, 2).length);
  assert.deepEqual(decodeInvarDocToc(encoded), observed);
});

test("stripToolBoilerplate requires keeper in retainedEntries and protects keeper across families", () => {
  const launchBp = KNOWN_LAUNCH_BOILERPLATES[0]!;
  const out1 = launchBp + "Larva subagent session:\npersona_id: engineer\ntask_id: /tmp/first.jsonl\nreuse: pass this exact task_id to larva_subagent";
  const dynamicSuffix = "\nLarva subagent session:\npersona_id: senior-engineer\ntask_id: /tmp/second.jsonl\nreuse: pass this exact task_id to larva_subagent";
  const out2 = launchBp + dynamicSuffix;

  const call1 = assistant("a1", [{ type: "toolCall", id: "c1", name: "larva_subagent", arguments: { task: "first" } }]);
  const t1 = tool("t1", "c1", out1, "larva_subagent");
  const call2 = assistant("a2", [{ type: "toolCall", id: "c2", name: "larva_subagent", arguments: { task: "second" } }]);
  const t2 = tool("t2", "c2", out2, "larva_subagent");
  const active = [call1, t1, call2, t2];

  const memBefore: Memory = { version: 1, slots: [], nextId: 1 };
  const memAfter: Memory = { version: 1, slots: [{ id: "s1", text: "Goal" }], nextId: 2 };

  // Case A: Keeper t1 survives in retainedEntries
  const resSurvives = decideToolResultCleanup({
    active,
    candidateScope: [{ entryId: "t2", messageIndex: 0 }],
    retainedEntries: active,
    initialMemory: memBefore,
    finalMemory: memAfter,
  });
  const stripped = resSurvives.applied.find(d => d.entryId === "t2" && d.action === "strip_boilerplate");
  assert(stripped);
  assert(stripped.text.includes(formatBoilerplateMarker({ entryId: "t1", messageIndex: 0 })));
  assert(stripped.text.endsWith(dynamicSuffix));

  // Case B: Same-batch semantic edit attempting to omit keeper t1 is rejected (keeper protected)
  const resOmitKeeper = decideToolResultCleanup({
    active,
    candidateScope: [{ entryId: "t1", messageIndex: 0 }, { entryId: "t2", messageIndex: 0 }],
    retainedEntries: active,
    initialMemory: memBefore,
    finalMemory: memAfter,
    semanticEdits: [{ entryId: "t1", messageIndex: 0, action: "omit" }],
  });
  const t1Omit = resOmitKeeper.skipped.find(s => s.entryId === "t1");
  assert(t1Omit);
  assert.equal(t1Omit.reason, "keeper_protected");

  // Case C: Keeper t1 is retired (not in retainedEntries) -> t2 must NOT strip boilerplate referencing retired t1!
  const resRetiredKeeper = decideToolResultCleanup({
    active,
    candidateScope: [{ entryId: "t2", messageIndex: 0 }],
    retainedEntries: [call2, t2], // t1 is retired
    initialMemory: memBefore,
    finalMemory: memAfter,
  });
  assert.equal(resRetiredKeeper.applied.length, 0);

  // Case D: a different tool cannot borrow this keeper
  const other = tool("other", "different", out2, "other_tool");
  const crossTool = decideToolResultCleanup({ active: [call1, t1, other], retainedEntries: [call1, t1, other],
    candidateScope: [{ entryId: "other", messageIndex: 0 }], initialMemory: memBefore, finalMemory: memAfter });
  assert.equal(crossTool.applied.length, 0);

  // Case E: Arbitrary shared header lines (not known launch boilerplate) must NOT strip
  const arbOut1 = "Unique diagnostic line A\nUnique diagnostic line B\nTail 1\n".repeat(10);
  const arbOut2 = "Unique diagnostic line A\nUnique diagnostic line B\nTail 2\n".repeat(10);
  const tArb1 = tool("ta1", "ca1", arbOut1, "bash");
  const tArb2 = tool("ta2", "ca2", arbOut2, "bash");
  const resArb = decideToolResultCleanup({
    active: [tArb1, tArb2],
    candidateScope: [{ entryId: "ta2", messageIndex: 0 }],
    retainedEntries: [tArb1, tArb2],
    initialMemory: memBefore,
    finalMemory: memAfter,
  });
  assert.equal(resArb.applied.length, 0);
});

test("sourceRefs enforces final full-source condition and rejects mechanically reduced targets", () => {
  const jsonText = '{\n  "longKey": "value",\n  "another": [1, 2, 3]\n}';
  const t1 = tool("t1", "c1", jsonText);
  const t2 = tool("t2", "c2", "Dependent summary target ".repeat(20));
  const active = [t1, t2];

  const memBefore: Memory = { version: 1, slots: [], nextId: 1 };
  const memAfter: Memory = { version: 1, slots: [{ id: "s1", text: "Goal" }], nextId: 2 };

  // t1 will be mechanically compacted. Edit on t2 depends on t1 as a sourceRef.
  const edits: ToolResultEdit[] = [
    { entryId: "t2", messageIndex: 0, action: "replace", text: "Summary", sourceRefs: [{ entryId: "t1", messageIndex: 0 }] },
  ];

  const result = decideToolResultCleanup({
    active,
    candidateScope: [{ entryId: "t1", messageIndex: 0 }, { entryId: "t2", messageIndex: 0 }],
    retainedEntries: active,
    initialMemory: memBefore,
    finalMemory: memAfter,
    semanticEdits: edits,
  });

  // t2 edit must be rejected because t1 receives mechanical compact_json and is not full original copy
  const t2Skip = result.skipped.find(s => s.entryId === "t2");
  assert(t2Skip);
  assert.equal(t2Skip.reason, "missing_source_dependency");
});

test("locally invalid edits do not conflict with a valid edit for the same target", () => {
  const t1 = tool("t1", "c1", "Long tool output text ".repeat(20));
  const active = [t1];
  const memBefore: Memory = { version: 1, slots: [], nextId: 1 };
  const memAfter: Memory = { version: 1, slots: [{ id: "s1", text: "Goal" }], nextId: 2 };

  const edits = [
    { entryId: "t1", messageIndex: 0, action: "replace", text: "Valid replacement" },
    { entryId: "t1", messageIndex: 0, action: "replace", text: "Unknown field", unknownField: "bad" },
    { entryId: "t1", messageIndex: 0, action: "omit", memoryRefs: ["not-retained"] },
    { entryId: "t1", messageIndex: 0, action: "replace", text: "x".repeat(1000) },
  ];

  const result = decideToolResultCleanup({
    active,
    candidateScope: [{ entryId: "t1", messageIndex: 0 }],
    retainedEntries: active,
    initialMemory: memBefore,
    finalMemory: memAfter,
    semanticEdits: edits,
  });

  assert.deepEqual(result.applied.map(d => d.text), [formatReplaceMarker(edits[0]!, "Valid replacement")]);
  assert.deepEqual(result.skipped.map(s => s.reason), ["invalid_shape", "missing_memory_dependency", "no_net_savings"]);
});

test("deep TOC proposals fall back to lossless JSON without throwing", () => {
  const depth = 10000;
  const keys = '"level":1,"title":"x","slug":"x","line_start":1,"line_end":2,"char_count":3';
  const section = `{${keys}}`;
  const deepSections = `{ "sections": [${(`{${keys},"children":[`).repeat(depth)}${section}${']}'.repeat(depth)}]}`;
  const deepFrontmatter = `{ "sections": [${section}], "frontmatter": {"value":${'['.repeat(depth)}0${']'.repeat(depth)}}}`;
  for (const raw of [deepSections, deepFrontmatter]) {
    assert.equal(compactInvarDocToc(raw), null);
    const body = tool("deep", "c", raw);
    const result = decideToolResultCleanup({ active: [body], retainedEntries: [body], candidateScope: [{ entryId: "deep", messageIndex: 0 }],
      initialMemory: emptyMemory(), finalMemory: emptyMemory(), mechanicalWhenMemoryUnchanged: true });
    assert.equal(result.applied[0]?.action, "compact_json");
  }
  const deepEncoded = `${formatTocMarker()}\n[0,[${'[2,1,"x","x",1,2,3,['.repeat(depth)}[0,1,"x","x",1,2,3]${']]'.repeat(depth)}]]`;
  assert.equal(decodeInvarDocToc(deepEncoded), null);
});

test("legacy callers without cleanupCandidateScope preserve 100% consistent raw history", async () => {
  const source = await input();
  const longResult = '{\n  "status": "legacy",\n  "data": [1, 2, 3]\n}';
  const tCall = assistant("call-entry", [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "data.json" } }]);
  const tResult = tool("res-entry", "call-1", longResult);
  source.active = [user("u1", "First"), tCall, tResult, user("u2", "Second question")];
  delete source.cleanupCandidateScope;

  const patch = {
    add: [{ key: "k1", text: "Updated goal" }],
    remove: [],
    priority: ["k1"],
    required: ["k1"],
  };

  const result = await maintain(source, responder(patch));
  assert(result.ok);

  assert.equal(result.candidate.toolResultCleanup?.applied.length, 0);
  const deliveredTool = result.candidate.kept.find(e => e.entryId === "res-entry");
  assert(deliveredTool);
  assert.equal(messageText(deliveredTool.messages[0]!), longResult);
});

test("mechanical cleanup preserves block boundaries and canonicalizes argument order", async () => {
  const value = await input();
  const calls = [assistant("a", [{ type: "toolCall", id: "a", name: "read", arguments: { a: 1, b: 2 } }]),
    assistant("b", [{ type: "toolCall", id: "b", name: "read", arguments: { b: 2, a: 1 } }])];
  const first = tool("first", "a", "item ".repeat(100));
  const second = tool("second", "b", "item ".repeat(100));
  const active = [calls[0]!, first, calls[1]!, second];
  const options = { active, retainedEntries: active, candidateScope: [{ entryId: "second", messageIndex: 0 }],
    initialMemory: value.memory, finalMemory: value.memory, mechanicalWhenMemoryUnchanged: true };
  assert.equal(decideToolResultCleanup(options).applied[0]?.action, "deduplicate");
  const message = second.messages[0]!; assert(message.role === "toolResult");
  message.content = [{ type: "text", text: "item ".repeat(50) }, { type: "text", text: "item ".repeat(50) }];
  assert.equal(messageTextContent(message), "item ".repeat(50) + "\n" + "item ".repeat(50));
  assert.equal(decideToolResultCleanup(options).applied.length, 0);
  message.content = [{ type: "text", text: '{ "v": "a' }, { type: "text", text: 'b" }' }];
  assert.equal(decideToolResultCleanup(options).applied.length, 0, "split JSON strings cannot be mechanically concatenated");
});

test("UTF-16 savings admit non-BMP reduction while preserving short ASCII", () => {
  const active = [tool("emoji", "e", "🙂".repeat(150)), tool("ascii", "a", "x".repeat(150))];
  const reduced = reduceToolBodies(active, 10);
  assert.deepEqual(reduced.omissions.map(item => item.entryId), ["emoji"]);
  const before = messageTextContent(active[0]!.messages[0]!)!;
  const after = messageTextContent(reduced.source[0]!.messages[0]!)!;
  assert(after.length < before.length); assert.equal(messageTextContent(reduced.source[1]!.messages[0]!), "x".repeat(150));
});

test("prior cleanup reaches extraction and usage accounting while original K stays bound", async () => {
  const value = await input();
  const raw = "Full old evidence. ".repeat(100);
  value.active = [user("old", "Retire earlier work"), assistant("call", [{ type: "toolCall", id: "c", name: "read", arguments: {} }]),
    tool("body", "c", raw), { entryId: "usage", sourceRole: "assistant", messages: [{ ...answer(), usage: { ...answer().usage, input: 12000 } }] }, user("latest", "Continue")];
  value.eligibleKeptEntryIds = ["call"]; value.eligibleUsageEntryIds = ["usage"];
  value.priorCleanup = [{ entryId: "body", messageIndex: 0, toolName: "read", toolCallId: "c", kind: "semantic", action: "replace",
    text: "Saved summary", originalLength: raw.length, cleanedLength: 13, netSavings: raw.length - 13 }];
  const observation = activeUsageObservation(value)!;
  const effectivePrefix = structuredClone(value.active.slice(0, 4));
  const body = effectivePrefix[2]!.messages[0]!; assert(body.role === "toolResult"); body.content = [{ type: "text", text: "Saved summary" }];
  const expected = 12115 - mainPlanningEstimate(value.fixed, value.memory.slots, effectivePrefix, value.model).visibleTokens;
  assert.equal(observation.rawUndercountTokens, expected);
  const result = await maintain(value, async request => {
    const message = sourceRecords(request.context).find(record => record.entryId === "body")!.messages[0]!;
    assert.equal(messageTextContent(message), "Saved summary");
    return answer(undefined, request.model);
  });
  assert(result.ok, result.ok ? "" : result.message);
  assert.equal(messageTextContent(result.candidate.kept.find(entry => entry.entryId === "body")!.messages[0]!), raw);
});

for (const fallback of [false, true]) test(`saved cleaned bodies cannot become new dependency keepers (${fallback ? "fallback" : "success"})`, async () => {
  const value = await input();
  const compacted = "Repeated summarized evidence ".repeat(30), raw = compacted + "Original details ".repeat(50);
  value.active = [user("old", "Earlier work"), assistant("a", [{ type: "toolCall", id: "a", name: "read", arguments: {} }]),
    tool("first", "a", raw), assistant("b", [{ type: "toolCall", id: "b", name: "read", arguments: {} }]), tool("second", "b", compacted)];
  value.eligibleKeptEntryIds = ["a"]; value.cleanupCandidateScope = [{ entryId: "second", messageIndex: 0 }];
  value.priorCleanup = [{ entryId: "first", messageIndex: 0, toolName: "read", toolCallId: "a", kind: "semantic", action: "replace",
    text: compacted, originalLength: raw.length, cleanedLength: compacted.length, netSavings: raw.length - compacted.length }];
  const result = await maintain(value, async () => fallback ? { ...answer(), content: [{ type: "text", text: "invalid JSON" }] } : answer());
  const cleanup = result.ok ? result.candidate.toolResultCleanup : result.fallbackCandidate?.toolResultCleanup;
  assert(cleanup); assert.deepEqual(cleanup.applied.map(item => item.entryId), ["first"]);
});

test("malformed action objects stay local to optional cleanup after valid M selection", async () => {
  const value = await input();
  value.active = [user("old", "Earlier work"), assistant("call", [{ type: "toolCall", id: "c", name: "read", arguments: {} }]),
    tool("body", "c", "Evidence ".repeat(100))];
  value.eligibleKeptEntryIds = ["call"];
  value.cleanupCandidateScope = [{ entryId: "body", messageIndex: 0 }];
  const result = await maintain(value, responder({ add: [{ key: "note", text: "Retained M" }], remove: [], priority: ["note"], required: ["note"],
    toolResultEdits: [{ entryId: "body", messageIndex: 0, action: { toString: 1 } }, { entryId: "body", messageIndex: 0, action: "omit" }] }));
  assert(result.ok, JSON.stringify(result));
  assert.deepEqual(result.candidate.memory.slots, [{ id: "s1", text: "Retained M" }]);
  assert.deepEqual(result.candidate.toolResultCleanup?.skipped.map(s => s.reason), ["invalid_shape"]);
  assert.deepEqual(result.candidate.toolResultCleanup?.applied.map(d => d.action), ["omit"]);
});

test("disabled compaction carries only surviving saved decisions, without applying or creating them", async () => {
  const value = await input();
  const body = (id: string) => [assistant(`${id}-call`, [{ type: "toolCall", id, name: "read", arguments: { id } }]),
    tool(id, id, `Full ${id} evidence. `.repeat(100))];
  value.active = [user("old", "Start"), ...body("keeper"), ...body("dependent"), ...body("independent"), ...body("proposed")];
  value.cleanupCandidateScope = ["dependent", "independent", "proposed"].map(entryId => ({ entryId, messageIndex: 0 }));
  const ref = (entryId: string) => ({ entryId, messageIndex: 0 });
  const replace = (entryId: string, sourceRefs: ToolResultEdit["sourceRefs"] = []) => ({ ...ref(entryId), action: "replace", text: `Saved ${entryId}`, sourceRefs });
  const patch = (key: string, toolResultEdits: unknown[]) => ({ add: [{ key, text: key }], remove: [], priority: [key], required: [key], toolResultEdits });
  value.eligibleKeptEntryIds = ["keeper-call"];
  const enabled = await maintain(value, responder(patch("first", [replace("dependent", [ref("keeper")]), replace("independent")])));
  assert(enabled.ok);
  const [dependent, independent] = enabled.candidate.toolResultCleanup!.applied;
  assert(dependent && independent);
  value.priorCleanup = [dependent, independent];
  value.eligibleKeptEntryIds = ["dependent-call"];
  const restoredK = await maintain(value, async request => {
    const seen = sourceRecords(request.context).find(row => row.entryId === "dependent")!;
    assert.equal(messageTextContent(seen.messages[0]!), dependent.text, "extraction still saw the saved replacement");
    return answer(patch("second", [replace("proposed", [ref("dependent")])]));
  });
  assert(restoredK.ok);
  assert.deepEqual(restoredK.candidate.toolResultCleanup?.applied, [independent]);
  assert.deepEqual(restoredK.candidate.toolResultCleanup?.skipped.map(s => [s.entryId, s.reason]), [["proposed", "missing_source_dependency"]]);
  assert.equal(messageTextContent(restoredK.candidate.kept.find(row => row.entryId === "dependent")!.messages[0]!), `Full dependent evidence. `.repeat(100));

  value.config.toolResultCleanup = false;
  value.priorCleanup.push({ ...independent, originalLength: independent.originalLength + 1 });
  for (const invalidResponse of [false, true]) {
    const disabled = await maintain(value, async request => {
      for (const id of ["dependent", "independent"]) {
        const seen = sourceRecords(request.context).find(row => row.entryId === id)!;
        assert.equal(messageTextContent(seen.messages[0]!), `Full ${id} evidence. `.repeat(100));
      }
      return invalidResponse ? { ...answer(), content: [{ type: "text", text: "not JSON" }] } : answer(patch("second", [replace("proposed")]));
    });
    const cleanup = (disabled.ok ? disabled.candidate : disabled.fallbackCandidate)?.toolResultCleanup;
    assert(cleanup);
    assert.deepEqual(cleanup.applied, []);
    assert.deepEqual(cleanup.persisted, [independent]);
    assert.deepEqual(cleanup.unavailable, [{ ref: ref("dependent"), reason: "source_unavailable" },
      { ref: ref("independent"), reason: "disabled" }, { ref: ref("independent"), reason: "invalid_saved_decision" }]);
  }
});

test("incomplete responses retain exceeded-plan observations and malformed JSON retains its cause", async () => {
  const value = await input();
  const incomplete = await maintain(value, async () => ({ ...answer(), stopReason: "length", usage: { ...answer().usage, input: 999999, output: 999999 } }));
  assert(!incomplete.ok); assert.equal(incomplete.observations.accounting!.inputExceededPlan, true);
  assert.equal(incomplete.observations.accounting!.outputExceededPlan, true);
  const malformed = await maintain(value, async () => ({ ...answer(), content: [{ type: "text", text: 'invalid JSON' }] }));
  assert(!malformed.ok); assert((malformed.cause as Error).cause instanceof SyntaxError);
});

test("prior cleanup protects targets and keepers, and edited bodies cannot become targets or sources", () => {
  const compactable = '{\n  "evidence": "' + "x".repeat(300) + '"\n}';
  const active = [assistant("a", [{ type: "toolCall", id: "a", name: "read", arguments: {} }]), tool("saved", "a", compactable),
    assistant("b", [{ type: "toolCall", id: "b", name: "read", arguments: {} }]), tool("keeper", "b", compactable),
    assistant("c", [{ type: "toolCall", id: "c", name: "read", arguments: {} }]), tool("edited", "c", compactable),
    assistant("d", [{ type: "toolCall", id: "d", name: "read", arguments: {} }]), tool("target", "d", "Target evidence ".repeat(100))];
  active.find(entry => entry.entryId === "edited")!.outputUsageUnavailable = true;
  const priorCleanup: ToolResultDecision[] = [{ entryId: "saved", messageIndex: 0, toolCallId: "a", toolName: "read",
    kind: "semantic", action: "replace", text: "Saved summary", originalLength: compactable.length, cleanedLength: 13, netSavings: compactable.length - 13,
    sourceRefs: [{ entryId: "keeper", messageIndex: 0 }] }];
  const options: CleanupDecisionOptions = { active, retainedEntries: active, priorCleanup,
    candidateScope: active.filter(entry => entry.sourceRole === "toolResult").map(entry => ({ entryId: entry.entryId, messageIndex: 0 })),
    initialMemory: emptyMemory(), finalMemory: { version: 1, nextId: 2, slots: [{ id: "s1", text: "Changed" }] } };
  for (const source of ["saved", "edited"]) {
    const result = decideToolResultCleanup({ ...options, semanticEdits: [
      { entryId: "saved", messageIndex: 0, action: "omit" }, { entryId: "keeper", messageIndex: 0, action: "omit" },
      { entryId: "edited", messageIndex: 0, action: "omit" },
      { entryId: "target", messageIndex: 0, action: "omit", sourceRefs: [{ entryId: source, messageIndex: 0 }] },
    ] });
    assert.deepEqual(result.applied, []);
    assert.equal(result.skipped.find(item => item.entryId === "target")?.reason, "missing_source_dependency");
    assert(result.skipped.filter(item => item.entryId !== "target").every(item => item.reason === "not_in_candidate_scope"));
  }
  for (const body of [compactable, KNOWN_LAUNCH_BOILERPLATES[0]! + "Dynamic suffix"]) {
    const entries = [assistant("first-call", [{ type: "toolCall", id: "first", name: "read", arguments: {} }]), tool("first", "first", body),
      assistant("next-call", [{ type: "toolCall", id: "next", name: "read", arguments: {} }]), tool("next", "next", body)];
    for (const unavailable of ["prior-cleaned", "context-edit"]) {
      entries[1]!.outputUsageUnavailable = unavailable === "context-edit";
      const result = decideToolResultCleanup({ ...options, active: entries, retainedEntries: entries,
        candidateScope: [{ entryId: "next", messageIndex: 0 }],
        priorCleanup: unavailable === "prior-cleaned" ? [{ ...priorCleanup[0]!, entryId: "first", sourceRefs: [] }] : [] });
      assert(!result.applied.some(decision => decision.action === "deduplicate" || decision.action === "strip_boilerplate"), unavailable);
      assert(result.applied.every(decision => !decision.sourceRefs?.length));
    }
  }
});

test("unchanged-M opt-in applies only lossless rules in scope intersect retained history", () => {
  const raw = '{\n  "value": [1, 2, 3],\n  "precise": 9007199254740993\n}';
  const active = [tool("scoped", "a", raw), tool("outside", "b", raw), tool("retired", "c", raw)];
  const options: CleanupDecisionOptions = { active, retainedEntries: active.slice(0, 2), candidateScope: [{ entryId: "scoped", messageIndex: 0 }, { entryId: "retired", messageIndex: 0 }],
    initialMemory: emptyMemory(), finalMemory: emptyMemory(), mechanicalWhenMemoryUnchanged: true,
    semanticEdits: [{ entryId: "outside", messageIndex: 0, action: "omit" }, { entryId: "scoped", messageIndex: 0, action: "omit" }] };
  const result = decideToolResultCleanup(options);
  assert.deepEqual(result.skipped.map(s => s.reason), ["m_unchanged", "m_unchanged"]);
  assert.deepEqual(result.applied.map(d => [d.entryId, d.action, d.text]), [["scoped", "compact_json", '{"value":[1,2,3],"precise":9007199254740993}']]);
  assert.equal(decideToolResultCleanup({ ...options, mechanicalWhenMemoryUnchanged: false }).applied.length, 0);
  const empty = decideToolResultCleanup({ ...options, candidateScope: [] });
  assert.equal(empty.applied.length, 0);
  assert.deepEqual(empty.skipped.map(s => s.reason), ["m_unchanged", "m_unchanged"]);
  const disabled = decideToolResultCleanup({ ...options, disabled: true });
  assert.equal(disabled.applied.length, 0);
  assert.deepEqual(disabled.skipped.map(s => s.reason), ["not_in_candidate_scope", "not_in_candidate_scope"]);
});

test("native maintain opts into mechanical cleanup with unchanged M and accounts effective kept text", async () => {
  const source = await input();
  source.active = [user("old", "old context".repeat(1000)), user("current", "continue"),
    assistant("call", [{ type: "toolCall", id: "a", name: "read", arguments: {} }]), tool("scoped", "a", '{\n  "value": [1, 2, 3]\n}')];
  source.eligibleKeptEntryIds = ["current"];
  source.cleanupCandidateScope = [{ entryId: "scoped", messageIndex: 0 }];
  const result = await maintain(source, responder());
  assert(result.ok, JSON.stringify(result));
  assert.deepEqual(result.candidate.memory, source.memory);
  assert.equal(result.candidate.toolResultCleanup?.applied[0]?.action, "compact_json");
  const accounting = result.observations.accounting!;
  assert.equal(accounting.growthTokens, accounting.effectiveTrigger - accounting.mainAfterTokens!);
  const disabled = await maintain({ ...source, config: { ...source.config, toolResultCleanup: false } }, responder());
  assert(disabled.ok);
  assert.equal(disabled.candidate.toolResultCleanup?.applied.length, 0);
  assert(disabled.observations.accounting!.mainAfterTokens! > accounting.mainAfterTokens!);
});

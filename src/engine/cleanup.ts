import type { ActiveEntry, CleanupSkipped, CleanupUnavailable, Memory, Omission, SourceRef, ToolResultDecision, ToolResultEdit, ToolResultCleanupResult, ToolResultRef } from "./types.js";
import { isMemoryUnchanged } from "./memory.js";
import { canonical, integer, nonempty, record } from "./validation.js";

export function refKey(ref: ToolResultRef): string {
  return `${ref.entryId}:${ref.messageIndex}`;
}

function isSourceRef(value: unknown): value is SourceRef {
  return record(value) && nonempty(value.entryId) && integer(value.messageIndex) &&
    Object.keys(value).every(key => key === "entryId" || key === "messageIndex");
}

export function formatOmitMarker(ref: ToolResultRef): string {
  return `[Nunc: tool result omitted; original stored at entry ${ref.entryId} message ${ref.messageIndex}]`;
}

export function formatReplaceMarker(ref: ToolResultRef, summaryText: string): string {
  return `[Nunc summary; original stored at entry ${ref.entryId} message ${ref.messageIndex}]:\n${summaryText}`;
}

export function formatDeduplicateMarker(target: ToolResultRef, keeper: ToolResultRef): string {
  return `[Nunc: identical tool result deduplicated; identical to entry ${keeper.entryId} message ${keeper.messageIndex}]`;
}

/**
 * Lossless JSON compaction: validates full JSON syntax using JSON.parse as a
 * syntax check only, then strips whitespace strictly outside string literals.
 * Preserves exact original lexical representations of numbers (> 2^53, floats),
 * duplicate keys, and formatting. Returns null if invalid, already compact, or
 * not an object/array.
 */
export function losslessCompactJson(text: string): string | null {
  // Parse the unmodified input: String.trim accepts whitespace that JSON does not.
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object") return null;
  } catch {
    return null;
  }

  let inString = false;
  let escape = false;
  let out = "";

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;

    if (inString) {
      out += ch;
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
    } else {
      if (ch === '"') {
        inString = true;
        out += ch;
      } else if (ch !== " " && ch !== "\t" && ch !== "\n" && ch !== "\r") {
        out += ch;
      }
    }
  }

  return out.length < text.length ? out : null;
}

const SGR_ONLY_REGEX = /\x1b\[[0-9;]*m/g;
const UNSUPPORTED_ESCAPE_REGEX = /\x1b(?:\[[0-9;]*[A-LN-Za-ln-z]|\]|\(|\))/;

/** Clean terminal ANSI styling and CRLF only. Preserves unsupported terminal control streams. */
export function cleanTerminalText(text: string): string | null {
  // If text contains unsupported terminal control codes (cursor movement, screen clear, OSC), preserve verbatim
  if (UNSUPPORTED_ESCAPE_REGEX.test(text) || text.replace(SGR_ONLY_REGEX, "").includes("\x1b")) {
    return null;
  }
  const hasSgr = SGR_ONLY_REGEX.test(text);
  const hasCrlf = text.includes("\r\n");
  if (!hasSgr && !hasCrlf) {
    return null;
  }

  const cleaned = text.replace(SGR_ONLY_REGEX, "").replace(/\r\n/g, "\n");
  if (cleaned !== text && cleaned.length < text.length) {
    return cleaned;
  }
  return null;
}

export interface CleanupDecisionOptions {
  active: ActiveEntry[];
  candidateScope?: ToolResultRef[] | Set<string> | undefined;
  /** Advertised subset of candidateScope; an empty set permits only mechanical cleanup. */
  semanticCandidateScope?: ToolResultRef[] | Set<string> | undefined;
  retainedEntries: ActiveEntry[];
  initialMemory: Memory;
  finalMemory: Memory;
  keyToSlotMap?: Map<string, string> | undefined;
  retainedKeys?: Set<string> | undefined;
  semanticEdits?: unknown;
  priorCleanup?: readonly ToolResultDecision[];
  /** Saved decisions shown to extraction, including ones that expire at the final K boundary. */
  extractionCleanup?: readonly ToolResultDecision[];
  omissions?: Omission[] | undefined;
  disabled?: boolean | undefined;
  /** Native compaction only: lossless rules may run without a memory change. */
  mechanicalWhenMemoryUnchanged?: boolean;
}

export function messageTextContent(message: ActiveEntry["messages"][number]): string | null {
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return null;
  if (!message.content.every(block => block.type === "text")) return null;
  return message.content.map(block => block.text).join("\n");
}

function scopeKeys(scope?: readonly ToolResultRef[] | Set<string>): Set<string> {
  if (scope instanceof Set) return new Set([...scope].filter(key => typeof key === "string"));
  const keys = new Set<string>();
  for (const ref of Array.isArray(scope) ? scope : []) {
    if (record(ref) && typeof ref.entryId === "string" && integer(ref.messageIndex)) {
      keys.add(refKey({ entryId: ref.entryId, messageIndex: ref.messageIndex }));
    }
  }
  return keys;
}

/** Full text-only candidates in branch order, optionally limited to the largest bodies. */
export function eligibleSemanticCandidates(entries: readonly ActiveEntry[], scope: readonly ToolResultRef[] | Set<string> | undefined,
  omissions: readonly Omission[] = [], options?: { maxCount?: number }): (ToolResultRef & { toolName: string; toolCallId: string; textLength: number })[] {
  const maxCount = options?.maxCount;
  if (maxCount !== undefined && maxCount <= 0) return [];
  const keys = scopeKeys(scope);
  if (keys.size === 0) return [];
  const omitted = new Set(omissions.map(refKey));
  const candidates: (ToolResultRef & { toolName: string; toolCallId: string; textLength: number })[] = [];
  for (const entry of entries) {
    for (const [messageIndex, message] of entry.messages.entries()) {
      if (message.role !== "toolResult") continue;
      const ref = { entryId: entry.entryId, messageIndex };
      const key = refKey(ref);
      if (!keys.has(key) || omitted.has(key)) continue;
      const text = messageTextContent(message);
      if (text !== null && text.length > Math.max(formatOmitMarker(ref).length, 256)) {
        candidates.push({ ...ref, toolName: message.toolName, toolCallId: message.toolCallId, textLength: text.length });
      }
    }
  }
  if (maxCount === undefined || candidates.length <= maxCount) return candidates;
  // Stable sort breaks size ties by branch order; filter the original order for emission.
  const selected = new Set(candidates.toSorted((a, b) => b.textLength - a.textLength).slice(0, maxCount));
  return candidates.filter(candidate => selected.has(candidate));
}

/**
 * Build ordered linear toolCall -> toolResult association map.
 * Preserves existing source association contract across reused toolCall IDs.
 */
function extractToolCallAssociationMap(active: ActiveEntry[]): Map<string, { toolName: string; argsJson: string }> {
  const resultCallMap = new Map<string, { toolName: string; argsJson: string }>();
  const openCalls = new Map<string, { toolName: string; argsJson: string }>();

  for (const entry of active) {
    for (const [messageIndex, message] of entry.messages.entries()) {
      if (message.role === "assistant" && Array.isArray(message.content)) {
        for (const block of message.content) {
          if (block.type === "toolCall") {
            openCalls.set(block.id, { toolName: block.name, argsJson: canonical(block.arguments) });
          }
        }
      } else if (message.role === "toolResult") {
        const call = openCalls.get(message.toolCallId);
        if (call && call.toolName === message.toolName) {
          resultCallMap.set(`${entry.entryId}:${messageIndex}`, call);
          openCalls.delete(message.toolCallId);
        }
      }
    }
  }

  return resultCallMap;
}

function parseSemanticEdit(value: unknown): ToolResultEdit | string {
  if (!record(value) || !nonempty(value.entryId) || !integer(value.messageIndex))
    return "Edit must be an object with string entryId and non-negative integer messageIndex";
  const { entryId, messageIndex, action, text, memoryRefs, sourceRefs } = value;
  if (Object.keys(value).some(key => !["entryId", "messageIndex", "action", "text", "memoryRefs", "sourceRefs"].includes(key)))
    return "Edit contains unrecognized fields";
  if (action !== "omit" && action !== "replace") return "Action must be 'omit' or 'replace'";
  if (action === "replace" && !nonempty(text)) return "Action 'replace' requires non-empty string text";
  if (action === "omit" && "text" in value) return "Action 'omit' must not specify text";
  if (memoryRefs !== undefined && (!Array.isArray(memoryRefs) || !memoryRefs.every(nonempty)))
    return "memoryRefs must be an array of non-empty strings";
  if (sourceRefs !== undefined && (!Array.isArray(sourceRefs) || !sourceRefs.every(isSourceRef)))
    return "sourceRefs must be an array of { entryId, messageIndex } objects";
  return { entryId, messageIndex, action,
    ...(typeof text === "string" ? { text } : {}),
    ...(memoryRefs !== undefined ? { memoryRefs } : {}),
    ...(sourceRefs !== undefined ? { sourceRefs } : {}) };
}

function skippedEdit(value: unknown, reason: CleanupSkipped["reason"], details: string): CleanupSkipped {
  const item = record(value) ? value : {};
  return {
    entryId: typeof item.entryId === "string" ? item.entryId : "",
    messageIndex: integer(item.messageIndex) ? item.messageIndex : 0,
    ...(typeof item.action === "string" ? { action: item.action } : {}),
    reason, details,
  };
}

/** Pure deterministic decision engine for mechanical rules and semantic tool-result edits. */
export function decideToolResultCleanup(options: CleanupDecisionOptions): ToolResultCleanupResult {
  const {
    active,
    retainedEntries,
    initialMemory,
    finalMemory,
    keyToSlotMap = new Map(),
    retainedKeys = new Set(finalMemory.slots.map(s => s.id)),
    semanticEdits,
    omissions = [],
    disabled = false,
  } = options;

  const applied: ToolResultDecision[] = [];
  const skipped: CleanupSkipped[] = [];

  const mChanged = !isMemoryUnchanged(initialMemory, finalMemory);
  if (!mChanged || disabled) {
    if (Array.isArray(semanticEdits)) {
      for (const edit of semanticEdits) {
        skipped.push(disabled ? skippedEdit(edit, "not_in_candidate_scope", "Tool result cleanup feature disabled")
          : skippedEdit(edit, "m_unchanged", "Memory M did not change in this transaction"));
      }
    }
    if (disabled || !options.mechanicalWhenMemoryUnchanged) return { applied: [], skipped };
  }

  // Candidate scope must be explicitly supplied by caller; pure engine never manufactures scope
  const candidateScopeSet = scopeKeys(options.candidateScope);
  const advertisedScope = options.semanticCandidateScope === undefined ? undefined : scopeKeys(options.semanticCandidateScope);

  // Intersect candidate scope with final retained entries
  const retainedMessageKeys = new Set<string>();
  for (const entry of retainedEntries) {
    for (const [i] of entry.messages.entries()) {
      retainedMessageKeys.add(`${entry.entryId}:${i}`);
    }
  }
  const cleanedSources = new Set((options.priorCleanup ?? []).map(refKey));
  const protectedRefs = new Set((options.priorCleanup ?? []).flatMap(decision => [decision, ...(decision.sourceRefs ?? [])]).map(refKey));
  const unavailableSources = new Set(active.filter(entry => entry.outputUsageUnavailable)
    .flatMap(entry => entry.messages.map((_, index) => `${entry.entryId}:${index}`)));
  for (const key of candidateScopeSet) {
    if (!retainedMessageKeys.has(key) || protectedRefs.has(key) || unavailableSources.has(key)) {
      candidateScopeSet.delete(key);
    }
  }

  const messageMap = new Map<string, ActiveEntry["messages"][number]>();
  for (const entry of active) {
    for (const [messageIndex, message] of entry.messages.entries()) {
      messageMap.set(`${entry.entryId}:${messageIndex}`, message);
    }
  }

  const toolCallMap = extractToolCallAssociationMap(active);

  const candidateSemanticEdits: ToolResultEdit[] = [];

  if (mChanged && semanticEdits !== undefined) {
    if (!Array.isArray(semanticEdits)) {
      skipped.push({
        entryId: "",
        messageIndex: 0,
        reason: "invalid_shape",
        details: "toolResultEdits must be an array",
      });
    } else {
      for (const item of semanticEdits) {
        const parsed = parseSemanticEdit(item);
        if (typeof parsed === "string") skipped.push(skippedEdit(item, "invalid_shape", parsed));
        else candidateSemanticEdits.push(parsed);
      }
    }
  }

  // Mechanical rules evaluation
  const protectedKeepers = new Set<string>();
  const mechanicalDecisions = new Map<string, ToolResultDecision>();

  // Deduplication tracker: sameSourceKey -> keeper in retainedEntries
  const seenIdentical = new Map<string, ToolResultRef>();

  for (const entry of active) {
    for (const [messageIndex, message] of entry.messages.entries()) {
      if (message.role !== "toolResult" || !Array.isArray(message.content) || message.content.length !== 1) continue;
      const ref: ToolResultRef = { entryId: entry.entryId, messageIndex };
      const key = refKey(ref);
      if (cleanedSources.has(key) || unavailableSources.has(key)) continue;
      const text = messageTextContent(message);
      if (text === null) continue;

      const toolName = message.toolName;
      const call = toolCallMap.get(key);
      const isRetained = retainedMessageKeys.has(key);

      // Deduplication: require matching toolName AND call arguments
      if (call) {
        const sameSourceKey = `${toolName}\0${call.argsJson}\0${text}`;
        const existing = seenIdentical.get(sameSourceKey);

        if (!existing) {
          if (isRetained) {
            seenIdentical.set(sameSourceKey, ref);
          }
        } else if (candidateScopeSet.has(key)) {
          const marker = formatDeduplicateMarker(ref, existing);
          const netSavings = text.length - marker.length;
          if (netSavings > 0) {
            protectedKeepers.add(refKey(existing));
            mechanicalDecisions.set(key, {
              entryId: ref.entryId,
              messageIndex: ref.messageIndex,
              toolCallId: message.toolCallId,
              toolName,
              kind: "mechanical",
              action: "deduplicate",
              text: marker,
              originalLength: text.length,
              cleanedLength: marker.length,
              netSavings,
              sourceRefs: [existing],
            });
          }
        }
      }

      // If not deduplicated, try JSON compaction and terminal cleaning.
      if (candidateScopeSet.has(key) && !mechanicalDecisions.has(key)) {
        // Family: Truly lossless JSON compact
        const compactJson = losslessCompactJson(text);
        if (compactJson !== null) {
          const netSavings = text.length - compactJson.length;
          if (netSavings > 0) {
            mechanicalDecisions.set(key, {
              entryId: ref.entryId,
              messageIndex: ref.messageIndex,
              toolCallId: message.toolCallId,
              toolName,
              kind: "mechanical",
              action: "compact_json",
              text: compactJson,
              originalLength: text.length,
              cleanedLength: compactJson.length,
              netSavings,
            });
            continue;
          }
        }

        // Family: Constrained Terminal ANSI SGR & CRLF cleaning
        const cleanedTerminal = cleanTerminalText(text);
        if (cleanedTerminal !== null) {
          const netSavings = text.length - cleanedTerminal.length;
          if (netSavings > 0) {
            mechanicalDecisions.set(key, {
              entryId: ref.entryId,
              messageIndex: ref.messageIndex,
              toolCallId: message.toolCallId,
              toolName,
              kind: "mechanical",
              action: "clean_terminal",
              text: cleanedTerminal,
              originalLength: text.length,
              cleanedLength: cleanedTerminal.length,
              netSavings,
            });
            continue;
          }
        }
      }
    }
  }

  // Protected keepers receive ZERO mechanical modifications
  for (const keeperKey of protectedKeepers) {
    mechanicalDecisions.delete(keeperKey);
  }

  // Semantic edits evaluation
  const eligibleEdits = new Map<string, ToolResultDecision[]>();
  const omittedSources = new Set(omissions.map(refKey));
  const extractionCleanup = new Set((options.extractionCleanup ?? []).map(refKey));

  for (const edit of candidateSemanticEdits) {
    const key = refKey(edit);
    if (advertisedScope && !advertisedScope.has(key)) {
      skipped.push(skippedEdit(edit, "not_in_candidate_scope", "Tool result was not advertised for semantic cleanup"));
      continue;
    }
    const message = messageMap.get(key);

    if (!message) {
      skipped.push({
        entryId: edit.entryId,
        messageIndex: edit.messageIndex,
        action: edit.action,
        reason: "not_a_tool_result",
        details: "Referenced entry or message was not found in active history",
      });
      continue;
    }

    if (message.role !== "toolResult") {
      skipped.push({
        entryId: edit.entryId,
        messageIndex: edit.messageIndex,
        action: edit.action,
        reason: "not_a_tool_result",
        details: `Referenced message role is '${message.role}', not 'toolResult'`,
      });
      continue;
    }

    if (!candidateScopeSet.has(key) || extractionCleanup.has(key)) {
      skipped.push({
        entryId: edit.entryId,
        messageIndex: edit.messageIndex,
        action: edit.action,
        reason: "not_in_candidate_scope",
        details: unavailableSources.has(key) ? "Tool result changed by native context_edit"
          : protectedRefs.has(key) ? "Tool result is protected by prior cleanup"
          : extractionCleanup.has(key) ? "Extraction saw a saved replacement, not the full retained tool result"
          : "Tool result is not within the eligible candidate scope",
      });
      continue;
    }

    const originalText = messageTextContent(message);
    if (originalText === null) {
      skipped.push({
        entryId: edit.entryId,
        messageIndex: edit.messageIndex,
        action: edit.action,
        reason: "non_text_content",
        details: "Tool result contains non-text or mixed blocks (e.g. image); semantic edit refused",
      });
      continue;
    }

    if (omittedSources.has(key)) {
      skipped.push({
        entryId: edit.entryId,
        messageIndex: edit.messageIndex,
        action: edit.action,
        reason: "has_omissions",
        details: "Tool result had omissions in extraction input; incomplete source cannot be semantically cleaned",
      });
      continue;
    }

    // Keep the full original for deduplicated results.
    if (protectedKeepers.has(key)) {
      skipped.push({
        entryId: edit.entryId,
        messageIndex: edit.messageIndex,
        action: edit.action,
        reason: "keeper_protected",
        details: "Tool result is a protected keeper for results in this batch; retaining full copy",
      });
      continue;
    }

    // Memory dependencies validation
    let memoryRefError: string | null = null;
    const finalMemoryRefs: string[] = [];
    if (edit.memoryRefs && edit.memoryRefs.length > 0) {
      for (const mRef of edit.memoryRefs) {
        if (!retainedKeys.has(mRef)) {
          memoryRefError = `Dependency memory ref '${mRef}' was removed or dropped by budget selection`;
          break;
        }
        finalMemoryRefs.push(keyToSlotMap.get(mRef) ?? mRef);
      }
    }
    if (memoryRefError !== null) {
      skipped.push({
        entryId: edit.entryId,
        messageIndex: edit.messageIndex,
        action: edit.action,
        reason: "missing_memory_dependency",
        details: memoryRefError,
      });
      continue;
    }

    // Source dependencies validation: must point to a full, unmodified source message
    let sourceRefError: string | null = null;
    if (edit.sourceRefs && edit.sourceRefs.length > 0) {
      for (const sRef of edit.sourceRefs) {
        const sKey = refKey(sRef);
        if (!retainedMessageKeys.has(sKey)) {
          sourceRefError = `Source ref '${sKey}' is not in final retained history (retired or non-existent)`;
          break;
        }
        if (unavailableSources.has(sKey)) {
          sourceRefError = `Source ref '${sKey}' was changed by native context_edit and is not a separate full source in both extraction and final K`;
          break;
        }
        if (sKey === key || cleanedSources.has(sKey) || extractionCleanup.has(sKey) || omittedSources.has(sKey)) {
          sourceRefError = `Source ref '${sKey}' is not a separate full source in both extraction and final K`;
          break;
        }
        if (mechanicalDecisions.has(sKey)) {
          sourceRefError = `Source ref '${sKey}' receives a mechanical modification in this batch and is not a full original copy`;
          break;
        }
      }
    }
    if (sourceRefError !== null) {
      skipped.push({
        entryId: edit.entryId,
        messageIndex: edit.messageIndex,
        action: edit.action,
        reason: "missing_source_dependency",
        details: sourceRefError,
      });
      continue;
    }

    const cleanedText = edit.action === "omit"
      ? formatOmitMarker(edit)
      : formatReplaceMarker(edit, edit.text!);

    const netSavings = originalText.length - cleanedText.length;
    if (netSavings <= 0) {
      skipped.push({
        entryId: edit.entryId,
        messageIndex: edit.messageIndex,
        action: edit.action,
        reason: "no_net_savings",
        details: `Cleaned text length (${cleanedText.length}) >= original text length (${originalText.length})`,
      });
      continue;
    }

    const candidates = eligibleEdits.get(key) ?? [];
    candidates.push({
      entryId: edit.entryId,
      messageIndex: edit.messageIndex,
      toolCallId: message.toolCallId,
      toolName: message.toolName,
      kind: "semantic",
      action: edit.action,
      text: cleanedText,
      originalLength: originalText.length,
      cleanedLength: cleanedText.length,
      netSavings,
      ...(finalMemoryRefs.length > 0 ? { memoryRefs: finalMemoryRefs } : {}),
      ...(edit.sourceRefs && edit.sourceRefs.length > 0 ? { sourceRefs: edit.sourceRefs } : {}),
    });
    eligibleEdits.set(key, candidates);
  }

  // Only locally valid proposals may conflict. Duplicate targets stay verbatim
  // and therefore do not veto edits that rely on their original content.
  for (const [key, candidates] of eligibleEdits) {
    if (candidates.length === 1) continue;
    eligibleEdits.delete(key);
    mechanicalDecisions.delete(key);
    for (const { entryId, messageIndex, action } of candidates) skipped.push({
      entryId, messageIndex, action, reason: "duplicate_edit",
      details: `Conflicting multiple edits in same batch for ${key}; retaining original`,
    });
  }
  const finalDecisionMap = mechanicalDecisions;
  for (const [key, [decision]] of eligibleEdits) {
    if (!decision) continue;
    const dependency = decision.sourceRefs?.find(ref => eligibleEdits.has(refKey(ref)));
    if (dependency) {
      const { entryId, messageIndex, action } = decision;
      skipped.push({ entryId, messageIndex, action, reason: "missing_source_dependency",
        details: `Source ref '${refKey(dependency)}' is also proposed for omission/replacement in this batch` });
    } else finalDecisionMap.set(key, decision);
  }

  // Stable ordering by active entry and message index
  for (const entry of active) {
    for (const [messageIndex] of entry.messages.entries()) {
      const key = `${entry.entryId}:${messageIndex}`;
      const decision = finalDecisionMap.get(key);
      if (decision) {
        applied.push(decision);
      }
    }
  }

  return { applied, skipped };
}

/** Keep only decisions whose target and full-source dependencies survive this suffix. */
export function retainedToolResultCleanup(entries: readonly ActiveEntry[], decisions: readonly ToolResultDecision[]): ToolResultDecision[] {
  const retained = new Set(entries.map(entry => entry.entryId));
  return decisions.filter(decision => retained.has(decision.entryId) &&
    !decision.sourceRefs?.some(ref => !retained.has(ref.entryId)));
}

/** Carry valid saved K decisions without applying them or admitting new edits. */
export function disabledToolResultCleanup(kept: readonly ActiveEntry[], saved: readonly ToolResultDecision[]):
  Pick<ToolResultCleanupResult, "persisted" | "unavailable"> {
  const entries = new Map(kept.map(entry => [entry.entryId, entry]));
  const persisted: ToolResultDecision[] = [], unavailable: CleanupUnavailable[] = [];
  const messageAt = (ref: ToolResultRef) => {
    const entry = entries.get(ref.entryId);
    return !entry?.outputUsageUnavailable ? entry?.messages[ref.messageIndex] : undefined;
  };
  for (const decision of saved) {
    // Check the identity independently of the rest of the saved payload so an
    // invalid payload can still report which reference was dropped.
    if (!record(decision) || !nonempty(decision.entryId) || !integer(decision.messageIndex)) {
      unavailable.push({ reason: "invalid_saved_decision" });
      continue;
    }
    const { entryId, messageIndex } = decision;
    const ref = { entryId, messageIndex };
    if (typeof decision.text !== "string" || decision.cleanedLength !== decision.text.length ||
        !integer(decision.originalLength) || !integer(decision.netSavings, 1) || decision.originalLength - decision.cleanedLength !== decision.netSavings ||
        (decision.kind !== "mechanical" && decision.kind !== "semantic") ||
        !["omit", "replace", "deduplicate", "compact_json", "clean_terminal", "strip_boilerplate", "compact_toc"].includes(decision.action) ||
        !nonempty(decision.toolCallId) || !nonempty(decision.toolName) ||
        (decision.memoryRefs !== undefined && (!Array.isArray(decision.memoryRefs) || !decision.memoryRefs.every(nonempty))) ||
        (decision.sourceRefs !== undefined && (!Array.isArray(decision.sourceRefs) || !decision.sourceRefs.every(isSourceRef)))) {
      unavailable.push({ ref, reason: "invalid_saved_decision" });
      continue;
    }
    const message = messageAt(ref);
    if (!message || projectCleanedMessage(message, decision) === message || messageTextContent(message)?.length !== decision.originalLength) {
      unavailable.push({ ref, reason: "target_unavailable" });
    } else if (decision.sourceRefs?.some(source => !messageAt(source))) {
      unavailable.push({ ref, reason: "source_unavailable" });
    } else {
      persisted.push(decision);
      unavailable.push({ ref, reason: "disabled" });
    }
  }
  return { persisted, unavailable };
}

/** Shallow replay for costing; public projection detaches original messages. */
export function projectCleanedMessage(message: ActiveEntry["messages"][number], decision: ToolResultDecision): ActiveEntry["messages"][number] {
  if (message.role !== "toolResult" || decision.toolCallId !== message.toolCallId || decision.toolName !== message.toolName ||
      message.content.some(block => block.type !== "text")) return message;
  return { ...message, content: [{ type: "text", text: decision.text }] };
}

/** Pure helper to project active entries with applied tool-result cleanups. Returns a new detached copy. */
export function applyToolResultCleanup(entries: ActiveEntry[], decisions: ToolResultDecision[]): ActiveEntry[] {
  if (decisions.length === 0) return structuredClone(entries);

  const decisionMap = new Map<string, ToolResultDecision>();
  for (const d of decisions) {
    decisionMap.set(`${d.entryId}:${d.messageIndex}`, d);
  }

  const result: ActiveEntry[] = [];
  for (const entry of entries) {
    const newMessages = entry.messages.map((message, messageIndex) => {
      const decision = decisionMap.get(`${entry.entryId}:${messageIndex}`);
      return structuredClone(decision ? projectCleanedMessage(message, decision) : message);
    });

    result.push({
      ...entry,
      messages: newMessages,
    });
  }

  return result;
}

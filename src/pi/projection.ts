import { createHash } from "node:crypto";
import { convertToLlm, sessionEntryToContextMessages, type SessionEntry } from "@earendil-works/pi-coding-agent";
import type { MaintenanceInput } from "../engine/types.js";
import { selectMaintenanceCalibration } from "../engine/calibration.js";
import type { ActiveEntry, Memory, MechanicalFallbackInfo, SlotProvenance, ToolResultDecision, ToolResultRef } from "../engine/index.js";
import { applyToolResultCleanup, renderMemoryWithFallback, emptyMemory, legacyRenderMemory } from "../engine/index.js";
import { canonical, EngineError, integer, record, requireThat, validateMemory } from "../engine/validation.js";

/** Private CustomEntry type. Replaceable encoding; not a public SDK. */
export const MANUAL_MEMORY_TYPE = "nunc.memory";

/** Non-context CustomEntry, never a memory record or a checkpoint. */
export const MAINTENANCE_CALIBRATION_TYPE = "nunc.maintenance-calibration";

/** Read only the selected getBranch() path. buildContextEntries() can omit older measurement records. */
export function projectMaintenanceCalibration(branch: readonly SessionEntry[], input: Omit<MaintenanceInput, "signal">) {
  return selectMaintenanceCalibration(input, branchCalibrationRecords(branch));
}

export function branchCalibrationRecords(branch: readonly SessionEntry[]): unknown[] {
  return branch.flatMap(entry => {
    if (entry.type === "custom" && entry.customType === MAINTENANCE_CALIBRATION_TYPE) return [entry.data];
    if (entry.type === "compaction" && record(entry.details) && entry.details.maintenanceCalibration !== undefined) return [entry.details.maintenanceCalibration];
    return [];
  });
}

export function isManualMemoryEntry(entry: SessionEntry): entry is Extract<SessionEntry, { type: "custom" }> {
  return entry.type === "custom" && entry.customType === MANUAL_MEMORY_TYPE;
}

type StoredDecision = ToolResultDecision & { sourceDigest: string; sourceRefDigests?: string[]; argumentsDigest?: string };
const digestPattern = /^[a-f0-9]{64}$/;
const validRef = (value: unknown): value is ToolResultRef => record(value) && Object.keys(value).every(key => key === "entryId" || key === "messageIndex") &&
  typeof value.entryId === "string" && value.entryId.trim().length > 0 && integer(value.messageIndex);
function dependencyDigest(active: ReadonlyMap<string, ActiveEntry>, ref: ToolResultRef): string | undefined {
  const entry = active.get(ref.entryId);
  const message = entry?.messages[ref.messageIndex];
  if (!message || entry?.outputUsageUnavailable) return undefined;
  return sourceDigest(JSON.stringify({ role: message.role, content: message.content,
    ...(message.role === "toolResult" ? { toolCallId: message.toolCallId, toolName: message.toolName } : {}) }));
}
const sourceDigest = (value: string | readonly unknown[]) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function toolSourceDigest(message: ActiveEntry["messages"][number], text: string): string {
  return Array.isArray(message.content) && message.content.length > 1 ? sourceDigest(message.content) : sourceDigest(text);
}

// Shared with the manual save owner; only confirmed records may activate cleanup.
const UNCONFIRMED_CLEANUP = Symbol.for("nunc.memory.unconfirmed-cleanup");
function unconfirmedCleanup(): WeakSet<SessionEntry> {
  const global = globalThis as typeof globalThis & { [UNCONFIRMED_CLEANUP]?: WeakSet<SessionEntry> };
  return global[UNCONFIRMED_CLEANUP] ??= new WeakSet();
}
export function setCleanupUnconfirmed(entry: SessionEntry | undefined): void {
  if (entry) unconfirmedCleanup().add(entry);
}

type ContextEdit = Extract<SessionEntry, { type: "context_edit" }>;
/** Match Pi's role-preserving projectContextEntry before any LLM conversion. */
export function effectiveEntryMessages(entry: SessionEntry, edit?: ContextEdit): ReturnType<typeof sessionEntryToContextMessages> {
  if (edit?.replacement === null || isManualMemoryEntry(entry)) return [];
  return sessionEntryToContextMessages(entry).filter(message => message.role !== "compactionSummary" &&
    message.role !== "system" && !(message.role === "assistant" && ["error", "aborted"].includes(message.stopReason)))
    .map(message => {
      if (!edit?.replacement || !["user", "assistant", "toolResult", "custom"].includes(message.role)) return message;
      const body = edit.replacement.content;
      const content = (message.role === "assistant" || message.role === "toolResult") && typeof body === "string"
        ? [{ type: "text" as const, text: body }] : body;
      return { ...message, content } as typeof message;
    });
}
const refKey = (ref: ToolResultRef) => `${ref.entryId}:${ref.messageIndex}`;
function resultCalls(active: readonly Pick<ActiveEntry, "entryId" | "messages" | "outputUsageUnavailable">[]) {
  type Call = { entryId: string; name: string; digest: string; edited: boolean };
  const open = new Map<string, Call | null>();
  const calls = new Map<string, Call>();
  for (const entry of active) for (const [messageIndex, message] of entry.messages.entries()) {
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const block of message.content) if (block.type === "toolCall") {
        open.set(block.id, open.has(block.id) || block.argumentsError ? null :
          { entryId: entry.entryId, name: block.name, digest: sourceDigest(canonical(block.arguments)), edited: entry.outputUsageUnavailable === true });
      }
    } else if (message.role === "toolResult") {
      const call = open.get(message.toolCallId);
      if (call?.name === message.toolName) calls.set(refKey({ entryId: entry.entryId, messageIndex }), call);
      open.delete(message.toolCallId);
    }
  }
  return calls;
}
function dedupBinding(decision: ToolResultDecision, calls: ReturnType<typeof resultCalls>, mapped?: ReadonlyMap<string, unknown>) {
  const target = calls.get(refKey(decision));
  const keeper = decision.sourceRefs?.length === 1 ? calls.get(refKey(decision.sourceRefs[0]!)) : undefined;
  if (target && keeper && target.name === keeper.name && target.digest === keeper.digest &&
      (!mapped || mapped.has(target.entryId) && mapped.has(keeper.entryId))) return { digest: target.digest, edited: target.edited || keeper.edited };
}
function validDedup(decision: ToolResultDecision, calls: ReturnType<typeof resultCalls>, mapped?: ReadonlyMap<string, unknown>): boolean {
  const binding = dedupBinding(decision, calls, mapped);
  if (!binding) return false;
  return "argumentsDigest" in decision ? decision.argumentsDigest === binding.digest : !binding.edited;
}
function matchingToolText(message: LayoutMessage | undefined, decision: ToolResultDecision): string | undefined {
  if (message?.role !== "toolResult" || message.toolName !== decision.toolName || message.toolCallId !== decision.toolCallId ||
      !Array.isArray(message.content) || !message.content.every(block => record(block) && block.type === "text" && typeof block.text === "string")) return;
  const text = message.content.map(block => block.text).join("\n");
  if (text.length === decision.originalLength) return text;
}
export function sealDecisions(active: readonly ActiveEntry[], decisions: readonly ToolResultDecision[]): StoredDecision[] {
  const byId = new Map(active.map(entry => [entry.entryId, entry]));
  const calls = decisions.some(d => d.action === "deduplicate") ? resultCalls(active) : undefined;
  return decisions.map(decision => {
    const source = byId.get(decision.entryId)?.messages[decision.messageIndex];
    const text = matchingToolText(source, decision);
    if (!source || text === undefined) throw new EngineError("INPUT", "Cleanup source changed before native save");
    const sourceRefDigests = decision.sourceRefs?.map(ref => {
      const digest = dependencyDigest(byId, ref);
      if (digest === undefined) throw new EngineError("INPUT", "Cleanup dependency changed before native save");
      return digest;
    });
    const argumentsDigest = calls && decision.action === "deduplicate" ? dedupBinding(decision, calls)?.digest : undefined;
    return { ...decision, sourceDigest: toolSourceDigest(source, text), ...(sourceRefDigests ? { sourceRefDigests } : {}),
      ...(argumentsDigest ? { argumentsDigest } : {}) };
  });
}
function readDecisions(data: unknown): { valid: StoredDecision[]; invalid: string[] } {
  if (!record(data) || data.toolResultCleanup === undefined) return { valid: [], invalid: [] };
  if (!Array.isArray(data.toolResultCleanup)) return { valid: [], invalid: ["invalid saved cleanup decisions"] };
  const valid: StoredDecision[] = [], invalid: string[] = [];
  for (const value of data.toolResultCleanup) {
    if (record(value) && typeof value.entryId === "string" && integer(value.messageIndex) &&
        typeof value.toolCallId === "string" && typeof value.toolName === "string" && typeof value.text === "string" &&
        (value.kind === "semantic" || value.kind === "mechanical") &&
        integer(value.originalLength) && integer(value.cleanedLength) && value.cleanedLength === value.text.length &&
        integer(value.netSavings, 1) && value.netSavings === value.originalLength - value.cleanedLength &&
        typeof value.action === "string" && ["omit", "replace", "deduplicate", "compact_json", "clean_terminal", "strip_boilerplate", "compact_toc"].includes(value.action) &&
        (value.memoryRefs === undefined || Array.isArray(value.memoryRefs) && value.memoryRefs.every(ref => typeof ref === "string" && ref.length > 0)) &&
        (value.sourceRefs === undefined || Array.isArray(value.sourceRefs) && value.sourceRefs.every(validRef)) &&
        (value.sourceRefDigests === undefined || Array.isArray(value.sourceRefDigests) && Array.isArray(value.sourceRefs) &&
          value.sourceRefDigests.length === value.sourceRefs.length && value.sourceRefDigests.every(digest => typeof digest === "string" && digestPattern.test(digest))) &&
        (value.argumentsDigest === undefined || typeof value.argumentsDigest === "string" && digestPattern.test(value.argumentsDigest)) &&
        typeof value.sourceDigest === "string" && digestPattern.test(value.sourceDigest)) valid.push(value as unknown as StoredDecision);
    else invalid.push(record(value) && typeof value.entryId === "string" && integer(value.messageIndex) ? `${value.entryId}:${value.messageIndex}` : "invalid saved cleanup decision");
  }
  return { valid, invalid };
}

export function decodeManualMemory(data: unknown): Memory {
  requireThat(record(data) && "nunc" in data, "INPUT", "Invalid Nunc manual memory record");
  validateMemory(data.nunc);
  return structuredClone(data.nunc);
}

function checkpointFallback(details: unknown): MechanicalFallbackInfo | undefined {
  if (!record(details) || details.mechanicalFallback === undefined) return;
  const f = details.mechanicalFallback;
  requireThat(record(f) && f.code === "RESPONSE" && typeof f.message === "string" &&
    integer(f.retiredEntryCount, 1) &&
    typeof f.firstKeptEntryId === "string" && f.firstKeptEntryId.length > 0, "INPUT", "Invalid mechanical fallback record");
  return { code: f.code, message: f.message, retiredEntryCount: f.retiredEntryCount, firstKeptEntryId: f.firstKeptEntryId };
}
function checkpointMemory(latest: Extract<SessionEntry, { type: "compaction" }>): Memory {
  const details: unknown = latest.details;
  if (record(details) && "nunc" in details) {
    validateMemory(details.nunc);
    const fallback = checkpointFallback(details);
    requireThat(!fallback || fallback.firstKeptEntryId === latest.firstKeptEntryId, "INPUT", "Mechanical fallback and checkpoint boundary disagree");
    const expectedCurrent = renderMemoryWithFallback(details.nunc.slots, fallback);
    const expectedLegacy = legacyRenderMemory(details.nunc.slots);
    if (latest.summary !== expectedCurrent && (details.mechanicalFallback !== undefined || latest.summary !== expectedLegacy)) {
      throw new EngineError("INPUT", "Nunc snapshot and summary disagree");
    }
    return structuredClone(details.nunc);
  }
  if (latest.summary.trim()) {
    const trimmed = latest.summary.trim();
    if (trimmed.startsWith("Nunc working memory (session-local")) {
      const newline = trimmed.indexOf("\n");
      if (newline >= 0) {
        try {
          const parsed = JSON.parse(trimmed.slice(newline + 1));
          if (Array.isArray(parsed)) {
            const memory: Memory = { version: 1, nextId: 1, slots: parsed };
            validateMemory(memory);
            return memory;
          }
        } catch {
          throw new EngineError("INPUT", "Corrupt legacy memory summary");
        }
      }
      throw new EngineError("INPUT", "Corrupt legacy memory summary");
    }
    return { version: 1, nextId: 1, slots: [{ id: "legacy", text: latest.summary }] };
  }
  return emptyMemory();
}

/** Derive unchanged-body continuity from commits on the selected branch, never persisted age. */
export function deriveSlotProvenance(branch: readonly SessionEntry[], active: readonly ActiveEntry[], memory: Memory): Record<string, SlotProvenance> {
  if (!memory.slots.length || !branch.length) return {};
  const activeIds = new Set(active.map(e => e.entryId));
  let visible = false, turns = 0, compactions = 0;
  type Origin = { text: string; at?: { turns: number; compactions: number; inWindow: boolean } };
  let origins = new Map<string, Origin>();
  let unknown = false;
  for (const entry of branch) {
    visible ||= activeIds.has(entry.id);
    if (entry.type === "message" && entry.message.role === "user") turns++;
    if (entry.type === "compaction") compactions++;
    if (entry.type !== "compaction" && !isManualMemoryEntry(entry)) continue;
    try {
      const { slots } = entry.type === "compaction" ? checkpointMemory(entry) : decodeManualMemory(entry.data);
      origins = new Map(slots.map(({ id, text }) => {
        const prior = origins.get(id);
        return [id, prior?.text === text ? prior : { text, ...(unknown ? {} : {
          at: { turns, compactions, inWindow: visible && entry.type !== "compaction" },
        }) }];
      }));
      unknown = false;
    } catch {
      origins.clear();
      unknown = true;
    }
  }
  return Object.fromEntries(memory.slots.flatMap(({ id, text }) => {
    const origin = origins.get(id);
    return origin?.text === text && origin.at ? [[id, { unmodifiedTurns: turns - origin.at.turns,
      unmodifiedCompactions: compactions - origin.at.compactions, originInActiveWindow: origin.at.inWindow }]] : [];
  }));
}

/** Entries after the latest native checkpoint on the selected path. Kept-range history is not replayed. */
export function entriesAfterLatestCheckpoint(entries: readonly SessionEntry[], latestId?: string): readonly SessionEntry[] {
  if (latestId === undefined) return entries;
  const byId = new Map(entries.map(entry => [entry.id, entry]));
  const leaf = entries.at(-1);
  if (!leaf || leaf.id === latestId) return [];
  const after: SessionEntry[] = [];
  const seen = new Set<string>();
  let current: SessionEntry | undefined = leaf;
  while (current && current.id !== latestId) {
    if (seen.has(current.id)) throw new EngineError("INPUT", "Session path cycle");
    seen.add(current.id);
    after.push(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return current ? after.reverse() : [];
}

export function memoryRevision(sessionId: string, leafId: string | null, entries: readonly SessionEntry[]): string {
  const latest = entries.find(entry => entry.type === "compaction");
  const head = entriesAfterLatestCheckpoint(entries, latest?.id).findLast(isManualMemoryEntry)?.id ?? "";
  return `${sessionId}\n${latest?.id ?? ""}\n${head}\n${leafId ?? ""}`;
}

/** Same session/checkpoint/manual head, and the read leaf is still the selected leaf or an ancestor of it. */
export function revisionApplies(revision: string, sessionId: string, leafId: string | null, entries: readonly SessionEntry[], branch: readonly { id: string }[]): boolean {
  const current = memoryRevision(sessionId, leafId, entries);
  const read = revision.split("\n");
  const now = current.split("\n");
  if (read.length !== 4 || now.length !== 4 || read[0] !== now[0] || read[1] !== now[1] || read[2] !== now[2]) return false;
  return read[3] === now[3] || Boolean(read[3] && branch.some(entry => entry.id === read[3]));
}

/** Input MUST be buildContextEntries() for the selected leaf, never getEntries(). */
export function project(entries: readonly SessionEntry[]): { memory: Memory; active: ActiveEntry[]; cleanup: ToolResultDecision[]; savedCleanupCount: number; unavailable: string[]; latestId?: string; mechanicalFallback?: MechanicalFallbackInfo } {
  const latest = entries.find(e => e.type === "compaction");
  let memory = emptyMemory();
  let mechanicalFallback: MechanicalFallbackInfo | undefined;
  let saved = readDecisions(undefined);
  if (latest?.type === "compaction") {
    memory = checkpointMemory(latest);
    mechanicalFallback = checkpointFallback(latest.details);
    if (!unconfirmedCleanup().has(latest)) saved = readDecisions(latest.details);
  }
  for (const entry of entriesAfterLatestCheckpoint(entries, latest?.id)) {
    if (isManualMemoryEntry(entry)) {
      memory = decodeManualMemory(entry.data);
      if (!unconfirmedCleanup().has(entry)) {
        mechanicalFallback = undefined;
        saved = readDecisions(entry.data);
      }
    }
  }
  const active: ActiveEntry[] = [];
  const edits = new Map(entries.flatMap(entry => entry.type === "context_edit" ? [[entry.targetId, entry] as const] : []));
  for (const entry of entries) {
    if (entry.type === "compaction") continue;
    const raw = effectiveEntryMessages(entry, edits.get(entry.id));
    const messages = convertToLlm(raw);
    if (!messages.length) continue;
    const sourceRole = raw[0]?.role;
    if (!sourceRole || !["user", "assistant", "toolResult", "custom", "bashExecution", "branchSummary"].includes(sourceRole)) {
      throw new EngineError("UNSUPPORTED_INPUT", `Unsupported visible entry ${entry.id}`);
    }
    active.push({ entryId: entry.id, sourceRole: sourceRole as ActiveEntry["sourceRole"], messages: structuredClone(messages),
      ...(edits.has(entry.id) ? { outputUsageUnavailable: true } : {}) });
  }
  const byId = new Map(active.map(entry => [entry.entryId, entry]));
  const unavailable: string[] = [...saved.invalid];
  const valid: StoredDecision[] = [];
  const calls = saved.valid.some(d => d.action === "deduplicate") ? resultCalls(active) : undefined;
  for (const decision of saved.valid) {
    const entry = byId.get(decision.entryId);
    const source = entry?.messages[decision.messageIndex];
    const text = matchingToolText(source, decision);
    if (entry?.outputUsageUnavailable || !source || text === undefined || toolSourceDigest(source, text) !== decision.sourceDigest ||
        (decision.action === "deduplicate" && (!calls || !validDedup(decision, calls)))) {
      unavailable.push(`${decision.entryId}:${decision.messageIndex}`);
    } else valid.push(decision);
  }
  const validIds = new Set(valid.map(d => `${d.entryId}:${d.messageIndex}`));
  const cleanup = valid.filter(d => !d.sourceRefs?.some((ref, index) => {
    const digest = dependencyDigest(byId, ref);
    return digest === undefined || validIds.has(`${ref.entryId}:${ref.messageIndex}`) ||
      (d.sourceRefDigests !== undefined && digest !== d.sourceRefDigests[index]);
  }));
  const effective = new Set(cleanup);
  for (const d of valid) if (!effective.has(d)) unavailable.push(refKey(d));
  return { memory, active, cleanup, savedCleanupCount: saved.valid.length + saved.invalid.length, unavailable, ...(mechanicalFallback ? { mechanicalFallback } : {}), ...(latest ? { latestId: latest.id } : {}) };
}

export function effectiveActive(projected: ReturnType<typeof project>, enabled: boolean): ActiveEntry[] {
  const active = enabled ? applyToolResultCleanup(projected.active, projected.cleanup) : structuredClone(projected.active);
  const manager = activeOwners.get(projected.active);
  if (manager) activeOwners.set(active, manager);
  return active;
}

export function eligibleCleanupScope(active: ActiveEntry[], prefixEntryIds: readonly string[], saved: readonly ToolResultDecision[]): ToolResultRef[] {
  if (!prefixEntryIds.length || active.length <= prefixEntryIds.length ||
      !prefixEntryIds.every((id, index) => active[index]?.entryId === id)) return [];
  return completedCleanupScope(active, prefixEntryIds.length, saved);
}

/** Compaction rebuilds K | M; unlike live edits it needs no previous sent-M anchor.
 * The engine intersects these candidates with the selected retained K. */
export function compactionCleanupScope(active: ActiveEntry[], saved: readonly ToolResultDecision[]): ToolResultRef[] {
  return completedCleanupScope(active, 0, saved);
}

function completedCleanupScope(active: ActiveEntry[], startIndex: number, saved: readonly ToolResultDecision[]): ToolResultRef[] {
  const groups: { index: number; business: boolean; pending: Set<string>; results: ToolResultRef[] }[] = [];
  const open = new Map<string, { group: typeof groups[number]; name: string }>();
  for (const [index, entry] of active.entries()) {
    for (const [messageIndex, message] of entry.messages.entries()) {
      if (message.role === "assistant" && Array.isArray(message.content)) {
        const calls = message.content.filter(b => b.type === "toolCall");
        if (calls.length) {
          const group = { index, business: calls.some(c => !c.name.startsWith("nunc_memory_")), pending: new Set(calls.map(c => c.id)), results: [] as ToolResultRef[] };
          groups.push(group);
          for (const call of calls) {
            if (open.has(call.id)) return []; // ambiguous pending association
            open.set(call.id, { group, name: call.name });
          }
        }
      } else if (message.role === "toolResult") {
        const call = open.get(message.toolCallId);
        if (!call || call.name !== message.toolName) return [];
        call.group.results.push({ entryId: entry.entryId, messageIndex });
        call.group.pending.delete(message.toolCallId);
        open.delete(message.toolCallId);
      }
    }
  }
  const newestBusiness = groups.findLast(group => group.business && group.pending.size === 0);
  const savedKeys = new Set(saved.flatMap(d => [d, ...(d.sourceRefs ?? [])]).map(ref => `${ref.entryId}:${ref.messageIndex}`));
  const allowed = new Set(groups.filter(group => group.business && group.pending.size === 0 && group !== newestBusiness)
    .flatMap(group => group.results).map(ref => `${ref.entryId}:${ref.messageIndex}`));
  return active.slice(startIndex).flatMap(entry => entry.messages.flatMap((message, messageIndex) => {
    const key = `${entry.entryId}:${messageIndex}`;
    return !entry.outputUsageUnavailable && message.role === "toolResult" && allowed.has(key) && !savedKeys.has(key) ? [{ entryId: entry.entryId, messageIndex }] : [];
  }));
}

export interface BranchHistoryOptions {
  query?: string;
  entryIds?: string[];
  limit?: number;
}
interface HistoryMessage {
  entryId: string;
  messageIndex: number;
  role: string;
  toolName?: string;
  text: string;
}
export interface BranchHistoryResult {
  matches: (Omit<HistoryMessage, "text"> & { snippet: string })[];
  entries: { entryId: string; messages: Omit<HistoryMessage, "entryId">[]; truncated: boolean; error?: string }[];
}

/** Only visible bodies are searchable: never system state, thinking, arguments or hidden entry data. */
function historyBody(message: { content: string | readonly { type: string; text?: string }[] }): string {
  return typeof message.content === "string" ? message.content
    : message.content.filter(block => block.type === "text").map(block => block.text ?? "").join("\n");
}

function branchHistoryCandidates(branch: readonly SessionEntry[], active: readonly ActiveEntry[]): HistoryMessage[] {
  const activeById = new Map(active.map(entry => [entry.entryId, entry]));
  const checkpoint = branch.findLast(entry => entry.type === "compaction");
  const boundary = checkpoint ? branch.findIndex(entry => entry.id === (checkpoint.firstKeptEntryId ?? checkpoint.id)) : 0;
  const edits = new Map(branch.flatMap(entry => entry.type === "context_edit" ? [[entry.targetId, entry] as const] : []));
  const candidates: HistoryMessage[] = [];
  for (const [index, entry] of branch.entries()) {
    if (entry.type === "compaction") continue;
    const current = activeById.get(entry.id);
    if (index >= boundary && !current) continue;
    const edit = edits.get(entry.id);
    const visible = effectiveEntryMessages(entry, edit);
    const sourceRole = visible[0]?.role;
    for (const [messageIndex, message] of convertToLlm(visible).entries()) {
      if (message.role === "system") continue;
      const text = historyBody(message);
      if (current) {
        // Only Nunc-cleaned active tool bodies qualify; native context edits do not expose their old bodies.
        const effective = current.messages[messageIndex];
        if (edit || message.role !== "toolResult" || effective?.role !== "toolResult" ||
            historyBody(effective) === text) continue;
      }
      candidates.push({ entryId: entry.id, messageIndex, role: sourceRole ?? message.role,
        ...(message.role === "toolResult" ? { toolName: message.toolName } : {}), text });
    }
  }
  return candidates;
}

interface HistoryHit { index: number; end: number; term: number; whole: boolean }
interface HistoryCluster { index: number; end: number; terms: Set<number>; whole: number }

/** Literal Unicode offsets, with whole-word evidence preferred over incidental substrings. */
function historyClusters(text: string, patterns: readonly RegExp[]): HistoryCluster[] {
  const hits: HistoryHit[] = patterns.flatMap((pattern, term) => Array.from(text.matchAll(pattern), hit => {
    const end = hit.index + hit[0].length;
    return { index: hit.index, end, term, whole:
      !/[\p{L}\p{N}_]$/u.test(text.slice(Math.max(0, hit.index - 2), hit.index)) &&
      !/^[\p{L}\p{N}_]/u.test(text.slice(end, end + 2)) };
  })).sort((a, b) => a.index - b.index);
  const counts = new Map<number, number>(), ends: number[] = [];
  const clusters: HistoryCluster[] = [];
  let right = 0, whole = 0;
  for (let left = 0; left < hits.length; left++) {
    const anchor = hits[left]!;
    while (right < hits.length && hits[right]!.index < anchor.index + 400) {
      const hit = hits[right]!;
      counts.set(hit.term, (counts.get(hit.term) ?? 0) + 1);
      whole += Number(hit.whole);
      while (ends.length && hits[ends.at(-1)!]!.end <= hit.end) ends.pop();
      ends.push(right++);
    }
    clusters.push({ index: anchor.index, end: hits[ends[0]!]!.end, terms: new Set(counts.keys()), whole });
    const count = counts.get(anchor.term)! - 1;
    if (count) counts.set(anchor.term, count); else counts.delete(anchor.term);
    whole -= Number(anchor.whole);
    if (ends[0] === left) ends.shift();
  }
  return clusters.sort((a, b) => b.terms.size - a.terms.size || b.whole - a.whole || b.index - a.index);
}

function historyWindow(text: string, cluster: HistoryCluster, limit: number, centered = false): { start: number; end: number } {
  const start = centered
    ? Math.max(0, Math.min(text.length - limit, Math.floor((cluster.index + cluster.end - limit) / 2)))
    : Math.max(0, cluster.index - Math.min(400, Math.floor((limit - Math.min(limit, cluster.end - cluster.index)) / 2)));
  return { start, end: Math.min(text.length, start + limit, cluster.end + (centered ? limit : 400)) };
}

function historySlice(text: string, start: number, end: number): string {
  // Preserve code point boundaries without exceeding the UTF-16 budget.
  if (start < end && /[\uDC00-\uDFFF]/.test(text[start]!)) start++;
  if (start < end && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
  return text.slice(start, end);
}

function historySnippet(text: string, clusters: readonly HistoryCluster[]): string {
  const best = clusters[0]!;
  // A second passage is useful only if it contributes terms missing from the best cluster.
  let second: HistoryCluster | undefined, additional = 0;
  for (const cluster of clusters) {
    if (cluster.end > best.index && cluster.index < best.end) continue;
    const coverage = [...cluster.terms].filter(term => !best.terms.has(term)).length;
    if (coverage > additional) { second = cluster; additional = coverage; }
  }
  if (second) {
    const firstRange = historyWindow(text, best, 600);
    const secondRange = historyWindow(text, second, 595);
    if (firstRange.end <= secondRange.start || secondRange.end <= firstRange.start) {
      return [firstRange, secondRange].map(range => historySlice(text, range.start, range.end)).join("\n...\n");
    }
    // Context can overlap even when the matching clusters do not. Merge it rather than losing a term.
    return historySlice(text, Math.min(firstRange.start, secondRange.start), Math.max(firstRange.end, secondRange.end));
  }
  const range = historyWindow(text, best, 1200);
  return historySlice(text, range.start, range.end);
}

/** In-memory selected-branch lookup. Pass effectiveActive() so active cleanup originals can be identified. */
export function searchBranchHistory(branch: readonly SessionEntry[], active: readonly ActiveEntry[], options: BranchHistoryOptions): BranchHistoryResult {
  requireThat(options.query === undefined || typeof options.query === "string", "INPUT", "query must be a string");
  requireThat(options.limit === undefined || integer(options.limit, 1) && options.limit <= 10, "INPUT", "limit must be an integer from 1 through 10");
  requireThat(options.entryIds === undefined || Array.isArray(options.entryIds) && options.entryIds.length <= 10 &&
    options.entryIds.every(id => typeof id === "string" && id.length > 0), "INPUT", "entryIds must contain at most 10 nonempty IDs");
  const candidates = branchHistoryCandidates(branch, active);
  // Use the same Unicode simple folding for distinct terms and match offsets.
  const terms = new Set((options.query ?? "").trim().split(/\s+/u).filter(Boolean));
  const exactTerms: RegExp[] = [], patterns: RegExp[] = [];
  for (const term of terms) {
    if (exactTerms.some(pattern => pattern.test(term))) continue;
    const literal = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    exactTerms.push(new RegExp(`^(?:${literal})$`, "iu"));
    patterns.push(new RegExp(literal, "giu"));
  }
  const limit = options.limit ?? 5;
  const ranked: { candidate: HistoryMessage; index: number; score: number; snippet: string }[] = [];
  const exact = new Map((options.entryIds ?? []).map(id => [id, [] as { candidate: HistoryMessage; best?: HistoryCluster }[]]));
  for (const [index, candidate] of candidates.entries()) {
    const clusters = patterns.length ? historyClusters(candidate.text, patterns) : [];
    const best = clusters[0];
    exact.get(candidate.entryId)?.push({ candidate, ...(best ? { best } : {}) });
    if (!best) continue;
    const covered = new Set<number>();
    for (const cluster of clusters) for (const term of cluster.terms) covered.add(term);
    const score = covered.size;
    if (ranked.length === limit && score < ranked.at(-1)!.score) continue;
    ranked.push({ candidate, index, score, snippet: historySnippet(candidate.text, clusters) });
    ranked.sort((a, b) => b.score - a.score || b.index - a.index);
    if (ranked.length > limit) ranked.pop();
  }
  const matches = ranked.map(({ candidate, snippet }) => {
    const { text: _text, ...ref } = candidate;
    return { ...ref, snippet };
  });
  const entries = [...exact].map(([entryId, source]) => {
    let remaining = 4000;
    const messages = source.map(({ candidate, best }) => {
      const { entryId: _entryId, text, ...ref } = candidate;
      const range = best && text.length > 4000 && remaining > 0
        ? historyWindow(text, best, remaining, true) : { start: 0, end: Math.min(remaining, text.length) };
      const body = historySlice(text, range.start, range.end);
      remaining -= body.length;
      return { ...ref, text: body };
    });
    return { entryId, messages, truncated: source.some(({ candidate }, index) => candidate.text.length > messages[index]!.text.length),
      ...(!source.length ? { error: "Entry unavailable in selected branch history" } : {}) };
  });
  return { matches, entries };
}

export function originalResults(projected: ReturnType<typeof project>, refs: ToolResultRef[], branch?: readonly SessionEntry[]): { ref: ToolResultRef; text?: string; error?: string; toolName?: string; isError?: boolean }[] {
  // The raw active projection retains cleanup originals. Historical fallback obeys the same retired boundary.
  let retired: HistoryMessage[] | undefined;
  return refs.map(ref => {
    const message = projected.active.find(entry => entry.entryId === ref.entryId)?.messages[ref.messageIndex];
    if (!message && branch) {
      retired ??= branchHistoryCandidates(branch, projected.active);
      const original = retired.find(entry => entry.entryId === ref.entryId && entry.messageIndex === ref.messageIndex && entry.role === "toolResult");
      const raw = branch.find(entry => entry.id === ref.entryId);
      if (original && raw?.type === "message" && raw.message.role === "toolResult") {
        const edit = branch.findLast(entry => entry.type === "context_edit" && entry.targetId === ref.entryId);
        const visible = effectiveEntryMessages(raw, edit?.type === "context_edit" ? edit : undefined)[ref.messageIndex];
        if (visible?.role !== "toolResult" || !Array.isArray(visible.content) || !visible.content.every(block => block.type === "text")) return { ref, error: "Original contains non-text blocks" };
        return { ref, text: visible.content.map(block => block.text).join("\n"), toolName: visible.toolName, isError: visible.isError };
      }
    }
    if (message?.role !== "toolResult") return { ref, error: "Original unavailable on selected path" };
    if (!Array.isArray(message.content) || !message.content.every(b => b.type === "text")) return { ref, error: "Original contains non-text blocks" };
    return { ref, text: message.content.map(b => b.text).join("\n"), toolName: message.toolName, isError: message.isError };
  });
}

// Provenance stays process-local and cannot be copied with message text/fields.
const CARRIERS_KEY = Symbol.for("nunc.memory.carriers");
const ANCHORS_KEY = Symbol.for("nunc.memory.anchors.by-manager");
const processState = globalThis as typeof globalThis & {
  [CARRIERS_KEY]?: WeakSet<object>;
  [ANCHORS_KEY]?: Map<string, Map<object, MemoryAnchor>>;
};
const carriers = processState[CARRIERS_KEY] ??= new WeakSet<object>();
const anchors = processState[ANCHORS_KEY] ??= new Map<string, Map<object, MemoryAnchor>>();
const STANDALONE_KEY = Symbol.for("nunc.memory.standalone-owner");
const standaloneState = globalThis as typeof globalThis & { [STANDALONE_KEY]?: object };
const standalone = standaloneState[STANDALONE_KEY] ??= {};
// The context adapter passes its snapshot through MemorySurface.read before
// computing the index. Carry manager identity without adding it to view DTOs.
const activeOwners = new WeakMap<object, object>();
export function bindProjectedMemoryOwner(active: readonly ActiveEntry[], manager: object): void {
  activeOwners.set(active, manager);
}
const ownedReplacements = new WeakMap<object, { manager: object; sessionId: string; original: object; replacementKey: string }>();

interface MemoryAnchor {
  content: string;
  prefixLength: number;
  prefixEntryIds: string[];
  boundary?: { entryId: string; messages: unknown[] };
}
type LayoutMessage = {
  role: string;
  stopReason?: string;
  customType?: string;
  summary?: string;
  content?: unknown;
  timestamp?: number;
  toolCallId?: string;
  toolName?: string;
};
export type MemorySession = {
  mechanicalFallback?: MechanicalFallbackInfo;
  sessionId: string;
  sessionManager?: object;
  entries?: readonly SessionEntry[];
  decisions?: readonly ToolResultDecision[];
  enabled?: boolean;
};

export function clearMemoryAnchors(sessionId?: string, sessionManager?: object): void {
  if (sessionId === undefined) {
    anchors.clear(); // Explicit process-wide reset for standalone callers.
    return;
  }
  const bucket = anchors.get(sessionId);
  if (!bucket) return;
  if (sessionManager) bucket.delete(sessionManager);
  else if (bucket.size === 1) bucket.clear();
  if (bucket.size === 0) anchors.delete(sessionId);
}
function lookupAnchor(sessionId: string, sessionManager?: object): MemoryAnchor | undefined {
  const bucket = anchors.get(sessionId);
  return sessionManager ? bucket?.get(sessionManager) : bucket?.size === 1 ? bucket.values().next().value : undefined;
}
export function peekMemoryAnchor(sessionId: string, sessionManager?: object): { content: string; prefixLength: number; prefixEntryIds: string[] } | undefined {
  const anchor = lookupAnchor(sessionId, sessionManager);
  return anchor ? { content: anchor.content, prefixLength: anchor.prefixLength, prefixEntryIds: [...anchor.prefixEntryIds] } : undefined;
}
/** Current UI index only when the stored prefix still corresponds to visible selected-path entries. */
export function currentMemoryIndex(sessionId: string, memory: Memory, active: readonly { entryId: string; messages: readonly LayoutMessage[] }[], mechanicalFallback?: MechanicalFallbackInfo, sessionManager?: object): number | undefined {
  const anchor = lookupAnchor(sessionId, sessionManager ?? activeOwners.get(active));
  if (!anchor || (!memory.slots.length && !mechanicalFallback) || anchor.content !== renderMemoryWithFallback(memory.slots, mechanicalFallback)) return;
  if (!anchor.boundary) return;
  const index = active.findIndex(entry => entry.entryId === anchor.boundary!.entryId);
  if (index < 0) return;
  const boundary = convertToLlm(anchor.boundary.messages as never);
  const key = messageKeys();
  if (!boundary.length || !sameMessage(boundary, active[index]!.messages, key) ||
      active.filter(entry => sameMessage(boundary, entry.messages, key)).length !== 1) return;
  const prefix = active.slice(0, index + 1).flatMap(entry => entry.messages);
  if (hasPendingTools(prefix, prefix.length)) return;
  return prefix.length;
}
export function isNuncCarrier(message: object): boolean {
  return carriers.has(message);
}
/** Process-local provenance only. Cloned/serialized views need an explicit bound snapshot. */
export function carrierIndexIn(messages: readonly object[]): number | undefined {
  const hits = messages.flatMap((message, index) => carriers.has(message) ? [index] : []);
  return hits.length === 1 ? hits[0] : undefined;
}
function applyToolBoundary(pending: Map<string, string>, message: LayoutMessage): void {
  if (message.role === "assistant" && Array.isArray(message.content)) {
    for (const block of message.content) {
      if (record(block) && block.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string") pending.set(block.id, block.name);
    }
  } else if (message.role === "toolResult" && message.toolCallId && pending.get(message.toolCallId) === message.toolName) {
    pending.delete(message.toolCallId);
  }
}
function hasPendingTools(messages: readonly LayoutMessage[], end: number): boolean {
  const pending = new Map<string, string>();
  for (let i = 0; i < end; i++) applyToolBoundary(pending, messages[i]!);
  return pending.size > 0;
}
function legalTail(messages: readonly LayoutMessage[]): number {
  let last = 0;
  const pending = new Map<string, string>();
  for (let i = 0; i < messages.length; i++) {
    applyToolBoundary(pending, messages[i]!);
    if (pending.size === 0 && messages[i]!.role !== "toolResult") last = i + 1;
  }
  return last;
}
function snapshot(value: unknown): unknown {
  try { return JSON.parse(JSON.stringify(value)); } catch { return undefined; }
}
type MessageKey = (value: unknown) => string | undefined;
/** Request-local keys preserve JSON snapshot equality, including unordered object
 * fields. Never retain this cache across calls: another hook can mutate an object.
 */
function messageKeys(): MessageKey {
  const cache = new WeakMap<object, string | undefined>();
  return value => {
    const object = typeof value === "object" && value !== null ? value : undefined;
    if (object && cache.has(object)) return cache.get(object);
    const normalized = snapshot(value);
    const key = normalized === undefined ? undefined : canonical(normalized);
    if (object) cache.set(object, key);
    return key;
  };
}
function sameMessage(left: unknown, right: unknown, key: MessageKey): boolean {
  const a = key(left), b = key(right);
  return a !== undefined && b !== undefined && a === b;
}
function sourceUnits(entries: readonly SessionEntry[]) {
  const units: { entryId: string; messages: ReturnType<typeof sessionEntryToContextMessages>; outputUsageUnavailable: boolean }[] = [];
  const edits = new Map(entries.flatMap(entry => entry.type === "context_edit" ? [[entry.targetId, entry] as const] : []));
  for (const entry of entries) {
    if (entry.type === "compaction") continue;
    const raw = effectiveEntryMessages(entry, edits.get(entry.id));
    if (!raw.length || !convertToLlm(raw).length) continue;
    units.push({ entryId: entry.id, messages: raw, outputUsageUnavailable: edits.has(entry.id) });
  }
  return units;
}
function matchesAt(hook: readonly LayoutMessage[], start: number, unit: readonly object[], key: MessageKey): boolean {
  return unit.every((message, offset) => sameMessage(hook[start + offset], message, key));
}
type SourceUnit = { entryId: string; messages: readonly object[] };
/** A whole native unit must have a unique correspondence in both views.
 * Unmapped/transformed or repeated units never establish source provenance.
 */
function mappedBoundaries(hook: readonly LayoutMessage[], units: readonly SourceUnit[], key: MessageKey): { unit: SourceUnit; end: number }[] {
  const unitKeys = units.map(unit => key(unit.messages));
  const counts = new Map<string, number>();
  for (const value of unitKeys) if (value !== undefined) counts.set(value, (counts.get(value) ?? 0) + 1);
  const positions = new Map<string, number[]>();
  for (const [index, message] of hook.entries()) {
    const value = key(message);
    if (value === undefined) continue;
    const starts = positions.get(value);
    if (starts) starts.push(index); else positions.set(value, [index]);
  }
  return units.flatMap((unit, index) => {
    const value = unitKeys[index];
    if (value === undefined || counts.get(value) !== 1 || !unit.messages.length) return [];
    const first = key(unit.messages[0]);
    if (first === undefined) return [];
    let end: number | undefined;
    for (const start of positions.get(first) ?? []) {
      if (start + unit.messages.length > hook.length || !matchesAt(hook, start, unit.messages, key)) continue;
      if (end !== undefined) return []; // A second exact occurrence is ambiguous.
      end = start + unit.messages.length;
    }
    return end === undefined ? [] : [{ unit, end }];
  });
}
function reusableIndex(messages: readonly LayoutMessage[], anchor: MemoryAnchor, mapped: ReturnType<typeof mappedBoundaries>, key: MessageKey): number | undefined {
  const boundary = anchor.boundary;
  if (!boundary) return;
  const found = mapped.find(item => item.unit.entryId === boundary.entryId && sameMessage(item.unit.messages, boundary.messages, key));
  if (!found) return;
  const index = found.end;
  if (!hasPendingTools(messages, index)) return index;
}

export function withEffectiveMemory<T extends LayoutMessage>(messages: readonly T[], memory: Memory, session?: MemorySession): T[] {
  const stripped: T[] = [];
  for (const message of messages) {
    if (message.role === "assistant" && message.stopReason && ["error", "aborted"].includes(message.stopReason)) continue;
    if (message.role === "compactionSummary") continue;
    if (message.role === "custom" && message.customType === "nunc.memory") continue;
    if (carriers.has(message)) continue;
    stripped.push(message);
  }
  const content = renderMemoryWithFallback(memory.slots, session?.mechanicalFallback);
  const key = messageKeys();
  const units = session?.entries ? sourceUnits(session.entries) : [];
  const owner = session?.sessionManager ?? standalone;
  const decisions = new Map((session?.enabled === false ? [] : session?.decisions ?? []).map(d => [refKey(d), d]));
  // Deproject only the exact, unchanged objects produced by this session, never
  // a foreign hook's identical-looking output. Still require a full native unit.
  const originals = stripped.map(message => {
    const owned = ownedReplacements.get(message);
    return owned && owned.manager === owner && owned.sessionId === session?.sessionId && key(message) === owned.replacementKey
      ? owned.original as T : message;
  });
  const patched = [...stripped];
  const mappedById = new Map(mappedBoundaries(originals, units, key).map(item => [item.unit.entryId, item]));
  const calls = [...decisions.values()].some(d => d.action === "deduplicate")
    ? resultCalls(units.map(unit => ({ ...unit, messages: convertToLlm(unit.messages) }))) : undefined;
  const effectiveUnits = units.map(unit => {
    const found = mappedById.get(unit.entryId);
    if (!found) return unit;
    const start = found.end - unit.messages.length;
    return { entryId: unit.entryId, messages: unit.messages.map((message, messageIndex) => {
      const decision = decisions.get(refKey({ entryId: unit.entryId, messageIndex }));
      if (originals[start + messageIndex] !== stripped[start + messageIndex]) patched[start + messageIndex] = originals[start + messageIndex]!;
      if (!decision || unit.outputUsageUnavailable || matchingToolText(message, decision) === undefined ||
          decision.sourceRefs?.some(ref => !mappedById.get(ref.entryId)?.unit.messages[ref.messageIndex]) ||
          decision.action === "deduplicate" && (!calls || !validDedup(decision, calls, mappedById))) return message;
      const replaced = { ...structuredClone(message), content: [{ type: "text" as const, text: decision.text }] };
      ownedReplacements.set(replaced, { manager: owner, sessionId: session!.sessionId, original: structuredClone(message), replacementKey: key(replaced)! });
      patched[start + messageIndex] = replaced as unknown as T;
      return replaced;
    }) };
  });
  if (memory.slots.length === 0 && !session?.mechanicalFallback) {
    if (session) clearMemoryAnchors(session.sessionId, owner);
    return patched;
  }
  const existing = session ? lookupAnchor(session.sessionId, owner) : undefined;
  const mapped = mappedBoundaries(patched, effectiveUnits, key);
  const reuse = existing?.content === content ? reusableIndex(patched, existing, mapped, key) : undefined;
  const index = reuse ?? legalTail(patched);
  const carrier = {
    role: "user",
    content: [{ type: "text", text: content }],
    timestamp: 0,
  } as unknown as T;
  carriers.add(carrier);
  if (session) {
    // Bind only an actual source endpoint. An unmapped/transformed/extension
    // tail has no reusable source provenance; preserve it and rebuild next time.
    const prior = mapped.filter(item => item.end <= index).sort((a, b) => a.end - b.end);
    const last = prior.find(item => item.end === index);
    let bucket = anchors.get(session.sessionId);
    if (!bucket) anchors.set(session.sessionId, bucket = new Map());
    bucket.set(owner, {
      content, prefixLength: index,
      prefixEntryIds: prior.map(item => item.unit.entryId),
      ...(last ? { boundary: { entryId: last.unit.entryId, messages: last.unit.messages.map(snapshot) } } : {}),
    });
  }
  return [...patched.slice(0, index), carrier, ...patched.slice(index)];
}

/** Usage before a checkpoint or an active-source edit described a retired prefix. */
export function eligibleUsageEntryIds(entries: readonly SessionEntry[], active: readonly ActiveEntry[]): string[] {
  const activeIds = new Set(active.map(entry => entry.entryId));
  const latest = entries.find(entry => entry.type === "compaction");
  const afterCheckpoint = entriesAfterLatestCheckpoint(entries, latest?.id);
  // buildContextEntries keeps source records for K and for omitted entries.
  // Both can have contributed to a measurement before a subsequent edit.
  const windowIds = new Set(entries.map(entry => entry.id));
  let startIndex = 0;
  for (const [index, entry] of afterCheckpoint.entries()) {
    if (isManualMemoryEntry(entry) || entry.type === "context_edit" && windowIds.has(entry.targetId)) startIndex = index + 1;
  }
  return afterCheckpoint.slice(startIndex).filter(entry => activeIds.has(entry.id)).map(entry => entry.id);
}

/** Visible real history may overlap earlier checkpoints. Summary normalization
 * belongs to context/source projection, never to an artificially advanced cut.
 */
export function eligibleStarts(branch: readonly SessionEntry[], active: readonly ActiveEntry[], latestId?: string): string[] {
  const index = latestId === undefined ? -1 : branch.findIndex(e => e.id === latestId);
  if (latestId !== undefined && index < 0) throw new EngineError("INPUT", "Latest snapshot is outside the current branch");
  const visible = new Set(active.map(e => e.entryId));
  return branch.filter(e => visible.has(e.id)).map(e => e.id);
}

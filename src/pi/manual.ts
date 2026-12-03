import { isDeepStrictEqual } from "node:util";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { MechanicalFallbackInfo, Memory, Slot, SlotProvenance, ToolResultCleanupResult, ToolResultDecision, ToolResultRef } from "../engine/index.js";
import { decideToolResultCleanup, hardMemoryLimit, memoryTarget, memoryTokens } from "../engine/index.js";
import { keys, record, requireThat } from "../engine/validation.js";
import { applyMemoryEdits } from "../engine/memory.js";
import { readConfig, type NuncConfig } from "./config.js";
import { MANUAL_MEMORY_TYPE, bindProjectedMemoryOwner, deriveSlotProvenance, effectiveActive, memoryRevision, project, revisionApplies, sealDecisions, setCleanupUnconfirmed } from "./projection.js";

export type ManualSaveCode = "invalid" | "conflict" | "occupied" | "overbudget" | "unknown-budget" | "unconfirmed" | "cancelled";

export interface MemoryBudgetView {
  tokens: number;
  limit: number | null;
  /** Manual growth limit is min(target, explicit hard cap); maintenance may exceed target. */
  target?: number | null;
  hardLimit?: number | null;
  unknown: boolean;
  overLimit: boolean;
}
export interface MemoryView {
  mechanicalFallback?: MechanicalFallbackInfo;
  slotProvenance?: Record<string, SlotProvenance>;
  cleanup?: { enabled: boolean; saved: number; applied: number; unavailable: string[] };
  revision: string;
  memory: Memory;
  status: { occupied: boolean; unconfirmed: boolean };
  budget: MemoryBudgetView;
  contextLayout: { slotCount: number; activeEntries: number; latestCompactionId?: string };
}
export type ManualSaveResult =
  | { ok: true; revision: string; memory: Memory }
  | { ok: false; code: ManualSaveCode; message: string; view: MemoryView };

export interface MemoryPatchParams {
  expectedRevision: string;
  add?: Array<{ key: string; text: string }>;
  update?: Array<{ id: string; text: string }>;
  remove?: string[];
  toolResultEdits?: unknown;
  /** Candidates advertised by the UI extraction; omitted for direct memory patches. */
  semanticCandidateScope?: ToolResultRef[];
  /** UI failure path: save legal M without unconfirmed cleanup. */
  suppressCleanup?: boolean;
}

export type MemoryPatchResult =
  | { ok: true; revision: string; added: Record<string, string>; budget: { usedTokens: number; limitTokens: number | null }; memory: Memory; cleanup?: ToolResultCleanupResult; slotProvenance?: Record<string, SlotProvenance> }
  | { ok: false; code: ManualSaveCode; message: string; view: MemoryView };

export interface MemorySurface {
  read(ctx: ExtensionContext, projected?: ReturnType<typeof project>): MemoryView;
  replace(ctx: ExtensionContext, revision: string, slotId: string, text: string): ManualSaveResult;
  delete(ctx: ExtensionContext, revision: string, slotId: string): ManualSaveResult;
  patch(ctx: ExtensionContext, params: MemoryPatchParams, signal?: AbortSignal): MemoryPatchResult;
}
export interface MemoryFreeze extends MemorySurface {
  beginFreeze(attemptId: string, reason?: string): boolean;
  endFreeze(attemptId: string): boolean;
  noteForeignFailure(reason?: string): boolean;
}

export function createMemorySurface(options: {
  pi: ExtensionAPI;
  config?: (ctx: ExtensionContext) => NuncConfig;
  cleanup?: (ctx: ExtensionContext, memory: Memory, active: ReturnType<typeof project>["active"], saved: ToolResultDecision[]) => { enabled: boolean; scope: ToolResultRef[] };
  beforePatch?: (ctx: ExtensionContext) => void;
  freezeAlive?: (ctx: ExtensionContext, attemptId: string) => boolean;
  onCommitted: () => void;
}): MemoryFreeze {
  let frozenBy: string | undefined;
  const rejected = new Map<string, number>();
  const viewOf = (ctx: ExtensionContext, snapshot?: ReturnType<typeof project>): MemoryView => {
    const manager = ctx.sessionManager;
    const unconfirmed = sessionUnconfirmed(manager);
    const entries = manager.buildContextEntries();
    const projected = snapshot ?? project(entries);
    if (snapshot) bindProjectedMemoryOwner(snapshot.active, manager);
    const leaf = manager.getLeafId();
    let provenance: Record<string, SlotProvenance> | undefined;
    const budget = measureBudget(ctx, options, projected.memory.slots);
    const enabled = options.cleanup?.(ctx, projected.memory, projected.active, projected.cleanup).enabled ?? false;
    return {
      cleanup: { enabled, saved: projected.savedCleanupCount, applied: enabled ? projected.cleanup.length : 0, unavailable: projected.unavailable },
      revision: memoryRevision(ctx.sessionManager.getSessionId(), ctx.sessionManager.getLeafId(), entries),
      memory: projected.memory,
      ...(projected.mechanicalFallback ? { mechanicalFallback: projected.mechanicalFallback } : {}),
      get slotProvenance() {
        return provenance ??= deriveSlotProvenance(leaf ? manager.getBranch(leaf) : [], projected.active, projected.memory);
      },
      status: { occupied: frozenBy !== undefined && (options.freezeAlive?.(ctx, frozenBy) ?? true), unconfirmed },
      budget,
      contextLayout: {
        slotCount: projected.memory.slots.length,
        activeEntries: projected.active.length,
        ...(projected.latestId ? { latestCompactionId: projected.latestId } : {}),
      },
    };
  };
  const surface: MemoryFreeze = {
    beginFreeze(attemptId, reason = "manual") {
      if (frozenBy !== undefined) {
        rejected.set(reason, (rejected.get(reason) ?? 0) + 1);
        return false;
      }
      frozenBy = attemptId;
      return true;
    },
    endFreeze(attemptId) {
      if (frozenBy !== attemptId) return false;
      frozenBy = undefined;
      return true;
    },
    noteForeignFailure(reason = "manual") {
      const count = rejected.get(reason) ?? 0;
      if (count <= 1) rejected.delete(reason); else rejected.set(reason, count - 1);
      return count > 0;
    },
    read: viewOf,
    patch(ctx, params, signal) {
      if (!signal?.aborted) options.beforePatch?.(ctx);
      const current = viewOf(ctx);
      if (signal?.aborted) return fail("cancelled", "Memory patch cancelled before commit", current);
      if (current.status.unconfirmed) return fail("unconfirmed", UNCONFIRMED_MESSAGE, current);
      if (current.status.occupied) return fail("occupied", "Maintenance has not finished native commit; draft was not saved", current);
      if (!record(params) || !keys(params, ["expectedRevision", "add", "update", "remove", "toolResultEdits", "semanticCandidateScope", "suppressCleanup"])) {
        return fail("invalid", "Invalid patch parameters: unexpected field", current);
      }
      if (typeof params.expectedRevision !== "string") {
        return fail("invalid", "Expected expectedRevision string in patch parameters", current);
      }
      if (!revisionApplies(params.expectedRevision, ctx.sessionManager.getSessionId(), ctx.sessionManager.getLeafId(), ctx.sessionManager.buildContextEntries(), ctx.sessionManager.getBranch())) {
        return fail("conflict", "Session path or memory revision changed; re-read before saving", current);
      }
      let edit: ReturnType<typeof applyMemoryEdits>;
      try {
        edit = applyMemoryEdits(current.memory, {
          ...(params.add !== undefined ? { add: params.add } : {}),
          ...(params.update !== undefined ? { update: params.update } : {}),
          ...(params.remove !== undefined ? { remove: params.remove } : {}),
        });
      } catch (error) {
        return fail("invalid", error instanceof Error ? error.message : "Invalid memory candidate", current);
      }
      const { memory: nextMemory, keyToSlotMap } = edit;
      const addedMap = Object.fromEntries((params.add ?? []).map(({ key }) => [key, keyToSlotMap.get(key)!]));

      // Measure budget
      const budget = measureBudget(ctx, options, nextMemory.slots);
      const grew = budget.tokens > current.budget.tokens;
      if (grew && budget.unknown) {
        return fail("unknown-budget", "Memory budget cannot be computed; growing edit was not saved", current);
      }
      if (grew && budget.limit !== null && budget.tokens > budget.limit) {
        return fail("overbudget", `Growing edit estimate ${budget.tokens} exceeds M budget ${budget.limit}. Use update/remove to consolidate or remove old process records with no continuing use; preserve necessary state and normal word spaces, never strip spaces to fit.`, current);
      }

      const before = project(ctx.sessionManager.buildContextEntries());
      const opportunity = options.cleanup?.(ctx, before.memory, before.active, before.cleanup) ?? { enabled: false, scope: [] };

      // No-op check
      if (isDeepStrictEqual(nextMemory, current.memory)) {
        return {
          ok: true,
          revision: current.revision,
          memory: current.memory,
          ...(params.toolResultEdits !== undefined && params.suppressCleanup !== true ? { cleanup: decideToolResultCleanup({
            active: [], retainedEntries: [], initialMemory: current.memory, finalMemory: current.memory,
            semanticEdits: params.toolResultEdits, disabled: !opportunity.enabled,
          }) } : {}),
          ...(current.slotProvenance ? { slotProvenance: current.slotProvenance } : {}),
          added: addedMap,
          budget: { usedTokens: current.budget.tokens, limitTokens: current.budget.limit },
        };
      }

      // Cancellation check before commit
      if (signal?.aborted) return fail("cancelled", "Memory patch cancelled before commit", current);

      const active = effectiveActive(before, true);
      const cleanup = params.suppressCleanup !== true ? decideToolResultCleanup({
        active, retainedEntries: active,
        candidateScope: opportunity.scope, initialMemory: current.memory, finalMemory: nextMemory,
        keyToSlotMap,
        retainedKeys: new Set([...nextMemory.slots.map(s => s.id), ...keyToSlotMap.keys()]),
        semanticEdits: params.toolResultEdits,
        semanticCandidateScope: params.semanticCandidateScope,
        priorCleanup: before.cleanup,
        disabled: !opportunity.enabled,
      }) : { applied: [], skipped: [] };
      const nextDecisions = [...before.cleanup, ...cleanup.applied];
      const data = { nunc: nextMemory, toolResultCleanup: sealDecisions(before.active, nextDecisions) };
      const manager = ctx.sessionManager;
      const preLeafId = manager.getLeafId();
      try {
        options.pi.appendEntry(MANUAL_MEMORY_TYPE, data);
      } catch (error) {
        const dirty = markUnconfirmed(manager, preLeafId);
        let recovery = current;
        try { recovery = viewOf(ctx); } catch { /* Preserve the write outcome. */ }
        return fail("unconfirmed", `Save failed: ${error instanceof Error ? error.message : "native append failed"}.${dirty ? ` ${UNCONFIRMED_MESSAGE}` : ""}`, recovery);
      }

      const leaf = manager.getLeafId();
      // Native append is synchronous. The committed manual head and leaf are
      // both the newly allocated entry, even if an observation fails.
      const [sessionId, checkpoint] = current.revision.split("\n");
      const result: MemoryPatchResult = { ok: true, revision: `${sessionId}\n${checkpoint}\n${leaf ?? ""}\n${leaf ?? ""}`,
        memory: nextMemory, added: addedMap, budget: { usedTokens: budget.tokens, limitTokens: budget.limit }, cleanup };
      try {
        const saved = viewOf(ctx);
        if (saved.slotProvenance) result.slotProvenance = saved.slotProvenance;
      } catch { /* Reporting cannot change the native settlement. */ }
      try { options.onCommitted(); } catch { /* Observers cannot undo a committed save. */ }
      return result;
    },
    replace(ctx, revision, slotId, text) {
      const res = surface.patch(ctx, { expectedRevision: revision, update: [{ id: slotId, text }] });
      if (res.ok) return { ok: true, revision: res.revision, memory: res.memory };
      return res;
    },
    delete(ctx, revision, slotId) {
      const res = surface.patch(ctx, { expectedRevision: revision, remove: [slotId] });
      if (res.ok) return { ok: true, revision: res.revision, memory: res.memory };
      return res;
    },
  };
  let owner: SessionHandle | undefined;
  options.pi.on("session_start", (_event, ctx) => { owner = ctx.sessionManager; });
  const unbind = options.pi.events.on("nunc:memory-bind", reply => {
    if (typeof reply === "function") {
      try { (reply as MemoryBindingReply)(surface, owner); } catch { /* Consumer only. */ }
    }
  });
  options.pi.on("session_shutdown", () => { owner = undefined; unbind(); });
  return surface;
}

type MemoryBindingReply = (surface: MemorySurface, owner?: SessionHandle) => void;
export function memorySurface(pi: { events: { emit: (channel: string, data: unknown) => void } }, manager?: SessionHandle): MemorySurface | undefined {
  const matches: MemorySurface[] = [];
  const reply: MemoryBindingReply = (surface, owner) => {
    if (!manager || owner === manager) matches.push(surface);
  };
  pi.events.emit("nunc:memory-bind", reply);
  return matches.length === 1 ? matches[0] : undefined;
}

type FailResult = { ok: false; code: ManualSaveCode; message: string; view: MemoryView };
function fail(code: ManualSaveCode, message: string, view: MemoryView): FailResult {
  return { ok: false, code, message, view };
}

const UNCONFIRMED_MESSAGE = "Resource /reload does not reread the session file; resume or switchSession this file before writing";
const UNCONFIRMED = Symbol.for("nunc.memory.unconfirmed");
function unconfirmedMarks(): WeakMap<object, string> {
  const g = globalThis as typeof globalThis & { [UNCONFIRMED]?: WeakMap<object, string> };
  return g[UNCONFIRMED] ??= new WeakMap();
}
type SessionHandle = ExtensionContext["sessionManager"];
/** Call only after the corresponding native write fails. Pi 1.7 rolls back the leaf. */
export function markUnconfirmed(manager: SessionHandle, preLeafId: string | null): boolean {
  const leaf = manager.getLeafId();
  if (!leaf || leaf === preLeafId) return false;
  unconfirmedMarks().set(manager, leaf);
  setCleanupUnconfirmed(manager.getEntry(leaf));
  return true;
}
export function sessionUnconfirmed(manager: SessionHandle): boolean {
  const marked = unconfirmedMarks().get(manager);
  if (!marked) return false;
  if (!manager.getEntry(marked)) {
    unconfirmedMarks().delete(manager);
    return false;
  }
  return true;
}

function measureBudget(ctx: ExtensionContext, options: Parameters<typeof createMemorySurface>[0], slots: Slot[]): MemoryBudgetView {
  const tokens = memoryTokens(slots);
  try {
    requireThat(ctx.model !== undefined, "CONFIG", "No model selected for memory budgeting");
    const config = options.config?.(ctx) ?? readConfig(options.pi.getFlag("nunc-config"), ctx.cwd).config;
    const target = memoryTarget(config), hardLimit = hardMemoryLimit(config);
    const limit = Math.min(target, hardLimit ?? Infinity);
    const used = memoryTokens(slots, config.budget?.imageTokens);
    return { tokens: used, limit, target, hardLimit, unknown: false, overLimit: used > limit };
  } catch {
    return { tokens, limit: null, unknown: true, overLimit: false };
  }
}

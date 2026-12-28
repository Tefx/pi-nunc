import { getCurrentSystemPrompt, getCurrentTools, normalizeContext, type Api, type Context, type Message, type Model, type ModelThinkingLevel } from "@earendil-works/pi-ai";
import { convertToLlm, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Accounting, ActiveEntry, CleanupUnavailable, EngineConfig, FixedContext, MaintenanceCandidate, MaintenanceResult, MechanicalFallbackInfo, Memory, Observations, PlanningEstimate, Slot, SlotProvenance, ToolResultCleanupResult } from "../engine/index.js";
import { evaluateTriggerHeadroom, extractionOutputPlan, hardMemoryLimit, hasNativeImage, isNarrowRunway, memoryTarget, imageTokenEstimate, inputLimit, isSystemMessage, mainAdmissionLimit, memoryPlan, memoryTokens, messageTokens, mainPlanningEstimate, messagePlanningEstimate, omitsSerializedOutputCap, textTokens, type TriggerHeadroom } from "../engine/accounting.js";
import { readSourceRecords } from "../engine/request.js";
import { engineErrorCode, record } from "../engine/validation.js";
import { renderMemoryWithFallback } from "../engine/memory.js";
import type { AdmissionLayoutEvent, AdmissionObservation, BindFirstMainInput } from "./admission.js";
import { parseModelSelector, type ExtractionSelection } from "./config.js";
import type { MemorySurface, MemoryView } from "./manual.js";
import type { PayloadObservation } from "./payload.js";
import { currentMemoryIndex, effectiveActive, isNuncCarrier, project } from "./projection.js";

// The owner-aware projection accepts the fifth argument. The older projection
// used for standalone builds ignores it and still computes the same index.
const locateMemory: (sessionId: string, memory: Memory, active: ActiveEntry[], fallback: MechanicalFallbackInfo | undefined, manager: ExtensionContext["sessionManager"]) => number | undefined = currentMemoryIndex;

export interface TokenCount { tokens: number | null; unknown: boolean }
export interface ContextBlock {
  type: "text" | "thinking" | "toolCall" | "image" | "unknown";
  tokens: number | null;
  unknown: boolean;
  preview: string;
  text?: string;
  thinking?: string;
  redacted?: boolean;
  toolCallId?: string;
  toolName?: string;
  arguments?: Record<string, unknown>;
  mimeType?: string;
}
export interface ContextMessage {
  /** Stable source coordinates; absent for unassociated request messages. */
  sourceId?: string;
  /** Retention proxy is separate from visible tokens and main admission. */
  planning?: PlanningEstimate;
  order: number;
  role: string;
  tokens: number | null;
  unknown: boolean;
  preview: string;
  blocks: ContextBlock[];
  toolCallId?: string;
  toolName?: string;
  isError?: boolean;
}
export interface ContextEntry {
  entryId: string;
  sourceRole: string;
  messages: ContextMessage[];
}
export interface ToolAssociation { toolCallId: string; toolName: string; callOrder: number; resultOrder: number }
export interface ToolDefinitionView {
  name: string;
  description: string;
  parameters: unknown;
  constrainedSampling?: unknown;
  tokens: number | null;
  unknown: boolean;
}
export interface ToolsLayer {
  count: number;
  names: string[];
  tokens: number | null;
  unknown: boolean;
  definitions: ToolDefinitionView[];
}
export interface ContextLayout {
  /** Available for projected current history; not an authoritative input count. */
  planning?: PlanningEstimate;
  system: { text: string; tokens: number };
  tools: ToolsLayer;
  memory?: { slots: Slot[]; tokens: number; slotsUnknown?: true; slotProvenance?: Record<string, SlotProvenance> };
  /** Raw system-message charge minus the effective prompt and active tool inventory. */
  systemToolDeltaTokens?: number;
  entries?: ContextEntry[];
  messages: ContextMessage[];
  messageCount: number;
  blockCount: number;
  packagingTokens: number;
  extraInputTokens: number;
  heuristic: TokenCount;
  associations: ToolAssociation[];
  /** Zero-based: current R projection insertion point, or last-main normalized transcript index. */
  memoryIndex?: number;
  unavailable?: true;
}
interface ExtractionBudgetView {
  extractionInputLimit: number | null;
  extractionOutputTokens: number | null;
  extractionOutputCapTokens: number | null;
  extractionOutputCapKnown: boolean;
  extractionOutputDesiredTokens?: number;
  extractionOutputAuto?: boolean;
}
interface ExtractionContext {
  extractionModel?: ModelIdentity;
  extractionSource?: ExtractionSelection["source"];
  extractionSelector?: string;
  configuredExtractionModel?: string;
  extractionThinking?: ModelThinkingLevel;
  configuredExtractionThinking?: string;
  extractionThinkingInherited?: boolean;
  extractionError?: string;
}
export type ExtractionContextSelection = ExtractionSelection | {
  extractionError: string;
  source?: ExtractionSelection["source"];
  selector?: string;
  configuredModel?: string;
  configuredThinking?: string;
};
type ModelIdentity = { id: string; provider: string; api: string };

type TriggerBudgetDeficit = Pick<TriggerHeadroom, "effectiveTrigger" | "normalExtractionAtTrigger" | "extractionInputLimit" | "suggestedReserveTokens">;

export interface ContextBudget extends ExtractionBudgetView {
  /** Overhead-only comparison at Role B's floor, not evidence of sufficient capacity. */
  staticTriggerBudgetDeficit?: TriggerBudgetDeficit;
  modelWindow: number | null;
  triggerTokens: number | null;
  effectiveTrigger?: number;
  mainBeforeTokens?: number;
  plannedInputLimit: number | null;
  mainAdmissionLimit: number | null;
  /** Advisory maintenance target, not the save limit. */
  memoryLimit: number | null;
  memoryHardLimit?: number | null;
  memoryTarget?: number | null;
  memoryReserveTokens?: number | null;
  memoryOccupied: number | null;
  memoryUnknown: boolean;
  outputReserveTokens: number | null;
  outputCapTokens: number | null;
  outputCapKnown: boolean;
  safetyTokens: number | null;
}
export interface CurrentContext extends ExtractionContext {
  mechanicalFallback?: MechanicalFallbackInfo;
  scope: "current";
  sessionId: string;
  leafId: string | null;
  sessionFile?: string;
  model: ModelIdentity | null;
  revision: string;
  occupied: boolean;
  unconfirmed: boolean;
  cleanup?: { enabled: boolean; saved: number; applied: number; unavailable: string[] };
  contextLayout: { slotCount: number; activeEntries: number; latestCompactionId?: string };
  layout: ContextLayout;
  budget: ContextBudget;
}
export interface LastMainPayload extends PayloadObservation {
  chargedGrowthTokens?: number;
  unallocatedOverheadTokens?: number;
}
export interface LastMainContext {
  scope: "last-main";
  observedAt: number;
  sessionId: string;
  leafId: string | null;
  model: { id: string; provider: string; api: string };
  outcome: "delegate" | "reject";
  streamFailure?: "error";
  code?: string;
  estimator?: AdmissionObservation["estimator"];
  estimateReason?: AdmissionObservation["estimateReason"];
  anchorTrailingMessages?: number;
  inputTokens?: number;
  inputLimit?: number;
  inputLimitEnforced?: boolean;
  plannedInputLimit?: number;
  inputExceededPlan?: boolean;
  outputTokens?: number;
  outputReserveTokens?: number;
  outputCapTokens?: number | null;
  initialMetadataTokens?: number;
  receiptBreakdown?: AdmissionObservation["receiptBreakdown"];
  layout: ContextLayout;
  payload?: LastMainPayload;
}
export interface LastMaintenanceContext extends ExtractionContext {
  compactionEntryId?: string;
  modelWindow?: number;
  /** Best-effort main estimate when extraction could not be planned. */
  mainPlan?: Pick<Accounting, "mainBeforeTokens" | "mainInputLimit" | "effectiveTrigger">;
  extractionBudget?: ExtractionBudgetView;
  fallback?: MechanicalFallbackInfo;
  target?: MaintenanceResult["observations"]["target"];
  retention?: Observations["retention"];
  scope: "last-maintenance";
  observedAt: number;
  sessionId: string;
  leafId: string | null;
  model: { id: string; provider: string; api: string };
  reason?: string;
  stopReason?: string | null;
  engine?: "ok" | "fail" | "cancel" | "not run";
  native: "pending" | "saved" | "failed" | "none";
  invalidated?: true;
  before: {
    memory: Memory;
    slotProvenance?: Record<string, SlotProvenance>;
    entries: ContextEntry[];
    messages: ContextMessage[];
    associations?: ToolAssociation[];
    system: { text: string; tokens: number };
    tools: ToolsLayer;
  };
  cut?: { firstKeptEntryId: string | null; retiredEntryIds: string[]; keptEntryIds: string[] };
  candidate?: { memory: Memory; firstKeptEntryId: string | null; cleanup?: MaintenanceCleanup };
  after?: { memory: Memory; keptEntryIds: string[] };
  accounting?: Accounting;
  /** Null for eligible checkpoints without a usable first-request completion. */
  firstMainInput?: FirstMainInput | null;
  code?: string;
  message?: string;
}
export interface ContextView {
  current: CurrentContext;
  lastMain?: LastMainContext;
  lastMaintenance?: LastMaintenanceContext;
}
interface MaintenanceCleanup { persisted: number; applied: number; unavailable: CleanupUnavailable[] }
export interface MaintenanceStart {
  ctx: ExtensionContext; model?: Model<Api> | undefined; fixed: FixedContext; memory: Memory; active: ActiveEntry[];
  reason: string; config?: EngineConfig; slotProvenance?: Record<string, SlotProvenance>;
  /** Frozen selection for this attempt, not the current settings. */
  extraction?: ExtractionContextSelection;
  target?: Observations["target"];
  retention?: Observations["retention"];
  /** Before asynchronous preparation when supplied by the lifecycle owner. */
  entry?: Pick<CurrentContext, "sessionId" | "leafId">;
}
export interface ContextHealth {
  routeFault?: string;
  headroomAdvisory?: TriggerBudgetDeficit & { source: "static" | "measured"; summary: string };
  runwayAdvisory?: { effectiveTrigger: number; growthTokens: number; summary: string } &
    ({ mainAfterTokens: number } | { reportedInputTokens: number });
  capacityAdvisory: boolean;
  activeWarningSummary?: string;
  episodeKeys: { routeFault?: string; headroom?: string; runway?: string };
}

export type ContextHealthMemory = Pick<MemoryView, "budget" | "contextLayout">;

export interface ContextSurface {
  read(ctx: ExtensionContext, memory?: MemoryView): ContextView;
  /** Without a current memory projection, report only route and static capacity evidence. */
  readHealth?(ctx: ExtensionContext, memory?: ContextHealthMemory): ContextHealth;
}
export interface ContextObserver extends ContextSurface {
  readHealth(ctx: ExtensionContext, memory?: ContextHealthMemory): ContextHealth;
  observeAdmission(event: AdmissionLayoutEvent): void;
  beginMaintenance(input: MaintenanceStart): void;
  noteEngine(result: MaintenanceResult): void;
  noteFallback(fallback: MechanicalFallbackInfo, candidate: MaintenanceCandidate): void;
  noteNative(status: "saved" | "failed"): BindFirstMainInput | undefined;
  noteInvalidated(error?: unknown): void;
  resetPath(): void;
}

const PREVIEW = 80;
export function createContextSurface(options: {
  pi: ExtensionAPI;
  memory: MemorySurface;
  fixed: (ctx: ExtensionContext) => FixedContext;
  /** Session planning config. Keep obtainable when extraction selection fails. */
  config: (ctx: ExtensionContext, model: Model<Api>) => EngineConfig;
  /** Inspect the live selection without retaining or mutating its model. */
  extraction?: (ctx: ExtensionContext) => ExtractionContextSelection;
  /** When settings are shared, resolve both sides from one live read. */
  planning?: (ctx: ExtensionContext) => { config?: EngineConfig; extraction: ExtractionContextSelection };
  onFirstMainInput?: (ctx: ExtensionContext) => void;
}): ContextObserver {
  const { extraction: resolveExtraction, planning } = options;
  const state: {
    lastMain?: LastMainContext;
    lastMaintenance?: LastMaintenanceContext;
    lastCommittedMaintenance?: CommittedMaintenance;
  } = {};
  let pending: { manager: ExtensionContext["sessionManager"]; keys: ReadinessBindings } | undefined;
  let owner: ExtensionContext["sessionManager"] | undefined;
  let closed = false;
  const checkOwner = (ctx: ExtensionContext) => {
    if (owner && owner !== ctx.sessionManager) throw new Error("Context surface belongs to a different session");
  };
  const readPlanning = (ctx: ExtensionContext) => {
    if (planning) {
      const { config, extraction } = planning(ctx);
      return { config, extraction: describeExtraction(() => extraction) };
    }
    const config = ctx.model ? readConfig(options, ctx, ctx.model) : undefined;
    const extraction = resolveExtraction ? describeExtraction(() => resolveExtraction(ctx)) : describeDefaultExtraction(ctx, ctx.model, config);
    return { config, extraction };
  };
  const surface: ContextObserver = {
    read(ctx, snapshot) {
      checkOwner(ctx);
      const projected = project(ctx.sessionManager.buildContextEntries());
      const memory = snapshot ?? options.memory.read(ctx, projected);
      const fixed = options.fixed(ctx);
      const sessionId = ctx.sessionManager.getSessionId();
      const leafId = ctx.sessionManager.getLeafId();
      const file = ctx.sessionManager.getSessionFile();
      const sessionModel = ctx.model;
      const model = sessionModel ? identity(sessionModel) : null;
      const { config, extraction } = readPlanning(ctx);
      const imageTokens = config?.imageTokens;
      const extraInputTokens = config?.main.extraInputTokens ?? 0;
      let budget = unknownBudget(memory.budget.tokens, memory.budget.unknown);
      if (sessionModel) budget.modelWindow = sessionModel.contextWindow;
      if (sessionModel && config) {
        try {
          budget = measureMainBudget(sessionModel, config, fixed, budget, memory.memory.slots);
        } catch {
          budget.memoryUnknown = true;
        }
      } else if (sessionModel) budget.memoryUnknown = true;
      Object.assign(budget, extraction.budget);
      const deficit = staticTriggerDeficit(budget.effectiveTrigger, config, extraction);
      if (deficit) budget.staticTriggerBudgetDeficit = deficit;
      const active = effectiveActive(projected, memory.cleanup?.enabled ?? false);
      const memoryIndex = locateMemory(sessionId, memory.memory, active, projected.mechanicalFallback, ctx.sessionManager);
      const layout = layoutFromProjection(fixed, memory.memory, active, imageTokens, extraInputTokens, memoryIndex, ctx.model, memory.slotProvenance, projected.mechanicalFallback);
      if (layout.planning) budget.mainBeforeTokens = layout.planning.tokens;
      const current: CurrentContext = {
        ...extraction.context,
        scope: "current",
        ...(projected.mechanicalFallback ? { mechanicalFallback: projected.mechanicalFallback } : {}),
        sessionId,
        leafId,
        ...(file ? { sessionFile: file } : {}),
        model,
        revision: memory.revision,
        occupied: memory.status.occupied,
        unconfirmed: memory.status.unconfirmed,
        ...(memory.cleanup ? { cleanup: memory.cleanup } : {}),
        contextLayout: memory.contextLayout,
        layout,
        budget,
      };
      const { lastMaintenance, lastCommittedMaintenance: committed } = state;
      const firstMainInput = committed?.compactionEntryId === lastMaintenance?.compactionEntryId &&
        committed?.compactionEntryId === memory.contextLayout.latestCompactionId ? committed?.firstMainInput : undefined;
      return {
        current,
        ...(applicable(state.lastMain, ctx) ? { lastMain: structuredClone(state.lastMain) } : {}),
        ...(applicable(lastMaintenance, ctx) ? { lastMaintenance: structuredClone({ ...lastMaintenance,
          ...(firstMainInput === undefined ? {} : { firstMainInput }),
        }) } : {}),
      };
    },
    readHealth(ctx, memory) {
      checkOwner(ctx);
      const { config, extraction } = readPlanning(ctx);
      return contextHealth(ctx, memory, config, extraction, state.lastCommittedMaintenance);
    },
    observeAdmission(event) {
      try {
        if (event.observation.kind === "maintenance") {
          if (event.observation.outcome === "delegate" && applicable(state.lastMaintenance, event.ctx)) {
            captureSentCut(state.lastMaintenance, event.context);
          }
          return;
        }
        if (event.observation.kind !== "main") return;
        const observation = event.observation;
        // Legacy admission reports provider completion failures as rejects when
        // there is no payload observer. Those requests passed the Context gate.
        const streamFailure = !observation.payload && observation.inputTokens !== undefined && observation.code === "RESPONSE" ? "error" : undefined;
        const recorded: LastMainContext = {
          scope: "last-main",
          observedAt: Date.now(),
          sessionId: event.ctx.sessionManager.getSessionId(),
          leafId: event.ctx.sessionManager.getLeafId(),
          model: identity(event.model),
          outcome: streamFailure ? "delegate" : observation.outcome,
          ...(streamFailure ? { streamFailure } : {}),
          layout: unavailableLayout(),
          ...(observation.code ? { code: observation.code } : {}),
          ...(observation.estimator ? { estimator: observation.estimator } : {}),
          ...(observation.estimateReason ? { estimateReason: observation.estimateReason } : {}),
          ...(observation.anchorTrailingMessages === undefined ? {} : { anchorTrailingMessages: observation.anchorTrailingMessages }),
          ...(observation.inputTokens === undefined ? {} : { inputTokens: observation.inputTokens }),
          ...(observation.inputLimit === undefined ? {} : { inputLimit: observation.inputLimit }),
          ...(observation.inputLimitEnforced === undefined ? {} : { inputLimitEnforced: observation.inputLimitEnforced }),
          ...(observation.plannedInputLimit === undefined ? {} : { plannedInputLimit: observation.plannedInputLimit }),
          ...(observation.inputExceededPlan === undefined ? {} : { inputExceededPlan: observation.inputExceededPlan }),
          ...(observation.outputTokens === undefined ? {} : { outputTokens: observation.outputTokens }),
          ...(observation.outputReserveTokens === undefined ? {} : { outputReserveTokens: observation.outputReserveTokens }),
          ...(observation.outputCapTokens === undefined ? {} : { outputCapTokens: observation.outputCapTokens }),
          ...(observation.receiptBreakdown ? { receiptBreakdown: observation.receiptBreakdown } : {}),
          ...(event.initialMetadataTokens === undefined ? {} : { initialMetadataTokens: event.initialMetadataTokens }),
        };
        state.lastMain = recorded;
        try {
          const config = readConfig(options, event.ctx, event.model);
          recorded.layout = layoutFromContext(event, config?.imageTokens, config?.main.extraInputTokens ?? 0);
          const payload = payloadView(observation.payload, event.payloadGrowth);
          if (payload) recorded.payload = payload;
        } catch {
          recorded.layout = unavailableLayout();
        }
      } catch { /* Read-only; never change admission. */ }
    },
    beginMaintenance(input) {
      const { ctx, config, model, extraction: frozenSelection } = input;
      const extraction = frozenSelection ? describeExtraction(() => frozenSelection) : describeDefaultExtraction(ctx, model, config);
      state.lastMaintenance = maintenanceStart(input, frozenSelection ? extraction : {});
      pending = { manager: ctx.sessionManager, keys: readinessBindings(model, config, ctx.thinkingLevel, extraction) };
    },
    noteEngine(result) {
      const current = state.lastMaintenance;
      if (!current || current.native !== "pending") return;
      try {
        if (result.observations.retention !== undefined) current.retention = result.observations.retention;
        if (result.observations.accounting) current.accounting = structuredClone(result.observations.accounting);
        if (result.observations.target) current.target = structuredClone(result.observations.target);
        if (result.observations.stopReason !== undefined) current.stopReason = result.observations.stopReason;
        if (result.ok) {
          current.engine = "ok";
          if (!current.cut) {
            current.cut = {
              firstKeptEntryId: result.candidate.firstKeptEntryId,
              retiredEntryIds: [...result.candidate.retiredEntryIds],
              keptEntryIds: result.candidate.kept.map(entry => entry.entryId),
            };
          }
          current.candidate = candidateView(result.candidate);
        } else {
          current.engine = result.code === "CANCELLED" ? "cancel" : "fail";
          current.code = result.code;
          current.message = result.message;
        }
      } catch { /* Keep the freeze already recorded. */ }
    },
    noteFallback(fallback, candidate) {
      const current = state.lastMaintenance;
      if (!current || current.native !== "pending") return;
      current.fallback = structuredClone(fallback);
      current.candidate = candidateView(candidate);
      current.cut = { firstKeptEntryId: candidate.firstKeptEntryId, retiredEntryIds: [...candidate.retiredEntryIds],
        keptEntryIds: candidate.kept.map(e => e.entryId) };
    },
    noteNative(status) {
      const current = state.lastMaintenance;
      if (!current || current.native !== "pending") return;
      const attempt = pending;
      pending = undefined;
      current.native = status;
      if (status === "saved" && (current.engine === "ok" || current.fallback) && !current.invalidated && current.candidate && current.cut) {
        current.after = { memory: structuredClone(current.candidate.memory), keptEntryIds: [...current.cut.keptEntryIds] };
        if (attempt && current.engine === "ok" && !current.fallback && current.accounting && current.sessionId === attempt.manager.getSessionId()) {
          const checkpoint = confirmedCheckpoint(attempt.manager, current.leafId);
          if (checkpoint) {
            current.compactionEntryId = checkpoint;
            const rolling = current.target === undefined && current.retention !== "none";
            const committed: CommittedMaintenance = { sessionId: current.sessionId, compactionEntryId: checkpoint,
              keys: attempt.keys, accounting: current.accounting, target: current.target, retention: current.retention,
              ...(rolling ? { firstMainInput: null } : {}) };
            state.lastCommittedMaintenance = committed;
            if (rolling) return (ctx, model, config, path) => {
              const manager = ctx.sessionManager;
              if (state.lastCommittedMaintenance !== committed || attempt.manager !== manager ||
                  committed.sessionId !== manager.getSessionId() || path.id !== committed.compactionEntryId) return;
              const actual = readinessBindings(model, config, ctx.thinkingLevel, {});
              const selected = ctx.model?.api === "pi-virtual"
                ? readinessBindings(ctx.model, readPlanning(ctx).config, ctx.thinkingLevel, {}) : actual;
              if (selected.runway === undefined || selected.runway !== committed.keys.runway || actual.effectiveTrigger === undefined) return;
              const { effectiveTrigger } = actual;
              const route = identity(model);
              const leaf = manager.getLeafId();
              const file = manager.getSessionFile();
              const onCheckpointPath = (leafId: string | null) => {
                const branch = manager.getBranch();
                return branch.some(entry => entry.id === leafId) && branch.findLast(entry => entry.type === "compaction")?.id === committed.compactionEntryId;
              };
              if (!onCheckpointPath(path.leafId)) return;
              return inputTokens => {
                if (state.lastCommittedMaintenance !== committed || manager.getSessionId() !== committed.sessionId ||
                    manager.getSessionFile() !== file || !onCheckpointPath(leaf)) return;
                committed.firstMainInput = { model: route, inputTokens, effectiveTrigger };
                options.onFirstMainInput?.(ctx);
              };
            };
          }
        }
      }
    },
    noteInvalidated(error) {
      const current = state.lastMaintenance;
      if (!current || current.native !== "pending") return;
      if (current.engine === "ok") current.invalidated = true;
      else if (current.engine === undefined) current.engine = "not run";
      if (error !== undefined && current.code === undefined) {
        current.code = engineErrorCode(error) ?? "CONFIG";
        current.message = error instanceof Error ? error.message : String(error);
      }
    },
    resetPath() {
      delete state.lastMain;
      delete state.lastMaintenance;
      pending = undefined;
      // A reset of attempt diagnostics does not erase confirmed evidence.
      // Reads still require the exact active checkpoint and session.
    },
  };
  options.pi.on("session_start", (_event, ctx) => { if (!closed) owner = ctx.sessionManager; });
  const unbind = options.pi.events.on("nunc:context-bind", reply => {
    if (closed) return;
    if (typeof reply === "function") {
      try { (reply as ContextReply)(surface, options.pi.events, owner); } catch { /* Consumer only. */ }
    }
  });
  options.pi.on("session_shutdown", (_event, ctx) => {
    if (!closed && (!owner || owner === ctx.sessionManager)) {
      owner = undefined;
      delete state.lastCommittedMaintenance;
      closed = true;
      unbind();
    }
  });
  return surface;
}

type ContextReply = (surface: ContextSurface, bus?: object, owner?: ExtensionContext["sessionManager"]) => void;
export function contextSurface(pi: { events: { emit: (channel: string, data: unknown) => void } }, ctx?: ExtensionContext): ContextSurface | undefined {
  const replies = new Set<ContextSurface>();
  const exactBus = new Set<ContextSurface>();
  const reply: ContextReply = (surface, bus, owner) => {
    if (ctx && owner !== ctx.sessionManager) return;
    replies.add(surface);
    if (bus === pi.events) exactBus.add(surface);
  };
  pi.events.emit("nunc:context-bind", reply);
  // Pi gives each extension its own API wrapper over a shared underlying bus.
  // Prefer the exact wrapper when supplied; otherwise refuse ambiguous owners.
  const found = exactBus.size ? exactBus : replies;
  return found.size === 1 ? found.values().next().value : undefined;
}

function maintenanceStart(input: MaintenanceStart, execution: ExtractionDescription): LastMaintenanceContext {
  const { ctx, model, reason, fixed, memory, active, config, slotProvenance } = input;
  let mainPlan: LastMaintenanceContext["mainPlan"];
  if (execution.context?.extractionError !== undefined && model && config) {
    try {
      const limit = inputLimit(model, config.main);
      mainPlan = { mainInputLimit: limit, effectiveTrigger: Math.min(config.triggerTokens, limit),
        mainBeforeTokens: mainPlanningEstimate(fixed, memory.slots, active, model, config.imageTokens, config.main.extraInputTokens).tokens };
    } catch { /* The main plan can also be unavailable for independent reasons. */ }
  }
  let inspected: ReturnType<typeof inspectEntries> | undefined;
  // An unavailable inspection must not erase the attempt, or let its later
  // outcome update the previously observed checkpoint.
  try { inspected = inspectEntries(active, config?.imageTokens, model); } catch { /* Best effort. */ }
  return {
    scope: "last-maintenance", observedAt: Date.now(),
    ...(input.entry ?? { sessionId: ctx.sessionManager.getSessionId(), leafId: ctx.sessionManager.getLeafId() }),
    // Keep the report renderable for an attempt that failed without a model.
    model: model ? identity(model) : { id: "unknown", provider: "unknown", api: "unknown" }, reason, native: "pending",
    ...(model ? { modelWindow: model.contextWindow } : {}),
    ...(mainPlan ? { mainPlan } : {}),
    ...execution.context,
    ...(execution.budget ? { extractionBudget: execution.budget } : {}),
    ...(input.target ? { target: structuredClone(input.target) } : {}),
    ...(input.retention === undefined ? {} : { retention: input.retention }),
    before: {
      memory: structuredClone(memory),
      ...(slotProvenance ? { slotProvenance: structuredClone(slotProvenance) } : {}),
      ...(inspected ?? { entries: [], messages: [] }),
      system: { text: fixed.systemPrompt, tokens: textTokens(fixed.systemPrompt) },
      tools: toolLayer(fixed.tools, fixed.toolState === "partial"),
    },
  };
}

function candidateView(candidate: MaintenanceCandidate): NonNullable<LastMaintenanceContext["candidate"]> {
  const cleanup = candidate.toolResultCleanup;
  return { memory: structuredClone(candidate.memory), firstKeptEntryId: candidate.firstKeptEntryId,
    ...(cleanup ? { cleanup: cleanupCounts(cleanup) } : {}) };
}

function cleanupCounts(cleanup: ToolResultCleanupResult): MaintenanceCleanup {
  return { persisted: (cleanup.persisted ?? cleanup.applied).length, applied: cleanup.applied.length,
    unavailable: structuredClone(cleanup.unavailable ?? []) };
}

function identity(model: Model<Api>): ModelIdentity {
  return { id: model.id, provider: model.provider, api: model.api };
}

function applicable<T extends { sessionId: string; leafId: string | null }>(observation: T | undefined, ctx: ExtensionContext): observation is T {
  if (!observation || observation.sessionId !== ctx.sessionManager.getSessionId()) return false;
  if (observation.leafId === ctx.sessionManager.getLeafId()) return true;
  return Boolean(observation.leafId && ctx.sessionManager.getBranch().some(entry => entry.id === observation.leafId));
}

function readConfig(options: { config: (ctx: ExtensionContext, model: Model<Api>) => EngineConfig }, ctx: ExtensionContext, model: Model<Api>): EngineConfig | undefined {
  try { return options.config(ctx, model); } catch { return undefined; }
}

export function unknownBudget(occupied: number, unknown: boolean): ContextBudget {
  return {
    modelWindow: null, triggerTokens: null, plannedInputLimit: null, mainAdmissionLimit: null,
    extractionInputLimit: null,
    memoryLimit: null, memoryOccupied: occupied, memoryUnknown: unknown,
    outputReserveTokens: null, outputCapTokens: null, outputCapKnown: false,
    extractionOutputTokens: null, extractionOutputCapTokens: null, extractionOutputCapKnown: false, safetyTokens: null,
  };
}

function measureMainBudget(model: Model<Api>, config: EngineConfig, fixed: FixedContext, budget: ContextBudget, slots: Slot[]): ContextBudget {
  // memoryPlan requires an execution budget, even when only its main/M fields
  // are read. Use the main request budget so extraction cannot veto those fields.
  const plan = memoryPlan(fixed, model, config, slots, Infinity, {
    model, budget: { ...config.main, toolResults: "full", headTailChars: config.extraction.headTailChars },
  });
  return {
    ...budget,
    triggerTokens: config.triggerTokens,
    effectiveTrigger: plan.effectiveTrigger,
    plannedInputLimit: plan.mainInputLimit,
    mainAdmissionLimit: mainAdmissionLimit(model, config.main),
    memoryLimit: plan.memoryLimit,
    memoryHardLimit: hardMemoryLimit(config),
    memoryTarget: memoryTarget(config),
    memoryReserveTokens: plan.memoryReserveTokens,
    outputReserveTokens: config.main.nativeOutputReserve ?? config.main.outputTokens,
    outputCapKnown: config.extraction.outputUncapped === true || omitsSerializedOutputCap(model),
    safetyTokens: config.main.safetyTokens,
  };
}

interface ExtractionDescription {
  context?: ExtractionContext;
  budget?: ExtractionBudgetView;
  selection?: ExtractionSelection;
}

function describeDefaultExtraction(ctx: ExtensionContext, model: Model<Api> | undefined, config: EngineConfig | undefined): ExtractionDescription {
  return model && config ? describeExtraction(() => ({
    model, budget: config.extraction, thinking: ctx.thinkingLevel,
    source: "default", selector: undefined, configuredModel: undefined, configuredThinking: undefined, inherited: true,
  })) : {};
}

function describeExtraction(resolve: () => ExtractionContextSelection): ExtractionDescription {
  const context: ExtractionContext = {};
  try {
    const selected = resolve();
    if (selected.source !== undefined) context.extractionSource = selected.source;
    if (selected.selector !== undefined) context.extractionSelector = selected.selector;
    if (selected.configuredModel !== undefined) context.configuredExtractionModel = selected.configuredModel;
    if (selected.configuredThinking !== undefined) context.configuredExtractionThinking = selected.configuredThinking;
    if ("extractionError" in selected) return { context: { ...context, extractionError: selected.extractionError } };
    context.extractionModel = identity(selected.model);
    context.extractionThinkingInherited = selected.inherited;
    if (selected.thinking !== undefined) context.extractionThinking = selected.thinking;
    const output = extractionOutputPlan(selected.model, selected.budget);
    return { context, selection: selected, budget: {
      extractionInputLimit: inputLimit(selected.model, output.budget),
      extractionOutputTokens: output.floor,
      extractionOutputCapTokens: output.uncapped || output.automatic ? null : output.floor,
      extractionOutputCapKnown: !output.automatic,
      extractionOutputDesiredTokens: output.desired,
      extractionOutputAuto: output.automatic,
    } };
  } catch (error) {
    return { context: { ...context, extractionError: error instanceof Error ? error.message : String(error) } };
  }
}

interface ReadinessBindings {
  effectiveTrigger?: number;
  headroom?: string;
  runway?: string;
}

interface FirstMainInput { model: ModelIdentity; inputTokens: number; effectiveTrigger: number }

interface CommittedMaintenance {
  sessionId: string;
  compactionEntryId: string;
  keys: ReadinessBindings;
  accounting: Accounting;
  target: Observations["target"];
  retention: Observations["retention"];
  firstMainInput?: FirstMainInput | null;
}

function confirmedCheckpoint(manager: ExtensionContext["sessionManager"], preLeaf: string | null): string | undefined {
  // noteNative("saved") is called only after the host reconciles checkpoint ownership.
  // A native append can be followed by auxiliary entries before that event arrives.
  const branch = manager.getBranch();
  const pre = preLeaf === null ? -1 : branch.findIndex(entry => entry.id === preLeaf);
  if (pre < 0 && preLeaf !== null) return;
  const index = branch.findLastIndex(entry => entry.type === "compaction");
  return index > pre ? branch[index]?.id : undefined;
}

function readinessBindings(model: Model<Api> | undefined, config: EngineConfig | undefined,
  thinking: ModelThinkingLevel | undefined, extraction: ExtractionDescription): ReadinessBindings {
  if (!model || !config) return {};
  let effectiveTrigger: number;
  try { effectiveTrigger = Math.min(config.triggerTokens, inputLimit(model, config.main)); }
  catch { return {}; }
  const roleA = [model.provider, model.id, model.contextWindow, effectiveTrigger, config.main.extraInputTokens, config.imageTokens];
  const { selection } = extraction;
  return { effectiveTrigger, runway: JSON.stringify([...roleA, model.api, thinking]),
    ...(selection && extraction.budget?.extractionInputLimit != null ? {
      headroom: JSON.stringify([...roleA, selection.model.provider, selection.model.id, selection.model.contextWindow,
        extraction.budget.extractionInputLimit, selection.thinking, selection.budget.extraInputTokens]),
    } : {}) };
}

function triggerDeficit(value: TriggerHeadroom | Accounting): TriggerBudgetDeficit | undefined {
  const { effectiveTrigger, normalExtractionAtTrigger, normalHeadroomSufficient, suggestedReserveTokens } = value;
  if (normalHeadroomSufficient) return;
  const extractionInputLimit = "triggerExtractionInputLimit" in value && value.triggerExtractionInputLimit !== undefined
    ? value.triggerExtractionInputLimit : value.extractionInputLimit;
  return { effectiveTrigger, normalExtractionAtTrigger, extractionInputLimit,
    ...(suggestedReserveTokens === undefined ? {} : { suggestedReserveTokens }) };
}

function staticTriggerDeficit(effectiveTrigger: number | undefined, config: EngineConfig | undefined,
  { selection, budget }: ExtractionDescription): TriggerBudgetDeficit | undefined {
  if (effectiveTrigger === undefined || !config || !selection || budget?.extractionInputLimit == null) return;
  const overhead = selection.budget.extraInputTokens - config.main.extraInputTokens;
  return triggerDeficit(evaluateTriggerHeadroom(effectiveTrigger, overhead, budget.extractionInputLimit));
}

function extractionRouteFault(ctx: ExtensionContext, extraction: ExtractionDescription,
  memory: ContextHealthMemory | undefined): string | undefined {
  const { context, selection } = extraction;
  if (context?.extractionError !== undefined) {
    // The existing resolver distinguishes missing inheritance from selector/catalog failures.
    const selector = context.extractionSelector ?? context.configuredExtractionModel;
    if (!ctx.model && context.extractionError === "No session model selected for extraction" &&
        (memory ? memory.contextLayout.activeEntries === 0 && memory.contextLayout.latestCompactionId === undefined : ctx.sessionManager.getLeafId() === null)) {
      try { if (selector === undefined || parseModelSelector(selector).kind === "session") return; }
      catch { /* A broken selector is not benign missing inheritance. */ }
    }
    return context.extractionError;
  }
  if (!selection) return;
  const { input } = selection.model;
  if (!input.includes("text")) return "Extraction model cannot accept text maintenance input";
  if (!input.includes("image") && memory?.contextLayout.activeEntries !== 0 && ctx.sessionManager.getLeafId() !== null &&
      ctx.sessionManager.buildSessionProjection().entries.some(({ sourceEntry, messages }) =>
        sourceEntry.type !== "compaction" && convertToLlm(messages).some(hasNativeImage))) {
    return "Extraction model cannot accept native images in the active history";
  }
}

function contextHealth(ctx: ExtensionContext, memory: ContextHealthMemory | undefined, config: EngineConfig | undefined,
  extraction: ExtractionDescription, committed: CommittedMaintenance | undefined): ContextHealth {
  const keys = readinessBindings(ctx.model, config, ctx.thinkingLevel, extraction);
  const sessionId = ctx.sessionManager.getSessionId();
  const checkpoint = committed?.sessionId === sessionId && committed.compactionEntryId === memory?.contextLayout.latestCompactionId
    ? committed : undefined;
  const staticDeficit = staticTriggerDeficit(keys.effectiveTrigger, config, extraction);
  const measured = checkpoint && checkpoint.retention !== "none" && keys.headroom !== undefined && keys.headroom === checkpoint.keys.headroom
    ? triggerDeficit(checkpoint.accounting) : undefined;
  const deficit = measured ?? staticDeficit;
  const headroomAdvisory: ContextHealth["headroomAdvisory"] = deficit && { ...deficit, source: measured ? "measured" : "static",
    summary: `${measured ? "Estimated normal-trigger extraction" : "Static extraction budget at trigger"} (${deficit.normalExtractionAtTrigger} tokens) exceeds the extraction input limit (${deficit.extractionInputLimit} tokens).` };

  const accounting = checkpoint?.accounting;
  let runwayAdvisory: ContextHealth["runwayAdvisory"];
  if (checkpoint && checkpoint.target === undefined && accounting && memory && keys.runway !== undefined && keys.runway === checkpoint.keys.runway &&
      accounting.memoryTokens !== null && memory.budget.tokens >= accounting.memoryTokens) {
    const first = checkpoint.firstMainInput;
    const effectiveTrigger = first?.effectiveTrigger ?? accounting.effectiveTrigger;
    const inputTokens = first?.inputTokens ?? accounting.mainAfterTokens;
    const growthTokens = first ? effectiveTrigger - first.inputTokens : accounting.growthTokens;
    if (inputTokens !== null && growthTokens !== null && isNarrowRunway(growthTokens, effectiveTrigger)) {
      runwayAdvisory = { effectiveTrigger, growthTokens, ...(first ? { reportedInputTokens: inputTokens } : { mainAfterTokens: inputTokens }),
        summary: `${first ? "First post-compaction main request margin" : "Candidate post-compaction growth runway"} is narrow (${growthTokens} tokens at trigger ${effectiveTrigger}).` };
    }
  }
  const routeFault = extractionRouteFault(ctx, extraction, memory);
  const activeWarningSummary = routeFault ?? headroomAdvisory?.summary ?? runwayAdvisory?.summary;
  return {
    ...(routeFault === undefined ? {} : { routeFault }),
    ...(headroomAdvisory ? { headroomAdvisory } : {}),
    ...(runwayAdvisory ? { runwayAdvisory } : {}),
    capacityAdvisory: headroomAdvisory !== undefined || runwayAdvisory !== undefined,
    ...(activeWarningSummary === undefined ? {} : { activeWarningSummary }),
    episodeKeys: {
      ...(routeFault === undefined ? {} : { routeFault: JSON.stringify([sessionId, extraction.context?.extractionSelector,
        extraction.selection?.model.provider, extraction.selection?.model.id, routeFault]) }),
      ...(headroomAdvisory ? { headroom: JSON.stringify([sessionId, keys.headroom]) } : {}),
      ...(runwayAdvisory ? { runway: JSON.stringify([sessionId, keys.runway]) } : {}),
    },
  };
}

function payloadView(observation: PayloadObservation | undefined, growth: AdmissionLayoutEvent["payloadGrowth"]): LastMainPayload | undefined {
  if (!observation && !growth) return;
  const charged = growth?.chargedTokens ?? 0;
  return {
    mode: observation?.mode ?? "noop",
    categories: observation?.categories ?? [],
    // No part of the payload charge is attributed to transcript blocks.
    ...(charged > 0 ? { chargedGrowthTokens: charged, unallocatedOverheadTokens: charged } : {}),
  };
}

function captureSentCut(current: LastMaintenanceContext | undefined, context: Context): void {
  if (!current || current.native !== "pending" || current.cut) return;
  try {
    const texts: string[] = [];
    for (const message of context.messages) {
      if (message.role !== "user") continue;
      if (typeof message.content === "string") texts.push(message.content);
      else if (Array.isArray(message.content)) {
        for (const block of message.content) if (block.type === "text") texts.push(block.text);
      }
    }
    const records = texts.flatMap(text => readSourceRecords(text));
    const retiredEntryIds = records.filter(record => record.region === "B").map(record => String(record.entryId));
    const keptEntryIds = records.filter(record => record.region === "K").map(record => String(record.entryId));
    if (retiredEntryIds.length === 0) return;
    current.cut = { firstKeptEntryId: keptEntryIds[0] ?? null, retiredEntryIds, keptEntryIds };
  } catch { /* Leave cut unknown rather than invent a partition. */ }
}

function layoutFromProjection(fixed: FixedContext, memory: Memory, active: ActiveEntry[], imageTokens: number | undefined, extraInputTokens: number, memoryIndex?: number, model?: Model<Api>, slotProvenance?: Record<string, SlotProvenance>, mechanicalFallback?: MechanicalFallbackInfo): ContextLayout {
  const inspected = inspectEntries(active, imageTokens, model);
  const tools = toolLayer(fixed.tools, fixed.toolState === "partial");
  const mTokens = memoryTokens(memory.slots, imageTokens, mechanicalFallback);
  const memoryLayer = { slots: structuredClone(memory.slots), tokens: mTokens,
    ...(slotProvenance ? { slotProvenance: structuredClone(slotProvenance) } : {}) };
  const packagingTokens = 64 + extraInputTokens;
  const known = knownSum([
    { tokens: textTokens(fixed.systemPrompt), unknown: false },
    tools,
    { tokens: packagingTokens, unknown: false },
    { tokens: memoryLayer.tokens, unknown: false },
    ...inspected.messages,
  ]);
  return {
    system: { text: fixed.systemPrompt, tokens: textTokens(fixed.systemPrompt) },
    tools,
    memory: memoryLayer,
    entries: inspected.entries,
    ...(model ? { planning: mainPlanningEstimate(fixed, memory.slots, active, model, imageTokens, extraInputTokens, mechanicalFallback) } : {}),
    messages: inspected.messages,
    messageCount: inspected.messages.length,
    blockCount: inspected.messages.reduce((n, message) => n + message.blocks.length, 0),
    packagingTokens,
    extraInputTokens,
    heuristic: known,
    associations: inspected.associations,
    ...(memoryIndex !== undefined ? { memoryIndex } : {}),
  };
}

function layoutFromContext(event: AdmissionLayoutEvent, imageTokens: number | undefined, extraInputTokens: number): ContextLayout {
  const transcript = normalizeContext(event.context).messages;
  const { projection, observation } = event;
  let slots = projection?.memory.slots;
  let memoryContent = observation.memoryContent;
  if (slots === undefined && transcript.some(isNuncCarrier)) {
    // Failed R association (for example an appended hook message) doesn't
    // invalidate M provenance. Verify the slots against the actual carrier bytes.
    try {
      const projected = project(event.ctx.sessionManager.buildContextEntries());
      const current = renderMemoryWithFallback(projected.memory.slots, projected.mechanicalFallback);
      if (memoryContent === undefined || memoryContent === current) {
        memoryContent = current;
        slots = projected.memory.slots;
      }
    } catch { /* The bound carrier may still be observable without slot attribution. */ }
  }
  const rMessages: Message[] = [];
  let memoryIndex: number | undefined;
  let carriers = 0, memoryCharge = 0, systemCharge = 0;
  for (const [index, message] of transcript.entries()) {
    if (isSystemMessage(message)) {
      systemCharge += messageTokens(message, imageTokens);
    } else if (isNuncCarrier(message) && message.role === "user" && message.timestamp === 0 &&
        (memoryContent === undefined ? projection?.memoryIndex === index : Array.isArray(message.content) &&
          message.content.length === 1 && message.content[0]?.type === "text" && message.content[0].text === memoryContent)) {
      memoryCharge += messageTokens(message, imageTokens);
      memoryIndex = ++carriers === 1 ? index : undefined;
    } else {
      rMessages.push(message);
    }
  }
  const messages = rMessages.map((message, order) => inspectMessage(message, order, imageTokens));
  const memory: ContextLayout["memory"] = carriers > 0
    ? { slots: structuredClone(slots ?? []), tokens: memoryCharge, ...(slots === undefined ? { slotsUnknown: true } : {}) }
    : slots?.length === 0 && !memoryContent ? { slots: [], tokens: 0 } : undefined;
  const tools = toolLayer(getCurrentTools(transcript));
  const packagingTokens = 64 + extraInputTokens;
  const currentPrompt = getCurrentSystemPrompt(transcript);
  const systemTokens = textTokens(currentPrompt);
  // Charge every original system/tool delta in the normalized transcript. The
  // effective inventory is useful to inspect but excludes removed/replaced text.
  const systemToolDeltaTokens = systemCharge - systemTokens - (tools.tokens ?? 0);
  const known = knownSum([{ tokens: systemCharge, unknown: tools.unknown }, { tokens: packagingTokens, unknown: false },
    { tokens: memoryCharge, unknown: false }, ...messages]);
  return {
    system: { text: currentPrompt, tokens: systemTokens },
    tools,
    systemToolDeltaTokens,
    ...(memory ? { memory } : {}),
    messages,
    messageCount: messages.length,
    blockCount: messages.reduce((n, message) => n + message.blocks.length, 0),
    packagingTokens,
    extraInputTokens,
    heuristic: known,
    associations: associationsOf(messages),
    ...(memoryIndex !== undefined ? { memoryIndex } : {}),
  };
}

function unavailableLayout(): ContextLayout {
  return {
    system: { text: "", tokens: 0 },
    tools: { count: 0, names: [], tokens: null, unknown: true, definitions: [] },
    messages: [],
    messageCount: 0,
    blockCount: 0,
    packagingTokens: 0,
    extraInputTokens: 0,
    heuristic: { tokens: null, unknown: true },
    associations: [],
    unavailable: true,
  };
}

function toolLayer(tools: readonly { name: string; description?: string; parameters?: unknown; constrainedSampling?: unknown }[], partial = false): ToolsLayer {
  const names = tools.map(tool => tool.name);
  const definitions: ToolDefinitionView[] = tools.map(tool => {
    try {
      const parameters = structuredClone(tool.parameters ?? {});
      const description = typeof tool.description === "string" ? tool.description : "";
      const constrainedSampling = tool.constrainedSampling === undefined ? undefined : structuredClone(tool.constrainedSampling);
      return { name: tool.name, description, parameters,
        ...(constrainedSampling === undefined ? {} : { constrainedSampling }),
        tokens: textTokens(JSON.stringify(tool)), unknown: false };
    } catch {
      return { name: tool.name, description: typeof tool.description === "string" ? tool.description : "", parameters: {}, tokens: null, unknown: true };
    }
  });
  try {
    return { count: tools.length, names, tokens: tools.length === 0 ? 0 : textTokens(JSON.stringify(tools)), unknown: partial || definitions.some(item => item.unknown),
      definitions: partial ? definitions.map(def => ({ ...def, unknown: true })) : definitions };
  } catch {
    return { count: tools.length, names, tokens: null, unknown: true, definitions };
  }
}

function inspectEntries(active: readonly ActiveEntry[], imageTokens: number | undefined, model?: Model<Api>): { entries: ContextEntry[]; messages: ContextMessage[]; associations: ToolAssociation[] } {
  let order = 0;
  const entries: ContextEntry[] = [];
  const messages: ContextMessage[] = [];
  for (const entry of active) {
    const owned: ContextMessage[] = [];
    for (const [messageIndex, message] of entry.messages.entries()) {
      const view = inspectMessage(message, order++, imageTokens, model, entry.outputUsageUnavailable);
      view.sourceId = `${entry.entryId}:${messageIndex}`;
      owned.push(view);
      messages.push(view);
    }
    entries.push({ entryId: entry.entryId, sourceRole: entry.sourceRole, messages: owned });
  }
  return { entries, messages, associations: associationsOf(messages) };
}

function inspectMessage(message: Message, order: number, imageTokens: number | undefined, model?: Model<Api>, outputUsageUnavailable = false): ContextMessage {
  const blocks: ContextBlock[] = [];
  if (typeof message.content === "string") {
    blocks.push({ type: "text", tokens: textTokens(message.content), unknown: false, preview: preview(message.content), text: message.content });
  } else if (Array.isArray(message.content)) {
    for (const block of message.content) blocks.push(inspectBlock(block, imageTokens));
  } else {
    blocks.push({ type: "unknown", tokens: null, unknown: true, preview: "[unavailable content]" });
  }
  const unknown = blocks.some(block => block.unknown || block.tokens === null);
  const view: ContextMessage = {
    order, role: message.role, tokens: messageTokens(message, imageTokens), unknown, preview: messagePreview(message, blocks), blocks,
    ...(model ? { planning: messagePlanningEstimate(message, model, imageTokens, outputUsageUnavailable) } : {}),
  };
  if (message.role === "toolResult") {
    view.toolCallId = message.toolCallId;
    view.toolName = message.toolName;
    view.isError = message.isError;
  }
  return view;
}

function inspectBlock(block: { type: string; text?: string; thinking?: string; thinkingSignature?: string; redacted?: boolean; id?: string; name?: string; arguments?: unknown; mimeType?: string }, imageTokens: number | undefined): ContextBlock {
  switch (block.type) {
    case "text": {
      const text = typeof block.text === "string" ? block.text : "";
      return { type: "text", tokens: 16 + textTokens(text), unknown: false, preview: preview(text), text };
    }
    case "thinking": {
      const thinking = typeof block.thinking === "string" ? block.thinking : "";
      const redacted = block.redacted === true;
      return {
        type: "thinking", tokens: 16 + textTokens(thinking), unknown: redacted || Boolean(block.thinkingSignature), preview: redacted ? "[redacted thinking]" : block.thinkingSignature ? `[opaque replay; visible text only] ${preview(thinking)}` : preview(thinking),
        ...(redacted ? { redacted: true } : { thinking }),
      };
    }
    case "toolCall": {
      const id = typeof block.id === "string" ? block.id : "";
      const name = typeof block.name === "string" ? block.name : "";
      const args = record(block.arguments) ? structuredClone(block.arguments) as Record<string, unknown> : {};
      let argumentText = "";
      try { argumentText = JSON.stringify(args); } catch { argumentText = ""; }
      return {
        type: "toolCall", tokens: 16 + textTokens(id) + textTokens(name) + textTokens(argumentText), unknown: false,
        preview: preview(`${name}(${argumentText})`), toolCallId: id, toolName: name, arguments: args,
      };
    }
    case "image": {
      const mimeType = typeof block.mimeType === "string" ? block.mimeType : "application/octet-stream";
      return {
        type: "image", tokens: 16 + imageTokenEstimate(imageTokens), unknown: false, preview: `image ${mimeType}`, mimeType,
      };
    }
    default:
      return { type: "unknown", tokens: null, unknown: true, preview: `[${block.type}]` };
  }
}

function associationsOf(messages: readonly ContextMessage[]): ToolAssociation[] {
  const pending = new Map<string, { toolName: string; callOrder: number }>();
  const associations: ToolAssociation[] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const block of message.blocks) {
        if (block.type === "toolCall" && block.toolCallId && block.toolName) {
          if (!pending.has(block.toolCallId)) pending.set(block.toolCallId, { toolName: block.toolName, callOrder: message.order });
        }
      }
    } else if (message.role === "toolResult" && message.toolCallId && message.toolName) {
      const call = pending.get(message.toolCallId);
      if (call && call.toolName === message.toolName) {
        associations.push({ toolCallId: message.toolCallId, toolName: message.toolName, callOrder: call.callOrder, resultOrder: message.order });
        pending.delete(message.toolCallId);
      }
    }
  }
  return associations;
}

function knownSum(parts: TokenCount[]): TokenCount {
  let tokens = 0;
  let unknown = false;
  for (const part of parts) {
    if (part.unknown || part.tokens === null) unknown = true;
    if (part.tokens !== null) tokens += part.tokens;
  }
  return { tokens, unknown };
}

function preview(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= PREVIEW ? flat : `${flat.slice(0, PREVIEW)}…`;
}

function messagePreview(message: Message, blocks: ContextBlock[]): string {
  if (typeof message.content === "string") return preview(message.content);
  const first = blocks.find(block => block.preview);
  return first?.preview ?? message.role;
}

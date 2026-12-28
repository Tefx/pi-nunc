import type { Api, Context, Message, Model, ModelThinkingLevel, Tool } from "@earendil-works/pi-ai";

export interface Slot { id: string; text: string }
export interface Memory { version: 1; slots: Slot[]; nextId: number }
export interface SlotProvenance {
  /** Persisted user-message entries on the selected branch strictly after the slot's origin commit up to the observation leaf. */
  unmodifiedTurns: number;
  /** Committed compaction entries on the selected branch strictly after the slot's origin commit up to the observation leaf. */
  unmodifiedCompactions: number;
  /** True iff the slot's origin commit is a manual memory entry located at or after the first active entry in R. */
  originInActiveWindow: boolean;
}
/** One indivisible, context-visible host entry. No old compaction entries. */
export interface ActiveEntry {
  entryId: string;
  sourceRole: "user" | "assistant" | "toolResult" | "custom" | "bashExecution" | "branchSummary";
  messages: Message[];
  /** Adapter knows the original output no longer maps to this entry (e.g. native context edit). Transient, not saved memory. */
  outputUsageUnavailable?: boolean;
}
export interface FixedContext { systemPrompt: string; tools: Tool[]; /** No persisted system state: public ToolInfo may omit provider sampling metadata. */ toolState?: "partial" }
/** Identity is an adapter-owned generation, advanced on session/path/model/options change. */
export interface Binding { sessionId: string; leafId: string; generation: string }
export interface PolicySnapshot { builtin: string; user: string }
export interface RequestBudget {
  /** Requested extraction output (including reasoning), or native main capability.
   * On uncapped APIs this is a planning value, never an enforceable cap. */
  outputTokens: number;
  /** Main-only planning headroom; native transport owns output sizing/overflow. */
  nativeOutputReserve?: number;
  safetyTokens: number;
  /** Independent provider input/output ceilings, if narrower than model metadata. */
  inputLimit?: number;
  outputLimit?: number;
  /** Extra provider framing/options input not represented by Context. */
  extraInputTokens: number;
}
export interface EngineConfig {
  /** Pi's effective contextWindow - compaction.reserveTokens, not another scheduler. */
  triggerTokens: number;
  memory: { fraction: number; maxTokens?: number; /** Soft organizing target, default8192. */ targetTokens?: number; /** Explicit standalone hard cap; absent means elastic maintenance. */ hardMaxTokens?: number };
  keepRecentFraction: number;
  /** Soft retained-history target; absent leaves explicit fractional policy uncapped. */
  keepRecentTargetTokens?: number;
  /** Host recent-history floor when no explicit retention fraction overrides it. */
  keepRecentTokens?: number;
  /** Pi's keepRecentTokens bound for reserve advice, even with a retention override. */
  hostKeepRecentTokens?: number;
  growthTokens: number;
  main: RequestBudget;
  extraction: RequestBudget & {
    /** Resolve once against the complete frozen request; outputTokens is the minimum reserve. */
    outputAuto?: boolean;
    /** Frozen native auth route may omit cap even on a shared API. */
    outputUncapped?: boolean;
    toolResults: "full" | "auto";
    /** One reduction pass: this many Unicode code points at EACH end per tool text block. */
    headTailChars: number;
  };
  /** Optional per-image planning override; absent uses Pi's heuristic, not a hard upper bound. */
  imageTokens?: number;
  /** Enable tool result cleanup on M change (default true). */
  toolResultCleanup?: boolean;
}
export interface MaintenanceInput {
  /** Frozen native reasoning selection for dispatch and calibration identity. */
  thinking?: ModelThinkingLevel;
  slotProvenance?: Record<string, SlotProvenance>;
  binding: Binding;
  model: Model<Api>;
  /** Execution override; the session model still owns main retention and planning. */
  extraction?: { model: Model<Api>; budget: EngineConfig["extraction"]; thinkingMode?: "explicit" | "inherited" };
  /** Defaults to rolling. Retain-none retires all active entries and cannot be combined with target. */
  retention?: "rolling" | "none";
  /** Explicit compact-for only: target owns retention and final projection checks, not execution. */
  target?: { model: Model<Api>; config: EngineConfig };
  fixed: FixedContext;
  memory: Memory;
  active: ActiveEntry[];
  /** Saved cleanup over raw active sources; source-dependent decisions expire at the B/K cut. */
  priorCleanup?: ToolResultDecision[];
  /** Optional host-path restrictions (e.g. avoid a kept range crossing an older compaction). */
  eligibleKeptEntryIds?: string[];
  /** Host prefix usage anchors after checkpoint/context-edit invalidation. */
  eligibleUsageEntryIds?: string[];
  /** Optional caller-supplied candidate scope for tool result cleanup. */
  cleanupCandidateScope?: ToolResultRef[];
  /** Selected-branch maintenance evidence only; never main-response usage. Old/inapplicable records are ignored. */
  calibration?: MaintenanceCalibrationRecord[];
  policy: PolicySnapshot;
  config: EngineConfig;
  signal: AbortSignal;
}
export interface Omission {
  entryId: string;
  messageIndex: number;
  blockIndex: number;
  toolCallId: string;
  omittedCodePoints: number;
  headChars: number;
  tailChars: number;
}
export interface ProviderOverflow {
  provider: string;
  api: string;
  modelId: string;
  mode: "full" | "reduced";
  sourceEntryIds: string[];
  /** Uncalibrated request estimate, so subsequent measurements never subtract a prior correction twice. */
  estimatedInputTokens: number;
  extractionInputLimit: number;
  outputReserveTokens: number;
  reportedInputTokens: number | null;
  errorMessage: string | undefined;
}
export interface MaintenanceMeasurement {
  /** Provenance of the measured request, even after a successful checkpoint rebinds the active prefix. */
  sourceEntryIds: string[];
  estimatedInputTokens: number;
  actualInputTokens: number;
  undercountTokens: number;
}
/** Private versioned session data. Digests bind evidence without storing a second transcript. */
export interface MaintenanceCalibrationRecord {
  version: 1;
  provider: string;
  api: string;
  modelId: string;
  sourceEntryIds: string[];
  sourceDigest: string;
  limitsDigest: string;
  /** Absent on legacy records where execution used the session model. */
  extraction?: { provider: string; api: string; modelId: string; thinking?: ModelThinkingLevel };
  /** Request shape for stage-aware refusals; not required for v1 measurements. */
  refusal?: {
    stage: "full" | "stage1" | "stage2";
    cut: number;
    /** Digest of advertised candidate metadata, or null if no block was advertised. */
    candidateDigest: string | null;
    /** SHA-256 of the rendered system prompt without its trailing output instructions. */
    promptDigest?: string;
  };
  /** Refusals additionally bind F/M, policy and placement/cleanup options. */
  contextDigest?: string;
  headTailChars?: number;
  providerOverflow?: ProviderOverflow;
  measurement?: MaintenanceMeasurement;
}
export interface RequiredObservation {
  declared: string[];
  retainedSlotIds: string[];
  failed: boolean;
}
export interface UsageObservation {
  input: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  /** Sum of input + cacheRead + cacheWrite; cached tokens still occupy context. */
  contextInput: number | null;
  output: number | null;
  reasoning: number | null;
  totalTokens: number | null;
  cost: number | null;
}
export type PlanningUncertainty = "replay-mode-unknown" | "usage-unavailable" | "replay-mapping-unknown" | "fixed-context-partial";
/** Per-message or aggregate planning cost; partial=false still does not mean tokenizer-exact. */
export interface PlanningEstimate {
  tokens: number;
  visibleTokens: number;
  additionalTokens: number;
  basis: "visible-heuristic" | "response-output-proxy";
  partial: boolean;
  uncertainties: PlanningUncertainty[];
}
export interface Accounting {
  /** Extraction estimation remains semantic; planning below can include output proxies. */
  estimator: "pi-heuristic";
  outputReserveTokens: number;
  outputCapTokens: number | null;
  outputDesiredTokens?: number;
  outputLimitedBy?: "window" | "capability" | "ceiling" | "fixed" | "uncapped";
  /** Rolling-trigger headroom is inapplicable when Observations.retention is "none". */
  normalHeadroomSufficient: boolean;
  suggestedReserveTokens?: number;
  inputExceededPlan: boolean;
  outputExceededPlan: boolean;
  fixedTokens: number;
  mainBeforeTokens: number;
  mainInputLimit: number;
  /** Resolved input limit for this extraction request. */
  extractionInputLimit: number;
  /** Floor-based extraction input limit for rolling normal-trigger headroom. */
  triggerExtractionInputLimit?: number;
  effectiveTrigger: number;
  memoryLimit: number;
  /** Soft whole-slot selection target, distinct from the retention budget memoryLimit. */
  organizingTarget?: number;
  /** Current-M reserve and explicit hard limit; optional on old observations. */
  memoryReserveTokens?: number;
  memoryHardLimit?: number | null;
  memoryTargetExceeded?: boolean;
  keepTarget: number;
  keptTokens: number;
  /** Retention/forecast only; never a new admission guard. Optional for older observations. */
  planning?: { before: PlanningEstimate; kept: PlanningEstimate; after: PlanningEstimate | null };
  fullExtractionTokens: number;
  extractionTokens: number;
  /** Maintenance-only additive planning correction; extractionTokens remains the raw heuristic. */
  calibratedUndercountTokens?: number;
  extractionPlanningTokens?: number;
  extractionUncertainties?: "maintenance-usage-undercount"[];
  /** Rolling-trigger estimate; inapplicable when Observations.retention is "none". */
  normalExtractionAtTrigger: number;
  mainAfterTokens: number | null;
  memoryTokens: number | null;
  growthTokens: number | null;
}
export interface Observations {
  /** Effective retention mode, including on failed attempts; optional for older observations. */
  retention?: MaintenanceInput["retention"];
  requests: number;
  elapsedMs: number;
  usage: UsageObservation;
  /** Visible terminal response only; missing/null means unknown, including old records. */
  stopReason?: string | null;
  accounting: Accounting | null;
  omissions: Omission[];
  droppedSlotIds: string[];
  providerOverflow?: ProviderOverflow;
  refusal?: MaintenanceCalibrationRecord["refusal"];
  maintenanceCalibration?: MaintenanceMeasurement;
  required?: RequiredObservation;
  target?: { provider: string; modelId: string; inputLimit: number; plannedInputLimit: number; growthReserve: number; estimatedInputTokens: number | null; fits: boolean };
  toolResultCleanup?: ToolResultCleanupResult;
}
export type FailureCode = "CONFIG" | "INPUT" | "UNSUPPORTED_INPUT" | "CAPACITY" | "RESPONSE" | "MODEL" | "CANCELLED";

export type ToolResultRef = { entryId: string; messageIndex: number };
export type SourceRef = { entryId: string; messageIndex: number };

export interface ToolResultEdit {
  entryId: string;
  messageIndex: number;
  action: "omit" | "replace";
  text?: string | undefined;
  memoryRefs?: string[] | undefined;
  sourceRefs?: SourceRef[] | undefined;
}

export type CleanupAction = "omit" | "replace" | "deduplicate" | "compact_json" | "clean_terminal" | "strip_boilerplate" | "compact_toc";

export interface ToolResultDecision {
  entryId: string;
  messageIndex: number;
  toolCallId: string;
  toolName: string;
  kind: "mechanical" | "semantic";
  action: CleanupAction;
  text: string;
  originalLength: number;
  cleanedLength: number;
  netSavings: number;
  memoryRefs?: string[] | undefined;
  sourceRefs?: SourceRef[] | undefined;
}

export type CleanupSkippedReason =
  | "not_in_candidate_scope"
  | "not_a_tool_result"
  | "has_omissions"
  | "invalid_shape"
  | "duplicate_edit"
  | "missing_memory_dependency"
  | "missing_source_dependency"
  | "no_net_savings"
  | "keeper_protected"
  | "m_unchanged"
  | "non_text_content";

export interface CleanupSkipped {
  entryId: string;
  messageIndex: number;
  toolCallId?: string | undefined;
  action?: string | undefined;
  reason: CleanupSkippedReason;
  details?: string | undefined;
}

export interface CleanupUnavailable {
  /** Absent when a malformed saved record has no usable identity. */
  ref?: ToolResultRef;
  reason: "disabled" | "invalid_saved_decision" | "target_unavailable" | "source_unavailable";
}

export interface ToolResultCleanupResult {
  applied: ToolResultDecision[];
  skipped: CleanupSkipped[];
  /** Decisions carried by the candidate even when not applied to its effective projection. */
  persisted?: ToolResultDecision[];
  /** Saved decisions unavailable in this projection, not rejected new proposals. */
  unavailable?: CleanupUnavailable[];
}

export interface MechanicalFallbackInfo {
  code: "RESPONSE";
  message: string;
  retiredEntryCount: number;
  firstKeptEntryId: string;
}
export type MaintenanceCandidate = Extract<MaintenanceResult, { ok: true }>["candidate"];
export type RollingMaintenanceCandidate = MaintenanceCandidate & { firstKeptEntryId: string };
export type MaintenanceResult = {
  ok: true;
  binding: Binding;
  candidate: {
    memory: Memory;
    summary: string;
    /** Matches the first kept entry on rolling cuts; null only when kept is empty. */
    firstKeptEntryId: string | null;
    /** Detached original suffix, never the reduced extraction copy. */
    kept: ActiveEntry[];
    retiredEntryIds: string[];
    toolResultCleanup?: ToolResultCleanupResult;
  };
  observations: Observations;
} | {
  ok: false;
  code: FailureCode;
  message: string;
  observations: Observations;
  cause?: unknown;
  fallbackCandidate?: RollingMaintenanceCandidate;
};
export interface ModelRequest {
  model: Model<Api>;
  context: Context;
  outputTokens: number;
  /** Maintenance-only planning correction carried into native payload-growth admission; never serialized as an option. */
  calibratedUndercountTokens?: number;
  signal: AbortSignal;
}
/** The only effect seam. Implementations must propagate signal; responses remain untrusted. */
export type Complete = (request: ModelRequest) => Promise<unknown>;

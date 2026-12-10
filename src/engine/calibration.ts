import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { applyToolResultCleanup } from "./cleanup.js";
import type { ActiveEntry, MaintenanceCalibrationRecord, MaintenanceCandidate, MaintenanceInput, MaintenanceResult, Omission, ProviderOverflow } from "./types.js";
import { extractionOutputPlan, mainPlanningEstimate, messagePlanningEstimate, usableAssistantUsageTokens } from "./accounting.js";
import { integer, nonempty, record } from "./validation.js";

type Snapshot = Omit<MaintenanceInput, "signal" | "binding" | "eligibleKeptEntryIds">;
function digest(value: unknown): string {
  // Persisted version 1 digests require JSON.stringify's integer-index key order.
  return createHash("sha256").update(JSON.stringify(value, (_key, item: unknown) => record(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item)).digest("hex");
}
export function hasEquivalentCalibrationRecord(existing: readonly unknown[], candidate: MaintenanceCalibrationRecord): boolean {
  const fields = ["provider", "api", "modelId", "extraction", "refusal", "sourceDigest", "limitsDigest", "contextDigest", "headTailChars", "providerOverflow", "measurement"] as const;
  return existing.some(value => valid(value) && fields.every(key => digest(value[key] ?? null) === digest(candidate[key] ?? null)));
}
export type RefusalShape = NonNullable<MaintenanceCalibrationRecord["refusal"]>;
export function extractionExecution(input: Pick<MaintenanceInput, "model" | "config" | "extraction">): NonNullable<MaintenanceInput["extraction"]> {
  return input.extraction ?? { model: input.model, budget: input.config.extraction };
}
function sameExecutionModel(left: MaintenanceInput["model"], right: MaintenanceInput["model"]): boolean {
  return left.provider === right.provider && left.id === right.id && left.api === right.api && left.baseUrl === right.baseUrl;
}
export function retiringToolChars(headTailChars: number): number {
  return Math.max(1000, headTailChars);
}
export function candidateDigest(candidates: readonly unknown[]): string | null {
  return candidates.length ? digest(candidates) : null;
}
function limitsDigest(input: Snapshot, legacy = false): string {
  const { model, budget } = extractionExecution(input);
  const { toolResults: _mode, headTailChars: _chars, ...extraction } = budget;
  return digest({ contextWindow: model.contextWindow, maxTokens: model.maxTokens, extraction, imageTokens: input.config.imageTokens,
    ...(legacy ? {} : { baseUrl: model.baseUrl }), ...(input.retention === "none" ? { retention: input.retention } : {}) });
}
export function effectiveExtractionSource(input: Snapshot): ActiveEntry[] {
  return input.config.toolResultCleanup !== false && input.priorCleanup?.length
    ? applyToolResultCleanup(input.active, input.priorCleanup) : input.active;
}
function contextDigest(input: Snapshot, source: readonly ActiveEntry[]): string {
  const { model, budget } = extractionExecution(input);
  // Placement and advertised metadata are bound separately for each refusal.
  return digest({ source, baseUrl: model.baseUrl, thinking: input.thinking,
    fixed: input.fixed, memory: input.memory, policy: input.policy, slotProvenance: input.slotProvenance,
    hardMemoryLimit: input.config.memory.hardMaxTokens, uncapped: extractionOutputPlan(model, budget).uncapped });
}
const ids = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every(nonempty) && new Set(value).size === value.length;
const hash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
function validRefusal(value: unknown): value is RefusalShape {
  return record(value) && (value.stage === "full" || value.stage === "stage1" || value.stage === "stage2") &&
    integer(value.cut) && (value.candidateDigest === null || hash(value.candidateDigest)) &&
    (value.promptDigest === undefined || hash(value.promptDigest));
}
function valid(value: unknown): value is MaintenanceCalibrationRecord {
  if (!record(value) || value.version !== 1 || !nonempty(value.provider) || !nonempty(value.api) || !nonempty(value.modelId) ||
      !ids(value.sourceEntryIds) || !hash(value.sourceDigest) || !hash(value.limitsDigest)) return false;
  const overflow = value.providerOverflow, measurement = value.measurement;
  if (overflow !== undefined && (!record(overflow) || overflow.provider !== value.provider || overflow.api !== value.api || overflow.modelId !== value.modelId ||
      (overflow.mode !== "full" && overflow.mode !== "reduced") || !ids(overflow.sourceEntryIds) ||
      JSON.stringify(overflow.sourceEntryIds) !== JSON.stringify(value.sourceEntryIds) || !hash(value.contextDigest) ||
      (overflow.mode === "reduced" && !integer(value.headTailChars, 1)) || !integer(overflow.estimatedInputTokens) ||
      !integer(overflow.extractionInputLimit, 1) || !integer(overflow.outputReserveTokens, 1) ||
      (overflow.reportedInputTokens !== null && !integer(overflow.reportedInputTokens)) ||
      (overflow.errorMessage !== undefined && typeof overflow.errorMessage !== "string"))) return false;
  if (value.refusal !== undefined && (!validRefusal(value.refusal) || value.refusal.cut > value.sourceEntryIds.length || overflow === undefined)) return false;
  if (measurement !== undefined && (!record(measurement) || !ids(measurement.sourceEntryIds) || !integer(measurement.estimatedInputTokens) ||
      !integer(measurement.actualInputTokens, 1) || !integer(measurement.undercountTokens) ||
      measurement.undercountTokens !== Math.max(0, measurement.actualInputTokens - measurement.estimatedInputTokens))) return false;
  return overflow !== undefined || measurement !== undefined;
}

/** Retain the latest measurement and the latest refusal per applicable shape. */
export function selectMaintenanceCalibration(input: Snapshot, records: readonly unknown[] = input.calibration ?? []): MaintenanceCalibrationRecord[] {
  if (!records.length) return [];
  const { model, budget } = extractionExecution(input);
  const limits = limitsDigest(input);
  const legacyLimits = input.retention !== "none" && sameExecutionModel(model, input.model) ? limitsDigest(input, true) : undefined;
  const refusals = new Map<string, MaintenanceCalibrationRecord>();
  let measured: MaintenanceCalibrationRecord | undefined, context: string | undefined;
  const prefixes = new Map<number, string>();
  for (const value of records) {
    if (!valid(value) || value.provider !== model.provider || value.api !== model.api || value.modelId !== model.id ||
        (value.limitsDigest !== limits && value.limitsDigest !== legacyLimits) ||
        !value.sourceEntryIds.every((id, index) => input.active[index]?.entryId === id)) continue;
    const length = value.sourceEntryIds.length;
    let prefix = prefixes.get(length);
    if (!prefix) { prefix = digest(input.active.slice(0, length)); prefixes.set(length, prefix); }
    if (prefix !== value.sourceDigest) continue;
    if (value.measurement) measured = value;
    const overflow = value.providerOverflow;
    // Legacy refusals describe a transcript that could include historical thinking.
    if (!overflow || !value.refusal || length !== input.active.length || value.limitsDigest !== limits) continue;
    context ??= contextDigest(input, effectiveExtractionSource(input));
    if (value.contextDigest !== context) continue;
    const chars = value.refusal.stage === "stage1" ? retiringToolChars(budget.headTailChars) : budget.headTailChars;
    if (overflow.mode === "reduced" && value.headTailChars !== chars) continue;
    refusals.set(digest([value.refusal, overflow.extractionInputLimit, overflow.outputReserveTokens]), value);
  }
  const retained = new Set(refusals.values());
  return [...new Set([...retained, measured])].filter((value): value is MaintenanceCalibrationRecord => value !== undefined)
    .sort((a, b) => records.indexOf(a) - records.indexOf(b)).map(value => {
      const { providerOverflow, refusal, contextDigest: context, headTailChars, measurement, ...binding } = value;
      return { ...binding,
        ...(retained.has(value) && providerOverflow && context ? { providerOverflow, contextDigest: context,
          ...(refusal ? { refusal } : {}), ...(headTailChars === undefined ? {} : { headTailChars }) } : {}),
        ...(value === measured && measurement ? { measurement } : {}) };
    });
}

export interface ActiveUsageObservation {
  entryIndex: number;
  messageIndex: number;
  rawUndercountTokens: number;
  undercountTokens: number;
}

/** Current-prefix provider usage bounds heuristic error without becoming persisted maintenance evidence. */
export function activeUsageObservation(input: Snapshot, reducedSource?: readonly ActiveEntry[]): ActiveUsageObservation | undefined {
  const { model } = extractionExecution(input);
  if (!sameExecutionModel(model, input.model)) return;
  const eligible = input.eligibleUsageEntryIds === undefined ? undefined : new Set(input.eligibleUsageEntryIds);
  if (!eligible && input.active.some(entry => entry.outputUsageUnavailable)) return undefined;
  let latestPrefixTimestamp = Number.NEGATIVE_INFINITY;
  let anchor: { entryIndex: number; messageIndex: number; usageTokens: number } | undefined;
  for (const [entryIndex, entry] of input.active.entries()) {
    for (const [messageIndex, message] of entry.messages.entries()) {
      if (message.role === "assistant" && (!eligible || eligible.has(entry.entryId)) && !entry.outputUsageUnavailable &&
          message.timestamp >= latestPrefixTimestamp &&
          message.model === model.id && message.provider === model.provider && message.api === model.api) {
        const usageTokens = usableAssistantUsageTokens(message);
        if (usageTokens !== undefined) anchor = { entryIndex, messageIndex, usageTokens };
      }
      latestPrefixTimestamp = Math.max(latestPrefixTimestamp, message.timestamp);
    }
  }
  if (!anchor) return undefined;
  const prefixEntries = (source: readonly ActiveEntry[]) => [
    ...source.slice(0, anchor.entryIndex),
    { ...source[anchor.entryIndex]!, messages: source[anchor.entryIndex]!.messages.slice(0, anchor.messageIndex + 1) },
  ];
  const fullPrefix = prefixEntries(input.active);
  const fullPlan = mainPlanningEstimate(input.fixed, input.memory.slots,
    input.config.toolResultCleanup === false ? fullPrefix : applyToolResultCleanup(fullPrefix, input.priorCleanup ?? []),
    model, input.config.imageTokens, input.config.main.extraInputTokens);
  const anchorEntry = input.active[anchor.entryIndex]!;
  const anchorMessage = anchorEntry.messages[anchor.messageIndex]!;
  const anchorPlan = messagePlanningEstimate(anchorMessage, model, input.config.imageTokens, anchorEntry.outputUsageUnavailable);
  // Normalize only this anchor's encrypted-reasoning proxy; earlier forecast-only
  // response-output proxies cannot reduce observed visible-equivalent error.
  const visibleUsageTokens = Math.max(0, anchor.usageTokens - anchorPlan.additionalTokens);
  const fullPrefixTokens = fullPlan.visibleTokens;
  const rawUndercount = Math.max(0, visibleUsageTokens - fullPrefixTokens);
  const undercountTokens = rawUndercount === 0 || fullPrefixTokens <= 0 || reducedSource === undefined
    ? rawUndercount
    : Math.ceil(rawUndercount * Math.min(1, mainPlanningEstimate(input.fixed, input.memory.slots, prefixEntries(reducedSource),
      model, input.config.imageTokens, input.config.main.extraInputTokens).visibleTokens / fullPrefixTokens));
  return { entryIndex: anchor.entryIndex, messageIndex: anchor.messageIndex, rawUndercountTokens: rawUndercount, undercountTokens };
}

export function maintenanceFeedback(input: Snapshot, selectedSource?: readonly ActiveEntry[],
  candidateExtractionTokens?: number, omissions?: readonly Omission[], selected = selectMaintenanceCalibration(input)) {
  // The current planner supplies exact omissions. Older callers (including the
  // historical benchmark adapter) supplied only the resulting source projection.
  const unreduced = omissions !== undefined ? omissions.length === 0
    : selectedSource === undefined || isDeepStrictEqual(selectedSource, effectiveExtractionSource(input));
  const reducedSource = unreduced ? undefined : selectedSource;
  const measuredRecord = selected.findLast(value => value.measurement);
  const measurement = measuredRecord?.measurement;
  const activeObs = activeUsageObservation(input, reducedSource);
  const rawMaintenanceUndercountTokens = measurement?.undercountTokens ?? 0;
  let maintenanceUndercountTokens = 0;
  if (measuredRecord && measurement && measurement.undercountTokens > 0) {
    const rebound = measuredRecord.sourceEntryIds.length < measurement.sourceEntryIds.length ||
      measuredRecord.sourceEntryIds.some((id, index) => measurement.sourceEntryIds[index] !== id);
    if (rebound && activeObs !== undefined && activeObs.entryIndex >= measuredRecord.sourceEntryIds.length) {
      maintenanceUndercountTokens = activeObs.undercountTokens;
    } else if (reducedSource === undefined) {
      maintenanceUndercountTokens = measurement.undercountTokens;
    } else {
      const measuredIds = new Set(measurement.sourceEntryIds);
      const survivingActive = input.active.filter(entry => measuredIds.has(entry.entryId));
      const survivingSelected = reducedSource.filter(entry => measuredIds.has(entry.entryId));
      if (survivingSelected.length > 0 && measurement.estimatedInputTokens > 0) {
        const { model, budget } = extractionExecution(input);
        const candidateTokens = !rebound && survivingActive.length === measurement.sourceEntryIds.length &&
          input.active.length === measurement.sourceEntryIds.length && candidateExtractionTokens !== undefined
          ? candidateExtractionTokens
          : mainPlanningEstimate(input.fixed, input.memory.slots, survivingSelected, model,
            input.config.imageTokens, budget.extraInputTokens).visibleTokens;
        const ratio = Math.min(1, Math.max(0, candidateTokens) / measurement.estimatedInputTokens);
        maintenanceUndercountTokens = Math.ceil(measurement.undercountTokens * ratio);
      }
    }
  }
  const activeUndercountTokens = activeObs?.undercountTokens ?? 0;
  return { refusals: selected.filter(value => value.providerOverflow),
    calibratedUndercountTokens: Math.max(maintenanceUndercountTokens, activeUndercountTokens),
    maintenanceUndercountTokens, rawMaintenanceUndercountTokens, activeUndercountTokens, measurement };
}

export function sameRejectedRequest(overflow: ProviderOverflow | undefined, active: readonly ActiveEntry[],
  resolved: { extractionInputLimit: number; outputTokens: number }, shape?: RefusalShape, previous?: RefusalShape): boolean {
  return overflow !== undefined && overflow.sourceEntryIds.length === active.length &&
    overflow.sourceEntryIds.every((id, index) => id === active[index]?.entryId) &&
    overflow.extractionInputLimit === resolved.extractionInputLimit && overflow.outputReserveTokens === resolved.outputTokens &&
    (shape === undefined || (previous !== undefined && shape.stage === previous.stage && shape.cut === previous.cut &&
      shape.candidateDigest === previous.candidateDigest && shape.promptDigest === previous.promptDigest));
}

/** Failed attempts save evidence only. Successful native handoffs rebind the measured correction to original K,
 * whose source is still active after compaction, while retaining the measured request's original provenance. */
export function maintenanceCalibrationRecord(input: Snapshot, result: MaintenanceResult, committed: MaintenanceCandidate | undefined = result.ok ? result.candidate : undefined): MaintenanceCalibrationRecord | undefined {
  if (result.observations.requests < 1 || committed?.kept.length === 0) return;
  const providerOverflow = committed ? undefined : result.ok ? undefined : result.observations.providerOverflow;
  const measurement = result.observations.maintenanceCalibration ?? (committed ? maintenanceFeedback(input).measurement : undefined);
  if (!providerOverflow && !measurement) return;
  const active = committed ? committed.kept : input.active;
  const { model, budget } = extractionExecution(input);
  const { provider, api, id: modelId } = model;
  const { refusal: observedRefusal } = result.observations;
  const refusal = validRefusal(observedRefusal) ? observedRefusal : undefined;
  return { version: 1, provider, api, modelId,
    ...(input.extraction ? { extraction: { provider, api, modelId, ...(input.thinking === undefined ? {} : { thinking: input.thinking }) } } : {}),
    sourceEntryIds: active.map(entry => entry.entryId), sourceDigest: digest(active), limitsDigest: limitsDigest(input),
    ...(providerOverflow ? { providerOverflow, contextDigest: contextDigest(input, effectiveExtractionSource(input)),
      ...(refusal ? { refusal } : {}),
      ...(providerOverflow.mode === "reduced" ? { headTailChars: refusal?.stage === "stage1" ? retiringToolChars(budget.headTailChars) : budget.headTailChars } : {}) } : {}),
    ...(measurement ? { measurement } : {}) };
}

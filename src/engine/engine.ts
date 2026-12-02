import { performance } from "node:perf_hooks";
import { hasRawSamplingParams, maintenanceWireOutputCap, rateLimited, retryMaintenanceComplete } from "./pi-model.js";
import { isContextOverflow, type AssistantMessage } from "@earendil-works/pi-ai";
import { effectiveExtractionSource, sameRejectedRequest } from "./calibration.js";
import type { ActiveEntry, Complete, MaintenanceCandidate, MaintenanceInput, MaintenanceResult, Observations, RequiredObservation, ToolResultDecision } from "./types.js";
import { applyPatch, renderMemory } from "./memory.js";
import { decideToolResultCleanup, applyToolResultCleanup, disabledToolResultCleanup, projectCleanedMessage, retainedToolResultCleanup } from "./cleanup.js";
import { mainAdmissionLimit, chooseCut, extractionOutputPlan, hardMemoryLimit, historyPlanningEstimate, mainPlanningEstimate, memoryPlan, memoryTokens, messagePlanningEstimate, observeUsage, unknownUsage } from "./accounting.js";
import { extractionContext, planExtractionRequest, resolveExtractionRequest, validateExtractionResponseCapacity } from "./request.js";
import { EngineError, freezeCopy, integer, legalCuts, nonempty, record, requireThat, validateConfig, validateMemory } from "./validation.js";

function cancelled(signal: AbortSignal): void {
  requireThat(!signal.aborted, "CANCELLED", "Maintenance cancelled before candidate handoff");
}
/** Abort promptly even if the provider's wait fails to cooperate; never retry detached work. */
export async function withCancellation<T>(work: () => Promise<T>, signal: AbortSignal): Promise<T> {
  cancelled(signal);
  let onAbort: () => void = () => {};
  const abort = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(new EngineError("CANCELLED", "Maintenance cancelled while awaiting the model; usage may be unavailable"));
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try { return await Promise.race([work(), abort]); }
  finally { signal.removeEventListener("abort", onAbort); }
}

function eligibleIds(eligible: readonly string[] | undefined, activeIds: ReadonlySet<string>, kind: string): Set<string> | undefined {
  if (eligible === undefined) return undefined;
  requireThat(Array.isArray(eligible), "INPUT", `Invalid host ${kind} restriction`);
  const ids = new Set(eligible);
  requireThat(ids.size === eligible.length && [...ids].every(id => activeIds.has(id)), "INPUT", `Invalid host ${kind} restriction`);
  return ids;
}

function hasImage(message: ActiveEntry["messages"][number]): boolean {
  return typeof message.content !== "string" && message.content.some(block => block.type === "image");
}

/** Each saved replacement starts saving tokens once the sweep reaches its oldest dependency.
 * Thus a cut just past a dependency budgets the restored body, without cloning every suffix. */
function targetCuts(active: readonly ActiveEntry[], cuts: readonly number[], prior: readonly ToolResultDecision[],
  target: NonNullable<MaintenanceInput["target"]>, fixedTokens: number, trigger: number): number[] {
  const { model, config } = target;
  const indices = new Map(active.map((entry, index) => [entry.entryId, index]));
  const savings = new Map<number, number>();
  for (const decision of prior) {
    const index = indices.get(decision.entryId);
    if (index === undefined) continue;
    const entry = active[index]!, message = entry.messages[decision.messageIndex];
    if (!message) continue;
    const cleaned = projectCleanedMessage(message, decision);
    if (cleaned === message) continue;
    let through = index;
    for (const ref of decision.sourceRefs ?? []) through = Math.min(through, indices.get(ref.entryId) ?? -1);
    if (through < 0) continue;
    const cost = (msg: typeof message) => messagePlanningEstimate(msg, model, config.imageTokens, entry.outputUsageUnavailable).tokens;
    savings.set(through, (savings.get(through) ?? 0) + cost(message) - cost(cleaned));
  }
  const boundary = new Set(cuts), fits: number[] = [];
  let tokens = fixedTokens + config.growthTokens;
  const acceptsImages = model.input.includes("image");
  for (let index = active.length - 1; index >= 0; index--) {
    const entry = active[index]!;
    if (!acceptsImages && entry.messages.some(hasImage)) break; // Cleanup never removes media.
    tokens += historyPlanningEstimate([entry], model, config.imageTokens).tokens - (savings.get(index) ?? 0);
    if (boundary.has(index) && tokens <= trigger) fits.push(index);
  }
  return fits.reverse();
}

/** No persistence or business tools. One extraction, with bounded transient transport retry; no repair/replay. */
export async function maintain(input: MaintenanceInput, complete: Complete): Promise<MaintenanceResult> {
  const start = performance.now();
  const signal = input.signal;
  let fallbackCandidate: MaintenanceCandidate | undefined;
  const observations: Observations = { requests: 0, elapsedMs: 0, usage: unknownUsage(), accounting: null, omissions: [], droppedSlotIds: [] };
  try {
    cancelled(signal);
    // Validate JSON serializability before recursive freezing; host data must be plain snapshots.
    try { JSON.stringify({ ...input, signal: undefined }); }
    catch (cause) { throw new EngineError("INPUT", "Maintenance input is not JSON serializable", { cause }); }
    const { signal: _signal, ...data } = input;
    let frozen: typeof data;
    try { frozen = freezeCopy(data); }
    catch (cause) { throw new EngineError("INPUT", "Cannot freeze the plain maintenance snapshot", { cause }); }
    validateConfig(frozen.config);
    validateMemory(frozen.memory);
    requireThat(record(frozen.binding) && Object.values(frozen.binding).length === 3 && nonempty(frozen.binding.sessionId) && nonempty(frozen.binding.leafId) && nonempty(frozen.binding.generation), "INPUT", "Missing session/path/options binding");
    requireThat(record(frozen.fixed) && typeof frozen.fixed.systemPrompt === "string" && Array.isArray(frozen.fixed.tools), "INPUT", "Missing effective F projection");
    const toolNames = new Set<string>();
    for (const tool of frozen.fixed.tools) {
      requireThat(record(tool) && nonempty(tool.name) && !toolNames.has(tool.name) && typeof tool.description === "string" && record(tool.parameters), "INPUT", "Invalid/duplicate effective tool definition");
      toolNames.add(tool.name);
    }
    requireThat(record(frozen.policy) && nonempty(frozen.policy.builtin) && typeof frozen.policy.user === "string", "CONFIG", "Expected a loaded policy snapshot");
    requireThat(record(frozen.model) && nonempty(frozen.model.id) && nonempty(frozen.model.provider) && nonempty(frozen.model.api) && Array.isArray(frozen.model.input) && frozen.model.input.includes("text"), "UNSUPPORTED_INPUT", "Current model cannot accept text maintenance input");
    requireThat(!hasRawSamplingParams(frozen.model.samplingParams) && !hasRawSamplingParams(frozen.model.samplingParamsByThinkingLevel), "CONFIG", "Raw model samplingParams can override request/budget fields; use a model without raw payload overrides");
    let cuts = legalCuts(frozen.active);
    const activeIds = new Set(frozen.active.map(entry => entry.entryId));
    const eligibleKept = eligibleIds(frozen.eligibleKeptEntryIds, activeIds, "retained-boundary");
    if (eligibleKept) cuts = cuts.filter(cut => eligibleKept.has(frozen.active[cut]!.entryId));
    eligibleIds(frozen.eligibleUsageEntryIds, activeIds, "usage-anchor");
    const config = frozen.config;
    const disabled = config.toolResultCleanup === false;
    const savedCleanup = frozen.priorCleanup ?? [];
    const priorCleanup = disabled ? [] : savedCleanup;
    requireThat(frozen.model.input.includes("image") || !frozen.active.some(entry => entry.messages.some(hasImage)),
      "UNSUPPORTED_INPUT", "Current model does not accept native images; refusing silent removal");
    const fullSource = effectiveExtractionSource(frozen);
    const executionPlan = memoryPlan(frozen.fixed, frozen.model, config, frozen.memory.slots,
      historyPlanningEstimate(fullSource, frozen.model, config.imageTokens).tokens);
    const target = frozen.target;
    if (target) {
      requireThat(record(target) && record(target.model) && nonempty(target.model.id) && nonempty(target.model.provider) &&
        nonempty(target.model.api) && Array.isArray(target.model.input), "CONFIG", "Invalid target model");
      validateConfig(target.config);
      requireThat(config.extraction.toolResults === "full", "CONFIG", "Targeted compaction requires complete extraction sources");
      requireThat(target.model.input.includes("text"), "UNSUPPORTED_INPUT", "Target model cannot accept text");
    }
    const planningModel = target?.model ?? frozen.model, planningConfig = target?.config ?? config;
    const retentionPlan = target ? memoryPlan(frozen.fixed, planningModel, planningConfig, frozen.memory.slots,
      historyPlanningEstimate(fullSource, planningModel, planningConfig.imageTokens).tokens) : executionPlan;
    const { mainInputLimit, extractionInputLimit, effectiveTrigger, fixedTokens } = executionPlan;
    const { memoryLimit, memoryReserveTokens, organizingTarget, keepTarget } = retentionPlan;
    if (target) {
      observations.target = { provider: target.model.provider, modelId: target.model.id,
        inputLimit: mainAdmissionLimit(target.model, target.config.main), plannedInputLimit: retentionPlan.effectiveTrigger,
        growthReserve: target.config.growthTokens, estimatedInputTokens: null, fits: false };
      // No post-response recut. Reject a structurally impossible suffix before paying for extraction.
      cuts = targetCuts(frozen.active, cuts, priorCleanup, target, retentionPlan.fixedTokens, retentionPlan.effectiveTrigger);
      requireThat(cuts.length > 0, "CAPACITY", "No legal retained suffix fits the target projection and growth reserve");
    }
    const { cut } = chooseCut(frozen.active, cuts, retentionPlan.fixedTokens, memoryReserveTokens, keepTarget,
      retentionPlan.effectiveTrigger, planningConfig, planningModel, priorCleanup);
    const kept = frozen.active.slice(cut);
    const survivingCleanup = retainedToolResultCleanup(kept, priorCleanup);
    const parked = disabled && savedCleanup.length > 0 ? disabledToolResultCleanup(kept, savedCleanup) : {};
    const cleanupBasis = { active: frozen.active, initialMemory: frozen.memory, retainedEntries: kept, priorCleanup: survivingCleanup,
      extractionCleanup: priorCleanup, disabled, mechanicalWhenMemoryUnchanged: true };
    const finishCleanup = (result: ReturnType<typeof decideToolResultCleanup>) => ({
      ...result, applied: [...survivingCleanup, ...result.applied], ...parked,
    });
    if (!target) {
      fallbackCandidate = {
        memory: structuredClone(frozen.memory), summary: renderMemory(frozen.memory.slots),
        firstKeptEntryId: kept[0]!.entryId, kept: structuredClone(kept),
        retiredEntryIds: frozen.active.slice(0, cut).map(e => e.entryId),
        toolResultCleanup: finishCleanup(decideToolResultCleanup({
          ...cleanupBasis, finalMemory: frozen.memory, candidateScope: frozen.cleanupCandidateScope,
        })),
      };
    }
    const keptPlan = historyPlanningEstimate(survivingCleanup.length ? applyToolResultCleanup(kept, survivingCleanup) : kept, frozen.model, config.imageTokens);
    const beforePlan = mainPlanningEstimate(frozen.fixed, frozen.memory.slots, fullSource, frozen.model, config.imageTokens, config.main.extraInputTokens);
    const mainBeforeTokens = beforePlan.tokens;
    const mainBeforeVisibleTokens = beforePlan.visibleTokens;
    const extraction = planExtractionRequest(frozen, cut, organizingTarget, fullSource, extractionInputLimit);
    const { selectedSource, includeCleanupCandidates, fullExtractionTokens, fullFeedback: feedback } = extraction;
    const calibratedUndercountTokens = extraction.feedback.calibratedUndercountTokens;
    observations.omissions = extraction.omissions;
    // The trigger already uses provider tokens; shared main/extraction error cancels here.
    const triggerExtraUndercount = Math.max(0, feedback.maintenanceUndercountTokens - feedback.activeUndercountTokens);
    // Sustainable-trigger advice must never veto an executable current request.
    const normalExtractionAtTrigger = fullExtractionTokens + triggerExtraUndercount - mainBeforeVisibleTokens + effectiveTrigger;
    const outputPlan = extractionOutputPlan(frozen.model, config.extraction);
    const outputCapTokens = outputPlan.uncapped ? null : outputPlan.floor;
    observations.accounting = {
      estimator: "pi-heuristic", outputReserveTokens: outputPlan.floor, outputCapTokens, outputDesiredTokens: outputPlan.desired,
      normalHeadroomSufficient: normalExtractionAtTrigger <= extractionInputLimit,
      suggestedReserveTokens: Math.max(1, Math.ceil(frozen.model.contextWindow - extractionInputLimit + fullExtractionTokens + triggerExtraUndercount - mainBeforeVisibleTokens)),
      inputExceededPlan: false, outputExceededPlan: false,
      fixedTokens, mainBeforeTokens, mainInputLimit, extractionInputLimit,
      effectiveTrigger, memoryLimit, memoryReserveTokens, organizingTarget, memoryHardLimit: hardMemoryLimit(config), memoryTargetExceeded: false,
      keepTarget, keptTokens: keptPlan.tokens, planning: { before: beforePlan, kept: keptPlan, after: null },
      fullExtractionTokens, extractionTokens: extraction.extractionTokens,
      calibratedUndercountTokens, extractionPlanningTokens: extraction.extractionPlanningTokens,
      extractionUncertainties: calibratedUndercountTokens > 0 ? ["maintenance-usage-undercount"] : [],
      normalExtractionAtTrigger, mainAfterTokens: null, memoryTokens: null, growthTokens: null,
    };
    requireThat(!extraction.knownOverflow || config.extraction.toolResults !== "auto" || observations.omissions.length > 0,
      "CAPACITY", "Provider already rejected this source; the single tool-body reduction made no omissions. Change source or capacity before explicit maintenance");
    requireThat(observations.accounting.extractionPlanningTokens! <= extractionInputLimit, "CAPACITY", "Full extraction cannot fit; selected bounded handling is disabled or insufficient. No candidate is handed off");
    const resolved = resolveExtractionRequest(frozen, cap => extractionContext(frozen, cut, organizingTarget, selectedSource, observations.omissions, cap, includeCleanupCandidates), selectedSource, observations.omissions);
    const context = resolved.context;
    Object.assign(observations.accounting, { outputReserveTokens: resolved.outputTokens, outputCapTokens: resolved.outputCapTokens,
      outputDesiredTokens: resolved.outputDesiredTokens, outputLimitedBy: resolved.outputLimitedBy,
      extractionTokens: resolved.extractionTokens, extractionInputLimit: resolved.extractionInputLimit,
      calibratedUndercountTokens: resolved.calibratedUndercountTokens, extractionPlanningTokens: resolved.extractionPlanningTokens });
    const mode = observations.omissions.length > 0 ? "reduced" : "full";
    requireThat(!sameRejectedRequest(mode === "reduced" ? feedback.reduced : feedback.full, frozen.active, resolved), "CAPACITY",
      `Provider already rejected the same ${mode} maintenance source and effective limits; no request dispatched. Change source, reduction or capacity before explicit maintenance`);
    cancelled(signal);
    // Retry outside complete's single-use admission scope: every attempt gets a fresh ticket.
    const extractionComplete = retryMaintenanceComplete(request => {
      observations.requests++;
      return complete(request);
    });
    const response = await withCancellation(() => extractionComplete({ model: frozen.model, context: freezeCopy(context), outputTokens: resolved.outputTokens,
      ...(resolved.calibratedUndercountTokens > 0 ? { calibratedUndercountTokens: resolved.calibratedUndercountTokens } : {}), signal }), signal);
    const wireCap = record(response) ? maintenanceWireOutputCap(response) : undefined;
    if (wireCap !== undefined) observations.accounting.outputCapTokens = wireCap;
    if (record(response)) {
      observations.usage = observeUsage(response.usage);
      observations.stopReason = typeof response.stopReason === "string" ? response.stopReason : null;
    }
    cancelled(signal);
    requireThat(record(response) && response.role === "assistant", "RESPONSE", "Expected an assistant response");
    requireThat(response.model === frozen.model.id && response.provider === frozen.model.provider && response.api === frozen.model.api && (!response.responseModel || response.responseModel === frozen.model.id), "RESPONSE", "Maintenance response changed model/provider/API");
    const actualInputTokens = observations.usage.contextInput;
    if (actualInputTokens !== null && actualInputTokens > 0 && response.stopReason !== "aborted") {
      observations.maintenanceCalibration = { sourceEntryIds: frozen.active.map(entry => entry.entryId),
        estimatedInputTokens: resolved.extractionTokens, actualInputTokens,
        undercountTokens: Math.max(0, actualInputTokens - resolved.extractionTokens) };
    }
    // The SDK also recognizes usage/length overflow. Guard its usage reads at this untrusted seam;
    // cancelled responses and HTTP 429 must never become a capacity refusal.
    const usableOverflowResponse = response.stopReason === "error" || record(response.usage) &&
      integer(response.usage.input) && integer(response.usage.cacheRead) && integer(response.usage.output);
    const throttled = typeof response.errorMessage === "string" && rateLimited(response.errorMessage);
    if (response.stopReason !== "aborted" && !throttled && usableOverflowResponse && isContextOverflow(response as unknown as AssistantMessage, frozen.model.contextWindow)) {
      observations.providerOverflow = { provider: frozen.model.provider, api: frozen.model.api, modelId: frozen.model.id, mode,
        sourceEntryIds: frozen.active.map(entry => entry.entryId), estimatedInputTokens: resolved.extractionTokens,
        extractionInputLimit: resolved.extractionInputLimit, outputReserveTokens: resolved.outputTokens,
        reportedInputTokens: observations.usage.contextInput, errorMessage: typeof response.errorMessage === "string" ? response.errorMessage : undefined };
    }
    const responseError = typeof response.errorMessage === "string" && response.errorMessage ? `: ${response.errorMessage}` : "";
    const usage = observations.usage;
    observations.accounting.inputExceededPlan = usage.contextInput !== null && usage.contextInput > resolved.extractionInputLimit;
    observations.accounting.outputExceededPlan = usage.output !== null && usage.output > resolved.outputTokens;
    // Catalog-window occupancy is observational; only explicit/native limits veto handoff.
    validateExtractionResponseCapacity(frozen, wireCap === undefined ? resolved : { ...resolved, outputCapTokens: wireCap }, usage);
    requireThat(response.stopReason === "stop" && response.endTurn !== false && !response.deferred && !response.errorMessage, "RESPONSE",
      `Non-complete maintenance response: ${observations.stopReason ?? "unknown"}${responseError}`);
    requireThat(Array.isArray(response.content) && response.content.every(b => record(b) && ((b.type === "text" && typeof b.text === "string") || (b.type === "thinking" && typeof b.thinking === "string"))), "RESPONSE", "Unexpected maintenance content or tool call; tools are never executed");
    const text = response.content.filter(b => b.type === "text").map(b => b.text).join("");
    let patch: unknown;
    try { patch = JSON.parse(text); }
    catch (cause) { throw new EngineError("RESPONSE", "Maintenance response is not one complete JSON object", { cause }); }
    const applied = applyPatch(frozen.memory, patch, { targetTokens: organizingTarget, ...(config.memory.hardMaxTokens === undefined ? {} : { hardMaxTokens: config.memory.hardMaxTokens }) }, slots => memoryTokens(slots, config.imageTokens));
    observations.droppedSlotIds = applied.droppedSlotIds;
    observations.required = applied.required;
    const cleanupResult = finishCleanup(decideToolResultCleanup({
      ...cleanupBasis,
      candidateScope: includeCleanupCandidates ? frozen.cleanupCandidateScope : [],
      finalMemory: applied.memory,
      keyToSlotMap: applied.keyToSlotMap,
      retainedKeys: applied.retainedKeys,
      semanticEdits: applied.patch.toolResultEdits,
      omissions: observations.omissions,
    }));
    observations.toolResultCleanup = cleanupResult;

    const effectiveKept = applyToolResultCleanup(kept, cleanupResult.applied);
    const afterPlan = mainPlanningEstimate(frozen.fixed, applied.memory.slots, effectiveKept, frozen.model, config.imageTokens, config.main.extraInputTokens);
    observations.accounting.planning!.after = afterPlan;
    const mainAfterTokens = afterPlan.tokens;
    const growth = effectiveTrigger - mainAfterTokens;
    observations.accounting.mainAfterTokens = mainAfterTokens;
    observations.accounting.memoryTokens = memoryTokens(applied.memory.slots, config.imageTokens);
    observations.accounting.memoryTargetExceeded = observations.accounting.memoryTokens > organizingTarget;
    observations.accounting.growthTokens = growth;
    if (target && observations.target) {
      const estimate = mainPlanningEstimate(frozen.fixed, applied.memory.slots, effectiveKept, target.model,
        target.config.imageTokens, target.config.main.extraInputTokens).tokens;
      observations.target.estimatedInputTokens = estimate;
      observations.target.fits = estimate + target.config.growthTokens <= retentionPlan.effectiveTrigger;
      requireThat(observations.target.fits, "CAPACITY", `Target projection ${estimate} plus growth reserve ${target.config.growthTokens} exceeds target planning limit ${retentionPlan.effectiveTrigger}; no checkpoint handed off`);
    }
    // Historical F is not the next main request's loadout. The native provider
    // admission gates the actual continuation Context and lets Pi recover overflow.
    // Ordinary maintenance does not discard a valid M on this forecast.
    // The explicit target transaction above additionally requires its requested projection to fit.
    cancelled(signal);
    observations.elapsedMs = performance.now() - start;
    return { ok: true, binding: frozen.binding, candidate: {
      memory: applied.memory, summary: renderMemory(applied.memory.slots), firstKeptEntryId: kept[0]!.entryId,
      kept, retiredEntryIds: frozen.active.slice(0, cut).map(e => e.entryId),
      toolResultCleanup: cleanupResult,
    }, observations };
  } catch (cause) {
    observations.elapsedMs = performance.now() - start;
    const req = cause instanceof EngineError ? (cause as unknown as { required?: RequiredObservation }).required : undefined;
    if (req !== undefined) {
      observations.required = req;
    } else if (observations.required) {
      observations.required.failed = true;
      observations.required.retainedSlotIds = [];
    }
    const error = cause instanceof EngineError ? cause : new EngineError("MODEL", `Maintenance failed before candidate handoff${cause instanceof Error ? `: ${cause.message}` : ""}`, { cause });
    return { ok: false, code: signal.aborted ? "CANCELLED" : error.code, message: error.message, observations, cause,
      ...(!signal.aborted && error.code === "RESPONSE" && !observations.providerOverflow && !["error", "aborted"].includes(observations.stopReason ?? "") && fallbackCandidate
        ? { fallbackCandidate } : {}) };
  }
}

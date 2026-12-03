import { getSystemMessageText, normalizeContext, type Api, type Context, type ImageContent, type Message, type Model, type SystemMessage, type TextContent, type TranscriptContext, type Usage } from "@earendil-works/pi-ai";
import type { ActiveEntry, EngineConfig, FixedContext, MaintenanceInput, PlanningEstimate, RequestBudget, Slot, UsageObservation, MechanicalFallbackInfo, ToolResultDecision } from "./types.js";
import { applyToolResultCleanup } from "./cleanup.js";
import { memoryMessage } from "./memory.js";
import { integer, record, requireThat } from "./validation.js";

// Pi 1.4/1.5 planning semantics, kept local because the extension loader only
// supplies public Pi entry points, not pi-ai/utils subpaths.
const CHARS_PER_TOKEN = 3.5;
const ESTIMATED_IMAGE_CHARS = 4800;

export function calculateContextTokens(usage: Usage): number {
  return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}
function safeJsonStringify(value: unknown): string {
  try { return JSON.stringify(value) ?? "undefined"; }
  catch { return "[unserializable]"; }
}
/** Pi's planning heuristic, NOT a tokenizer or a hard upper bound. */
export function textTokens(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}
export function estimateTextAndImageContentTokens(content: string | Array<TextContent | ImageContent>): number {
  const chars = typeof content === "string" ? content.length
    : content.reduce((sum, block) => sum + (block.type === "text" ? block.text.length : ESTIMATED_IMAGE_CHARS), 0);
  return Math.ceil(chars / CHARS_PER_TOKEN);
}
function estimateToolsTokens(tools: SystemMessage["toolsAdded"] | SystemMessage["toolsRemoved"]): number {
  return !tools || tools.length === 0 ? 0 : textTokens(safeJsonStringify(tools));
}
function estimateMessageTokens(message: Message): number {
  if (message.role === "system") {
    return textTokens(getSystemMessageText(message)) + estimateToolsTokens(message.toolsAdded) + estimateToolsTokens(message.toolsRemoved);
  }
  if (message.role === "user" || message.role === "toolResult") return estimateTextAndImageContentTokens(message.content);
  let chars = 0;
  for (const block of message.content) {
    if (block.type === "text") chars += block.text.length;
    else if (block.type === "thinking") chars += block.thinking.length;
    else chars += block.name.length + safeJsonStringify(block.arguments).length;
  }
  return Math.ceil(chars / CHARS_PER_TOKEN);
}
interface ContextUsageEstimate {
  tokens: number;
  usageTokens: number;
  trailingTokens: number;
  lastUsageIndex: number | null;
}
export function estimateContextTokens(context: TranscriptContext | readonly Message[]): ContextUsageEstimate {
  const messages = "messages" in context ? context.messages : context;
  let latestPrefixTimestamp = Number.NEGATIVE_INFINITY;
  let usageInfo: { usage: Usage; index: number } | undefined;
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    if (message.role === "assistant" && message.timestamp >= latestPrefixTimestamp &&
        message.stopReason !== "aborted" && message.stopReason !== "error" && calculateContextTokens(message.usage) > 0) {
      usageInfo = { usage: message.usage, index: i };
    }
    latestPrefixTimestamp = Math.max(latestPrefixTimestamp, message.timestamp);
  }
  if (usageInfo) {
    const usageTokens = calculateContextTokens(usageInfo.usage);
    let trailingTokens = 0;
    for (let i = usageInfo.index + 1; i < messages.length; i++) trailingTokens += estimateMessageTokens(messages[i]!);
    return { tokens: usageTokens + trailingTokens, usageTokens, trailingTokens, lastUsageIndex: usageInfo.index };
  }
  const tokens = messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0);
  return { tokens, usageTokens: 0, trailingTokens: tokens, lastUsageIndex: null };
}

export { textTokens as estimateTextTokens };

export function isSystemMessage(message: unknown): message is SystemMessage {
  return typeof message === "object" && message !== null && (message as { role?: unknown }).role === "system";
}

/** Pi's per-image planning heuristic; bytes/dimensions are not tokenizer inputs here. */
export function imageTokenEstimate(override?: number): number {
  requireThat(override === undefined || integer(override, 1), "CONFIG", "imageTokens must be a positive per-image estimate");
  return override ?? estimateTextAndImageContentTokens([{ type: "image", data: "", mimeType: "image/png" }]);
}

function messageTokenParts(message: Message, imageTokens?: number): { framing: number; content: number } {
  if (message.role === "system") {
    let content = textTokens(getSystemMessageText(message));
    if (message.toolsAdded?.length) content += textTokens(JSON.stringify(message.toolsAdded));
    if (message.toolsRemoved?.length) content += textTokens(JSON.stringify(message.toolsRemoved));
    return { framing: 0, content };
  }
  let framing = 32 + textTokens(message.role), content = 0;
  if (message.role === "toolResult") framing += textTokens(message.toolCallId) + textTokens(message.toolName) + 8;
  if (typeof message.content === "string") return { framing, content: textTokens(message.content) };
  for (const block of message.content) {
    framing += 16;
    switch (block.type) {
      case "text": content += textTokens(block.text); break;
      case "thinking": content += textTokens(block.thinking); break;
      case "toolCall": content += textTokens(block.id) + textTokens(block.name) + textTokens(JSON.stringify(block.arguments)); break;
      case "image": content += imageTokenEstimate(imageTokens); break;
    }
  }
  return { framing, content };
}
export function hasNativeImage(message: Message): boolean {
  return typeof message.content !== "string" && message.content.some(block => block.type === "image");
}
export function messageTokens(message: Message, imageTokens?: number): number {
  const { framing, content } = messageTokenParts(message, imageTokens);
  return framing + content;
}

/** Retention/forecast ONLY. Generated output is a proxy, not replay occupancy.
 * Do not use this estimate for hard admission or in place of a bound receipt. */
export function messagePlanningEstimate(message: Message, model: Model<Api>, imageTokens?: number, outputUsageUnavailable = false): PlanningEstimate {
  const { framing, content } = messageTokenParts(message, imageTokens);
  const visibleTokens = framing + content;
  const result: PlanningEstimate = { tokens: visibleTokens, visibleTokens, additionalTokens: 0, basis: "visible-heuristic", partial: false, uncertainties: [] };
  if (message.role !== "assistant" || message.provider !== model.provider || message.api !== model.api || message.model !== model.id ||
      ["error", "aborted"].includes(message.stopReason) || !["openai-responses", "openai-codex-responses", "azure-openai-responses"].includes(model.api)) return result;
  const signed = message.content.flatMap(block => block.type === "thinking" && block.thinkingSignature ? [block.thinkingSignature] : []);
  if (!signed.length) return result;
  if (message.content.some(block => block.type === "thinking" && !block.thinkingSignature)) {
    result.partial = true;
    result.uncertainties.push("replay-mapping-unknown");
    return result;
  }
  let encrypted = 0;
  for (const signature of signed) {
    try {
      const item: unknown = JSON.parse(signature);
      if (!record(item) || item.type !== "reasoning" || !nonemptyEncrypted(item.encrypted_content)) throw new Error("Unknown replay mapping");
      encrypted++;
    } catch {
      result.uncertainties.push("replay-mapping-unknown");
      result.partial = true;
      return result;
    }
  }
  if (!encrypted) return result;
  result.partial = true;
  result.uncertainties.push("replay-mode-unknown");
  if (outputUsageUnavailable) {
    result.uncertainties.push("replay-mapping-unknown");
    return result;
  }
  const usage: unknown = message.usage;
  // Pi normalizes absent output to zero; zero cannot establish opaque occupancy.
  if (!record(usage) || !integer(usage.output, 1) ||
      (usage.reasoning !== undefined && (!integer(usage.reasoning) || usage.reasoning > usage.output))) {
    result.uncertainties.push("usage-unavailable");
    return result;
  }
  result.basis = "response-output-proxy";
  result.tokens = framing + Math.max(content, usage.output);
  result.additionalTokens = result.tokens - visibleTokens;
  return result;
}
function nonemptyEncrypted(value: unknown): value is string { return typeof value === "string" && value.length > 0; }
function combinePlanning(estimates: PlanningEstimate[], overhead = 0): PlanningEstimate {
  const uncertainties = [...new Set(estimates.flatMap(estimate => estimate.uncertainties))];
  return {
    tokens: overhead + estimates.reduce((n, e) => n + e.tokens, 0),
    visibleTokens: overhead + estimates.reduce((n, e) => n + e.visibleTokens, 0),
    additionalTokens: estimates.reduce((n, e) => n + e.additionalTokens, 0),
    basis: estimates.some(e => e.basis === "response-output-proxy") ? "response-output-proxy" : "visible-heuristic",
    partial: estimates.some(e => e.partial), uncertainties,
  };
}
export function historyPlanningEstimate(active: readonly ActiveEntry[], model: Model<Api>, imageTokens?: number): PlanningEstimate {
  return combinePlanning(active.flatMap(entry => entry.messages.map(message => messagePlanningEstimate(message, model, imageTokens, entry.outputUsageUnavailable))));
}
export function mainPlanningEstimate(fixed: FixedContext, slots: Slot[], active: readonly ActiveEntry[], model: Model<Api>, imageTokens?: number, extraInputTokens = 0, fallback?: MechanicalFallbackInfo): PlanningEstimate {
  const result = combinePlanning([historyPlanningEstimate(active, model, imageTokens)], requestTokens(mainContext(fixed, slots, [], fallback), imageTokens) + extraInputTokens);
  if (fixed.toolState === "partial") {
    result.partial = true;
    result.uncertainties.push("fixed-context-partial");
  }
  return result;
}
export function requestTokens(context: Context, imageTokens?: number): number {
  const normalized = normalizeContext(context);
  return 64 + normalized.messages.reduce((sum, m) => sum + messageTokens(m, imageTokens), 0);
}
export function usableAssistantUsageTokens(message: unknown): number | undefined {
  if (!record(message) || message.role !== "assistant") return;
  if (message.stopReason === "aborted" || message.stopReason === "error") return;
  const usage = message.usage;
  if (!record(usage) || ![usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.totalTokens].every(n => integer(n))) return;
  // Input includes both cache fields; reasoning is already part of output.
  // An inconsistent reported total must not replace the component sum.
  const tokens = (usage.input as number) + (usage.output as number) + (usage.cacheRead as number) + (usage.cacheWrite as number);
  return integer(tokens, 1) ? tokens : undefined;
}
export function mainContext(fixed: FixedContext, slots: Slot[], active: ActiveEntry[], fallback?: MechanicalFallbackInfo): Context {
  const r = active.flatMap(e => e.messages);
  return { ...fixed, messages: slots.length > 0 || fallback !== undefined ? [...r, memoryMessage(slots, fallback)] : [...r] };
}
export function memoryTarget(config: { memory?: { targetTokens?: number } }): number { return config.memory?.targetTokens ?? 8192; }
export function hardMemoryLimit(config: { memory?: { hardMaxTokens?: number } }): number | null { return config.memory?.hardMaxTokens ?? null; }
export function memoryTokens(slots: Slot[], imageTokens?: number, fallback?: MechanicalFallbackInfo): number {
  if (slots.length === 0 && !fallback) return 0;
  return messageTokens(memoryMessage(slots, fallback), imageTokens);
}
/** Minimum positive output accepted by the native serializer. */
export function outputFloor(model: Pick<Model<Api>, "api">): number {
  return ["openai-responses", "openai-codex-responses", "azure-openai-responses"].includes(model.api) ? 16 : 1;
}

/** Declarative serializer opt-out. Host-version and auth-dependent omissions
 * must be determined from the native pre-hook payload, not billing metadata. */
export function omitsSerializedOutputCap(model: Model<Api>): boolean {
  return (model.api === "openai-codex-responses" || model.api === "openai-responses") &&
    model.compat !== undefined && "supportsMaxOutputTokens" in model.compat && model.compat.supportsMaxOutputTokens === false;
}
/** Shared F/M planning numbers for maintenance and manual M edits. */
export function memoryPlan(fixed: FixedContext, model: Model<Api>, config: EngineConfig, currentSlots: Slot[] = [], currentHistoryTokens = Infinity,
  extraction?: MaintenanceInput["extraction"]) {
  const mainInputLimit = inputLimit(model, config.main);
  const execution = extraction ?? { model, budget: config.extraction };
  const extractionInputLimit = inputLimit(execution.model, extractionOutputPlan(execution.model, execution.budget).budget);
  const effectiveTrigger = Math.min(config.triggerTokens, mainInputLimit);
  const fixedTokens = requestTokens(mainContext(fixed, [], []), config.imageTokens) + config.main.extraInputTokens;
  const available = effectiveTrigger - fixedTokens;
  // Historical F is semantic evidence, not an upper bound for the next main loadout.
  // These are advisory placement numbers; request admission measures actual Context.
  const memoryLimit = Math.floor(Math.min(config.memory.fraction * Math.max(0, available), config.memory.maxTokens ?? Infinity, memoryTarget(config)));
  const memoryReserveTokens = Math.max(memoryLimit, memoryTokens(currentSlots, config.imageTokens));
  const organizingTarget = Math.floor(Math.min(Math.max(0, available - config.growthTokens), config.memory.maxTokens ?? Infinity, memoryTarget(config)));
  const historyBase = Math.min(currentHistoryTokens, Math.max(0, available - memoryReserveTokens));
  const fractionalKeep = Math.floor(config.keepRecentFraction * historyBase);
  const maxFeasibleKeep = Math.max(0, available - memoryReserveTokens - config.growthTokens);
  const proportionalTarget = config.keepRecentTokens !== undefined
    ? Math.max(fractionalKeep, Math.min(config.keepRecentTokens, maxFeasibleKeep))
    : fractionalKeep;
  const keepTarget = Math.min(proportionalTarget, config.keepRecentTargetTokens ?? Infinity, maxFeasibleKeep);
  return { mainInputLimit, extractionInputLimit, effectiveTrigger, fixedTokens, available, memoryLimit, memoryReserveTokens, organizingTarget, historyBase, keepTarget };
}
export function extractionOutputPlan(model: Model<Api>, extraction: EngineConfig["extraction"]) {
  const capacity = Math.min(model.maxTokens, extraction.outputLimit ?? model.maxTokens);
  const uncapped = extraction.outputUncapped === true || omitsSerializedOutputCap(model);
  const automatic = extraction.outputAuto === true && !uncapped;
  const floor = automatic ? Math.min(8192, capacity) : extraction.outputTokens;
  const desired = automatic ? Math.min(32768, capacity) : extraction.outputTokens;
  return { budget: { ...extraction, outputTokens: floor }, floor, desired, capacity, automatic, uncapped };
}
export function inputLimit(model: Model<Api>, budget: RequestBudget): number {
  requireThat(integer(model.contextWindow, 1) && integer(model.maxTokens, 1), "CONFIG", "Invalid effective model capacity");
  requireThat(budget.outputTokens <= Math.min(model.maxTokens, budget.outputLimit ?? model.maxTokens), "CONFIG", "Configured total output (including thinking) exceeds model/provider output capacity");
  const floor = outputFloor(model);
  const reserve = budget.nativeOutputReserve ?? budget.outputTokens;
  requireThat(integer(reserve, floor) && reserve <= budget.outputTokens, "CONFIG", `Output planning reserve must be at least ${floor} and within the output ceiling`);
  const limit = Math.min(model.contextWindow - reserve, budget.inputLimit ?? model.contextWindow) - budget.safetyTokens;
  if (budget.inputLimit !== undefined) requireThat(limit > 0, "CAPACITY", "Output and safety reserves leave no configured input capacity");
  // An infeasible plan is not a main-request rejection. Extraction still
  // measures the actual request against this plan before dispatch.
  return Math.max(0, limit);
}
/** Main comparison boundary, distinct from the memory/retention planning target.
 * This number alone grants no hard-rejection authority: admission enforces it only
 * with an explicit input limit. Native output sizing/overflow stays Pi-owned. */
export function mainAdmissionLimit(model: Model<Api>, budget: RequestBudget): number {
  const planned = inputLimit(model, budget); // Validate the shared budget contract.
  if (budget.nativeOutputReserve === undefined && (planned > 0 || budget.inputLimit !== undefined)) return planned;
  const limit = Math.min(model.contextWindow - outputFloor(model), budget.inputLimit ?? model.contextWindow);
  if (budget.inputLimit !== undefined) requireThat(limit > 0, "CAPACITY", "Model output floor leaves no main input capacity");
  return Math.max(0, limit);
}
export interface TriggerHeadroom {
  effectiveTrigger: number;
  overheadTokens: number;
  extractionInputLimit: number;
  normalExtractionAtTrigger: number;
  normalHeadroomSufficient: boolean;
  suggestedReserveTokens?: number;
}

export function evaluateTriggerHeadroom(effectiveTrigger: number, overheadTokens: number, extractionInputLimit: number,
  main?: { model: Model<Api>; config: EngineConfig; fixedTokens: number; currentMemoryTokens: number }): TriggerHeadroom {
  const projectedInput = (trigger: number) => overheadTokens + trigger;
  const fits = (trigger: number) => projectedInput(trigger) <= extractionInputLimit;
  const result = { effectiveTrigger, overheadTokens, extractionInputLimit, normalExtractionAtTrigger: projectedInput(effectiveTrigger),
    normalHeadroomSufficient: fits(effectiveTrigger) };
  if (result.normalHeadroomSufficient || !main) return result;

  const { model, config, fixedTokens, currentMemoryTokens } = main;
  const window = model.contextWindow;
  const latestTrigger = extractionInputLimit - overheadTokens;
  const budget = config.main;
  // Either Pi's raw trigger or Role A's input plan can bind first. Native
  // output reserve follows Pi's setting up to the model's output ceiling.
  const reserveBudget = (reserve: number) => budget.nativeOutputReserve === undefined ? budget
    : { ...budget, nativeOutputReserve: Math.min(budget.outputTokens, Math.max(outputFloor(model), reserve)) };
  const triggerAt = (reserve: number) => Math.min(window - reserve, inputLimit(model, reserveBudget(reserve)));
  try {
    const nativeReserve = Math.ceil(window - budget.safetyTokens - latestTrigger);
    const proposedReserve = fits(triggerAt(1)) ? 1 : Math.max(1, Math.min(Math.ceil(window - latestTrigger),
      budget.nativeOutputReserve !== undefined && nativeReserve <= budget.outputTokens ? nativeReserve : Infinity));
    if (window - proposedReserve <= Math.max(0, config.hostKeepRecentTokens ?? 0)) return result;
    const minimumMainTrigger = fixedTokens + Math.max(currentMemoryTokens, hardMemoryLimit(config) ?? 0) + config.growthTokens;
    const trigger = triggerAt(proposedReserve);
    if (trigger > minimumMainTrigger && fits(trigger)) return { ...result, suggestedReserveTokens: proposedReserve };
  } catch { /* A reserve that leaves an invalid Role A budget is not viable. */ }
  return result;
}

export function isNarrowRunway(growthTokens: number | null | undefined, effectiveTrigger: number): boolean {
  return growthTokens !== null && growthTokens !== undefined && growthTokens < 0.35 * effectiveTrigger;
}

export const retentionRounding = "nearest-feasible" as const;
export function chooseCut(active: ActiveEntry[], cuts: number[], fixedTokens: number, memoryLimit: number, keepTarget: number, trigger: number, config: EngineConfig, model?: Model<Api>, priorCleanup: ToolResultDecision[] = []): { cut: number; keptTokens: number } {
  const sizes = active.map(e => model ? historyPlanningEstimate([e], model, config.imageTokens).tokens : e.messages.reduce((sum, m) => sum + messageTokens(m, config.imageTokens), 0));
  const suffix: number[] = new Array(sizes.length + 1).fill(0);
  for (let i = sizes.length - 1; i >= 0; i--) suffix[i] = suffix[i + 1]! + sizes[i]!;
  // Measure each saved replacement once. Do not clone every raw suffix per cut.
  const indices = new Map(active.map((entry, index) => [entry.entryId, index]));
  const savings = priorCleanup.flatMap(decision => {
    const index = indices.get(decision.entryId);
    if (index === undefined) return [];
    const cleaned = applyToolResultCleanup([active[index]!], [decision]);
    const tokens = model ? historyPlanningEstimate(cleaned, model, config.imageTokens).tokens
      : cleaned[0]!.messages.reduce((n, message) => n + messageTokens(message, config.imageTokens), 0);
    const through = Math.min(index, ...(decision.sourceRefs ?? []).map(ref => indices.get(ref.entryId) ?? -1));
    return [{ through, tokens: sizes[index]! - tokens }];
  });
  const atCut = (cut: number) => ({ cut, keptTokens: suffix[cut]! - savings.reduce((sum, saved) =>
    sum + (saved.through >= cut ? saved.tokens : 0), 0) });
  const feasible = cuts.map(atCut).filter(c => fixedTokens + memoryLimit + c.keptTokens + config.growthTokens <= trigger);
  // A stale historical F cannot veto an otherwise valid maintenance extraction.
  // The complete extraction is measured separately before transport; main admission
  // measures the next real provider Context after Pi applies its tool loadout.
  const lastUserIndex = active.findLastIndex(entry => entry.sourceRole === "user" || entry.messages.some(message => message.role === "user"));
  const assistantStop = (entry: ActiveEntry): boolean => entry.messages.some(message =>
    message.role === "assistant" && message.stopReason === "stop" &&
      (!Array.isArray(message.content) || !message.content.some(block => block.type === "toolCall")));
  const turnUnfinished = lastUserIndex > 0 && !active.slice(lastUserIndex + 1).some(assistantStop);
  const alignedFeasible = turnUnfinished && atCut(lastUserIndex).keptTokens <= keepTarget ? feasible.filter(candidate => candidate.cut <= lastUserIndex) : [];
  const prevCompletedIndex = turnUnfinished ? active.slice(0, lastUserIndex).findLastIndex(assistantStop) : -1;
  // A small preceding completed response may accompany an in-target current turn.
  const completedFeasible = prevCompletedIndex > 0 &&
    atCut(prevCompletedIndex).keptTokens - atCut(lastUserIndex).keptTokens <= memoryLimit
    ? alignedFeasible.filter(candidate => candidate.cut <= prevCompletedIndex) : [];
  const activeFeasible = completedFeasible.length ? completedFeasible : alignedFeasible.length ? alignedFeasible : feasible;
  const candidates = activeFeasible.length ? activeFeasible : cuts.map(atCut);
  requireThat(candidates.length > 0, "CAPACITY", "No legal nonempty B/K boundary");
  // Expiring source-dependent cleanup can make suffix costs non-monotone.
  if (priorCleanup.length) return candidates.reduce((best, candidate) => {
    const distance = Math.abs(candidate.keptTokens - keepTarget), previous = Math.abs(best.keptTokens - keepTarget);
    return distance < previous || distance === previous && candidate.keptTokens > best.keptTokens ? candidate : best;
  });
  const lowerIndex = candidates.findIndex(c => c.keptTokens <= keepTarget);
  if (lowerIndex < 0) return candidates[candidates.length - 1]!;
  const lower = candidates[lowerIndex]!;
  const upper = candidates[lowerIndex - 1];
  // Only round upward within the feasible growth budget. Ties preserve more original history.
  return activeFeasible.length && upper && upper.keptTokens - keepTarget <= keepTarget - lower.keptTokens ? upper : lower;
}
export function unknownUsage(): UsageObservation {
  return { input: null, cacheRead: null, cacheWrite: null, contextInput: null, output: null, reasoning: null, totalTokens: null, cost: null };
}
/** Pi input excludes cache reads/writes; reasoning is a SUBSET of output. */
export function observeUsage(value: unknown): UsageObservation {
  if (!record(value)) return unknownUsage();
  const count = (v: unknown): number | null => integer(v) ? v : null;
  const input = count(value.input), cacheRead = count(value.cacheRead), cacheWrite = count(value.cacheWrite);
  const output = count(value.output), reasoning = count(value.reasoning), totalTokens = count(value.totalTokens);
  // Pi initializes usage to zeros even when the provider reports nothing.
  if ([input, cacheRead, cacheWrite, output, totalTokens].every(n => n === null || n === 0)) return unknownUsage();
  const contextInput = input === null || cacheRead === null || cacheWrite === null ? null : input + cacheRead + cacheWrite;
  const cost = record(value.cost) && typeof value.cost.total === "number" && Number.isFinite(value.cost.total) && value.cost.total >= 0 ? value.cost.total : null;
  return { input, cacheRead, cacheWrite, contextInput, output, reasoning, totalTokens, cost };
}

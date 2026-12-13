import type { Api, Model } from "@earendil-works/pi-ai";
import { VERSION, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { extractionOutputPlan, inputLimit } from "../engine/accounting.js";
import { evaluateTriggerHeadroom, isNarrowRunway, type PlanningEstimate } from "../engine/index.js";
import { extractionBudget, resolveExtractionModel, resolveExtractionSelection, type ExtractionSelection, type NuncConfig } from "../pi/config.js";
import type { ContextLayout, ContextView, CurrentContext, LastMainContext, LastMaintenanceContext } from "../pi/context.js";

export type FooterTone = "dim" | "accent" | "warning" | "error";
export interface CompactFooterInput {
  fallback?: boolean;
  unavailable: boolean;
  occupied: boolean;
  unconfirmed: boolean;
  warning: boolean;
  capacityAdvisory?: boolean;
  slotCount: number;
  budget: { tokens: number; limit: number | null; unknown: boolean };
}
export interface DiagnosticNote { level: "warning" | "error" | "info"; message: string }

export const COMMAND_USAGE = "Usage: /nunc [details | model [<provider/model-id[:thinking]> | session[:thinking] | default] | compact-for <provider/model-id> | flush [<instructions>]]";
export const UNLOAD_LIMIT = "Manual edits not yet absorbed by the next native compaction need a current Nunc to interpret; unload or older Nunc still reads the last native summary.";
export const DIAGNOSTIC_LIMIT = 20;

const COMPLETIONS = [
  { value: "details", label: "details", description: "Complete memory, budget, maintenance, and diagnostic report" },
  { value: "model", label: "model", description: "Inspect or change the maintenance execution model for this session" },
  { value: "compact-for", label: "compact-for", description: "Compact for a target model without switching the session model" },
  { value: "flush", label: "flush", description: "Consolidate memory and retire all active conversation history" },
] as const;

type Completion = { value: string; label: string; description: string };
type ModelCompletions = {
  ctx: Pick<ExtensionContext, "model" | "thinkingLevel" | "modelRegistry">;
  config: NuncConfig;
  current?: ExtractionSelection;
  /** Role A effective trigger minus its configured extra input tokens. */
  staticTriggerBaseline?: number;
  extraExtractionInputTokens?: number;
};

function modelCompletions(query: string, catalog: Model<Api>[], options?: ModelCompletions): Completion[] {
  const { config = {}, ctx, current, staticTriggerBaseline, extraExtractionInputTokens } = options ?? {};
  const order = new Set(config.models);
  if (config.model !== undefined) order.add(config.model);
  order.add("session").add("default");
  const matches = (selector: string, model?: Model<Api>) => selector.toLowerCase().includes(query) || model?.name.toLowerCase().includes(query) === true;
  if (!config.models?.length) {
    const physical = catalog.filter(model => model.api !== "pi-virtual");
    let authenticated: Model<Api>[] = [];
    try { if (ctx) authenticated = physical.filter(model => ctx.modelRegistry.hasConfiguredAuth(model)); } catch { /* Use the physical catalog. */ }
    const fallback = (authenticated.length ? authenticated : physical)
      .filter(model => !order.has(modelLabel(model)) && matches(modelLabel(model), model))
      .sort((a, b) => modelLabel(a).localeCompare(modelLabel(b))).slice(0, 50);
    for (const model of fallback) order.add(modelLabel(model));
  }
  const resolution = { model: ctx?.model, modelRegistry: { getAll: () => catalog } };
  return [...order].flatMap(selector => {
    if (selector === "default") return matches(selector) ? [{ value: "model default", label: selector,
      description: current?.source === "default" ? "Clear session override · current" : "Clear session override" }] : [];
    let model: Model<Api> | undefined;
    let isCurrent = current?.selector === selector;
    try { model = resolveExtractionModel(config, resolution, selector); } catch { /* Keep unavailable presets visible. */ }
    if (!matches(selector, model)) return [];
    if (ctx && model && current && modelLabel(model) === modelLabel(current.model) && !isCurrent) {
      const thinkingLevel = ctx.thinkingLevel;
      try { isCurrent = resolveExtractionSelection(config, { ...resolution, ...(thinkingLevel === undefined ? {} : { thinkingLevel }) }, selector).thinking === current.thinking; } catch { /* Not an effective selection. */ }
    }
    const base = selector.includes("/") ? model && modelLabel(model) : "session";
    const thinking = base && selector !== base ? selector.slice(base.length) : undefined;
    let belowTrigger = false;
    if (model && staticTriggerBaseline !== undefined) {
      try {
        const budget = extractionBudget(config, model);
        belowTrigger = !evaluateTriggerHeadroom(staticTriggerBaseline, extraExtractionInputTokens ?? budget.extraInputTokens,
          inputLimit(model, extractionOutputPlan(model, budget).budget)).normalHeadroomSufficient;
      } catch { /* Unknown headroom does not suppress the suggestion. */ }
    }
    return [{ value: `model ${selector}`, label: selector, description: [
      belowTrigger ? "below trigger" : undefined,
      model ? `${model.name} · ${thousands(model.contextWindow)} context` : selector === "session" ? "Use the session model" : "Unavailable model",
      thinking, isCurrent ? "current" : undefined,
    ].filter(Boolean).join(" · ") }];
  });
}

export function commandCompletions(prefix: string, models: Model<Api>[] = [], options?: ModelCompletions): Completion[] | null {
  const trimmed = prefix.trimStart();
  if (/^flush\s/i.test(trimmed)) return null;
  const model = /^model\s+(.*)$/i.exec(trimmed);
  if (model) {
    const hits = modelCompletions(model[1]!.trim().toLowerCase(), models, options);
    return hits.length ? hits : null;
  }
  const target = /^compact-for\s+(\S*)$/.exec(trimmed);
  if (target) {
    const query = target[1]!.toLowerCase();
    const hits = models.filter(m => `${modelLabel(m)} ${m.name}`.toLowerCase().includes(query))
      .sort((a, b) => modelLabel(a).localeCompare(modelLabel(b)))
      .slice(0, 50).map(m => ({ value: `compact-for ${modelLabel(m)}`, label: modelLabel(m),
        description: `${m.name} · ${thousands(m.contextWindow)} context · target only` }));
    return hits.length ? hits : null;
  }
  const hits = COMPLETIONS.filter(item => item.value.startsWith(trimmed.toLowerCase()));
  return hits.length ? hits.map(item => ({ ...item })) : null;
}

export function compactFooter(input: CompactFooterInput): { text: string; tone: FooterTone } {
  if (input.unavailable) return { text: "🧠 ×", tone: "error" };
  const n = String(input.slotCount);
  if (input.occupied) return { text: `🧠 ↻${n}`, tone: "accent" };
  if (input.fallback) return { text: `🧠 !${n}·roll`, tone: "warning" };
  if (input.unconfirmed || input.warning) return { text: `🧠 !${n}`, tone: "warning" };
  if (input.capacityAdvisory) return { text: `🧠 !${n}·cap`, tone: "warning" };
  if (input.slotCount === 0) return { text: "🧠 0", tone: "dim" };
  if (input.budget.unknown || input.budget.limit === null) return { text: `🧠 ${n}·?`, tone: "dim" };
  if (input.budget.limit === 0) return { text: `🧠 ${n}`, tone: "dim" };
  return { text: `🧠 ${n}·${Math.round((input.budget.tokens / input.budget.limit) * 100)}%`, tone: "dim" };
}

export function thousands(n: number): string {
  return n.toLocaleString("en-US");
}

export function firstLine(message: string, max = 160): string {
  const line = message.split(/[\r\n]+/)[0] ?? message;
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

export function quantity(value: number | null, noModel: boolean): string {
  if (noModel) return "no model";
  if (value === null) return "unknown";
  return thousands(value);
}

export function capLabel(known: boolean, tokens: number | null, noModel: boolean, unknownLabel = "unknown"): string {
  if (noModel) return "no model";
  if (!known) return unknownLabel;
  if (tokens === null) return "none";
  return thousands(tokens);
}

export function memoryOccupancy(current: CurrentContext): string {
  const b = current.budget;
  const noModel = current.model === null;
  const occupied = b.memoryOccupied === null ? (noModel ? "no model" : "unknown") : thousands(b.memoryOccupied);
  if (b.memoryUnknown) return b.memoryOccupied === null ? occupied : `${occupied} · unknown limit`;
  const target = b.memoryTarget ?? b.memoryLimit;
  if (target === null) return `${occupied} / ${noModel ? "no model" : "unknown"}`;
  return `${occupied} / target ${thousands(target)}${b.memoryOccupied !== null && b.memoryOccupied > target ? " · over target" : ""}${b.memoryHardLimit != null ? ` · hard ${thousands(b.memoryHardLimit)}` : " · elastic maintenance"}`;
}

export function planningLines(estimate: PlanningEstimate, label = "Retention planning"): string[] {
  return [
    `${label}: ${thousands(estimate.tokens)} (${estimate.basis}${estimate.partial ? ", partial" : ""})`,
    `Visible estimate ${thousands(estimate.visibleTokens)} + output proxy adjustment ${thousands(estimate.additionalTokens)}; not used for hard admission`,
    ...(estimate.uncertainties.length ? [`Planning uncertainty: ${estimate.uncertainties.join(", ")}`] : []),
  ];
}

export function modelLabel(model: CurrentContext["model"]): string {
  return model ? `${model.provider}/${model.id}` : "no model";
}

export const EXTRACTION_SOURCE_LABELS = { override: "session override", config: "configured", default: "session default" } satisfies Record<ExtractionSelection["source"], string>;

export function extractionLines(context: CurrentContext | LastMaintenanceContext): string[] {
  const lines = [];
  if (context.extractionModel || context.extractionError !== undefined) {
    const source = context.extractionSource === undefined ? undefined : EXTRACTION_SOURCE_LABELS[context.extractionSource];
    const selector = context.extractionSelector;
    lines.push(`Maintenance execution model: ${context.extractionModel ? modelLabel(context.extractionModel) : "unresolved"}${source === undefined ? "" : ` · ${source}${selector === undefined ? "" : ` ${selector}`}`}`);
    const thinking = context.extractionThinking ?? (context.extractionError !== undefined ? "unresolved" : "not set");
    const thinkingSource = context.configuredExtractionThinking !== undefined ? ` · ${context.extractionSource === "override" ? "explicit" : "configured"} ${context.configuredExtractionThinking}`
      : context.extractionThinkingInherited ? " · inherited from session" : "";
    lines.push(`Maintenance thinking: ${thinking}${thinkingSource}`);
  }
  if (context.extractionError !== undefined) lines.push(`Extraction unavailable: ${context.extractionError}`);
  return lines;
}

function extractionBudgetLines(b: NonNullable<LastMaintenanceContext["extractionBudget"]>, noModel: boolean): string[] {
  return [
    `Maintenance input plan: ${quantity(b.extractionInputLimit, noModel)}`,
    `Maintenance output ${b.extractionOutputAuto ? "minimum reserve" : "reserve"}: ${quantity(b.extractionOutputTokens, noModel)}${b.extractionOutputDesiredTokens !== undefined ? ` · desired ${thousands(b.extractionOutputDesiredTokens)}` : ""}`,
    `Maintenance output cap: ${capLabel(b.extractionOutputCapKnown, b.extractionOutputCapTokens, noModel, b.extractionOutputAuto ? "resolved per complete request" : "not observed")}`,
  ];
}

export function budgetLines(current: CurrentContext): string[] {
  const noModel = current.model === null;
  const b = current.budget;
  const deficit = b.staticTriggerBudgetDeficit;
  return [
    `Main session model: ${modelLabel(current.model)}`,
    `Main window: ${quantity(b.modelWindow, noModel)}`,
    `Main H / trigger: ${quantity(b.triggerTokens, noModel)}${b.effectiveTrigger === undefined || b.effectiveTrigger === b.triggerTokens ? "" : ` · effective ${thousands(b.effectiveTrigger)}`}`,
    ...(b.mainBeforeTokens === undefined ? [] : [`Main projected input: ${thousands(b.mainBeforeTokens)}${b.effectiveTrigger === undefined ? "" : ` · runway ${thousands(b.effectiveTrigger - b.mainBeforeTokens)}`} (estimate)`]),
    `Main admission: ${quantity(b.mainAdmissionLimit, noModel)}`,
    `Memory/input plan: ${quantity(b.plannedInputLimit, noModel)}`,
    `M occupancy / organizing target: ${memoryOccupancy(current)}`,
    `M planning limit: ${quantity(b.memoryLimit, noModel)} (historical F estimate)`,
    `M planning reserve: ${quantity(b.memoryReserveTokens ?? null, noModel)} (includes current M)`,
    ...(b.memoryHardLimit != null ? [`Explicit memory hard limit ${thousands(b.memoryHardLimit)} may block maintenance; migrate to memory.targetTokens for elastic required retention.`] : []),
    "Active patches reject growth beyond target/explicit hard limit; automatic maintenance retains required over target.",
    `Current history tools: ${current.layout.tools.unknown ? "partial/unknown" : "persisted declarations"}; last actual request is separate`,
    `Main output reserve: ${quantity(b.outputReserveTokens, noModel)}`,
    `Main output cap: ${capLabel(b.outputCapKnown, b.outputCapTokens, noModel, "not observed")}`,
    `Safety: ${quantity(b.safetyTokens, noModel)}`,
    ...extractionLines(current),
    ...(current.extractionError === undefined ? [
      ...extractionBudgetLines(b, noModel && !current.extractionModel),
      ...(deficit === undefined ? [] : [`Static trigger-budget comparison: ${thousands(deficit.normalExtractionAtTrigger)} tokens at trigger exceeds ${thousands(deficit.extractionInputLimit)}-token maintenance input limit (static estimate)`]),
      "Maintenance output includes reasoning and JSON wrapping; a planning reserve is not an uncapped API limit.",
    ] : []),
    ...(current.layout.planning ? planningLines(current.layout.planning) : []),
  ];
}

export function maintenanceCutLabel(cut: LastMaintenanceContext["cut"], firstKeptEntryId = cut?.firstKeptEntryId): string {
  if (firstKeptEntryId === undefined) return "B/K unknown (no extraction cut yet)";
  const anchor = `firstKept ${firstKeptEntryId ?? "none"}`;
  // A candidate anchor can be shown independently of the observed request.
  return cut && cut.firstKeptEntryId === firstKeptEntryId
    ? `B ${cut.retiredEntryIds.length} · K ${cut.keptEntryIds.length} · ${anchor}` : anchor;
}

export function maintenanceLines(last: LastMaintenanceContext | undefined): string[] {
  if (!last) return ["No maintenance record in this context."];
  const engine = last.engine ?? (last.native === "pending" ? "pending" : "not observed");
  const after = last.native === "saved" ? last.after : undefined;
  const lines = [
    `Main session model: ${modelLabel(last.model)} (${last.model.api})`,
    ...(last.modelWindow === undefined ? [] : [`Main window: ${thousands(last.modelWindow)}`]),
    ...extractionLines(last),
    ...(last.target ? [`Target: ${last.target.provider}/${last.target.modelId}`] : []),
    `Observed: ${new Date(last.observedAt).toISOString()}`,
    `Scope: last-maintenance · ${last.reason ?? "unknown reason"}${last.retention === undefined ? "" : ` · retention ${last.retention}`}`,
    `Engine: ${engine} · native ${last.native}${last.invalidated ? " · invalidated" : ""}`,
    `Response stop reason: ${last.stopReason ?? "unknown"}`,
    maintenanceCutLabel(last.cut),
    last.candidate ? `${last.fallback ? "Mechanical" : "Engine"} candidate: ${last.candidate.memory.slots.length} slots · ${maintenanceCutLabel(last.cut, last.candidate.firstKeptEntryId)}` : "Engine candidate: none",
    after
      ? `Native save: saved · after ${after.memory.slots.length} slots`
      : `Native save: ${last.native}${last.native === "saved" ? "" : " (candidate success is not a native save)"}`,
  ];
  const cleanup = last.candidate?.cleanup;
  if (cleanup) {
    lines.push(`Tool-result cleanup (${after ? "saved checkpoint" : "candidate; not saved"}): ${cleanup.persisted} persisted / ${cleanup.applied} applied · ${cleanup.unavailable.length} unavailable`);
    const reasons = new Map<string, number>();
    for (const { reason } of cleanup.unavailable) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
    for (const [reason, count] of reasons) lines.push(`Cleanup unavailable: ${reason} (${count})`);
  }
  if (last.fallback && last.native === "saved") lines.push(`Mechanical fallback: active (${last.fallback.code}: ${last.fallback.message})`);
  if (last.target) {
    const t = last.target;
    lines.push(`Target projected input: ${t.estimatedInputTokens === null ? "unknown" : thousands(t.estimatedInputTokens)} · planning limit ${thousands(t.plannedInputLimit)} · growth ${thousands(t.growthReserve)} · ${t.fits ? "fits projection" : "not established"}`,
      "Target projection uses frozen prompt/tools; later actual requests still require admission. No model switch.");
  }
  const mainPlan = last.accounting ?? last.mainPlan;
  if (mainPlan) {
    lines.push(`Main before: ${thousands(mainPlan.mainBeforeTokens)} / input plan ${thousands(mainPlan.mainInputLimit)} · effective trigger ${thousands(mainPlan.effectiveTrigger)}${last.accounting ? "" : " (estimate)"}`);
  }
  if (!last.accounting && last.extractionBudget && last.extractionError === undefined) {
    lines.push(...extractionBudgetLines(last.extractionBudget, false));
  }
  if (last.accounting) {
    const a = last.accounting;
    if (last.extractionError === undefined) lines.push(
      `Input estimate: full ${thousands(a.fullExtractionTokens)} → selected ${thousands(a.extractionTokens)}`,
      ...((a.calibratedUndercountTokens ?? 0) > 0 ? [`Maintenance calibration: +${thousands(a.calibratedUndercountTokens!)} → planned ${thousands(a.extractionPlanningTokens ?? a.extractionTokens + a.calibratedUndercountTokens!)} (prior maintenance usage; uncertain)`] : []),
      `Last-maintenance input plan: ${thousands(a.extractionInputLimit)}`,
      `Maintenance output: planned reserve ${thousands(a.outputReserveTokens)} · serialized cap ${a.outputCapTokens === null ? "none" : thousands(a.outputCapTokens)} (reasoning + JSON included)${a.outputDesiredTokens !== undefined ? ` · desired ${thousands(a.outputDesiredTokens)}${a.outputLimitedBy !== undefined ? ` · limit ${a.outputLimitedBy}` : ""}` : ""}`,
      ...(last.retention === "none" ? [] : [
        `Normal-trigger headroom: ${a.normalHeadroomSufficient ? "sufficient" : a.suggestedReserveTokens == null ? "insufficient" : "insufficient; suggest reserveTokens ≥ " + thousands(a.suggestedReserveTokens)}`,
        ...(!a.normalHeadroomSufficient && a.suggestedReserveTokens === undefined
          ? ["No reserveTokens recommendation within a viable main trigger."] : []),
      ]),
      `Over-plan records: input ${a.inputExceededPlan ? "yes" : "no"} / output ${a.outputExceededPlan ? "yes" : "no"}`,
    );
    if (a.mainAfterTokens != null && a.growthTokens != null) lines.push(`Candidate post-compaction runway: input ${thousands(a.mainAfterTokens)} / trigger ${thousands(a.effectiveTrigger)} · growth ${thousands(a.growthTokens)}${isNarrowRunway(a.growthTokens, a.effectiveTrigger) ? " · narrow" : ""} (forecast, not a native save)`);
    lines.push(`Memory organizing target: ${a.organizingTarget === undefined ? "not recorded" : thousands(a.organizingTarget)}`,
      `Memory planning limit: ${thousands(a.memoryLimit)}${a.memoryReserveTokens === undefined ? "" : ` · reserved ${thousands(a.memoryReserveTokens)}`}`,
      `Memory hard limit: ${a.memoryHardLimit == null ? "none (elastic maintenance)" : `${thousands(a.memoryHardLimit)} (explicit; may block maintenance)`}`);
    if (a.memoryTokens !== null) {
      const label = after && last.engine === "ok" && !last.fallback ? "Saved checkpoint M" : "Candidate M (not saved)";
      lines.push(`${label}: ${thousands(a.memoryTokens)} tokens${a.memoryTargetExceeded ? " · over target; required retained" : ""}`);
    }
    if (a.planning) {
      lines.push(...planningLines(a.planning.before, "Main-before planning"), ...planningLines(a.planning.kept, "Kept-history planning"));
      if (a.planning.after) lines.push(...planningLines(a.planning.after, "Main-after planning"));
    }
  }
  if (last.firstMainInput !== undefined) {
    const first = last.firstMainInput;
    if (first) {
      const { model, inputTokens, effectiveTrigger } = first;
      const margin = effectiveTrigger - inputTokens;
      lines.push(`First post-compaction main request: reported input ${thousands(inputTokens)} / effective trigger ${thousands(effectiveTrigger)} · margin ${thousands(margin)}${isNarrowRunway(margin, effectiveTrigger) ? " · narrow" : ""} (${modelLabel(model)}, ${model.api}; not live headroom)`);
    } else lines.push("First post-compaction main request: reported input and trigger margin unknown");
  }
  if (last.code) lines.push(`${last.code}: ${last.message ?? ""}`);
  return lines;
}

export function lastMainLines(last: LastMainContext | undefined): string[] {
  if (!last) return ["No main request record in this context."];
  const lines = [
    `Model: ${last.model.provider}/${last.model.id} (${last.model.api})`,
    `Observed: ${new Date(last.observedAt).toISOString()}`,
    `Scope: last-main · ${last.outcome}${last.code ? ` ${last.code}` : ""}`,
  ];
  if (last.estimator) lines.push(`Estimator: ${last.estimator}`);
  const position = memoryIndexLine(last.layout, "last-main");
  if (position) lines.push(position);
  if (last.layout.systemToolDeltaTokens) lines.push(`Transcript system/tool adjustment: ${thousands(last.layout.systemToolDeltaTokens)} tok`);
  if (last.receiptBreakdown) {
    const b = last.receiptBreakdown;
    const oldMText = b.retainedOldMMargin ? ` (includes retained old M estimate ~${thousands(b.oldMTokensEstimate ?? 0)})` : "";
    lines.push(`Receipt breakdown: observed U ${thousands(b.observedU)}${oldMText} + delta R ${thousands(b.deltaRTokens)} + additional M ${thousands(b.additionalMTokens)} (current M occupancy ${thousands(b.currentMTokens)})`);
  }
  if (last.inputTokens !== undefined) {
    lines.push(`Input estimate: ${thousands(last.inputTokens)}${last.inputLimit !== undefined ? ` / ${last.inputLimitEnforced === false ? "advisory" : "enforced"} ${thousands(last.inputLimit)}` : ""}${last.plannedInputLimit !== undefined ? ` · planned ${thousands(last.plannedInputLimit)}` : ""}`);
  }
  lines.push(
    ...(last.inputExceededPlan ? ["input exceeded plan (advisory if delegated)"] : []),
    ...(last.outputTokens === undefined ? [] : [`output ${last.outputTokens}`]),
    ...(last.outputReserveTokens === undefined ? [] : [`output reserve ${last.outputReserveTokens}`]),
    ...(last.outputCapTokens === undefined ? [] : [`output cap ${last.outputCapTokens === null ? "none" : thousands(last.outputCapTokens)}`]),
    ...(last.initialMetadataTokens === undefined ? [] : [`initialMetadataTokens ${last.initialMetadataTokens}`]),
    last.layout.unavailable ? "layout unavailable (unknown)" : `${last.layout.messageCount} messages / ${last.layout.blockCount} blocks · heuristic ${last.layout.heuristic.tokens ?? "unknown"}${last.layout.heuristic.unknown ? " + unknown" : " tok"}`,
    last.streamFailure ? "Provider stream failed after delegation; transport delivery is unknown." :
      last.outcome === "reject" && last.code === "CANCELLED" ? "Cancelled; transport delivery is not established." :
      last.outcome === "reject" ? "Local reject is not a send." : "Delegate is not HTTP success.",
  );
  return lines;
}

export function memoryIndexLine(layout: ContextLayout, scope: "current" | "last-main"): string | undefined {
  if (layout.memoryIndex === undefined && !layout.memory?.slots.length && !layout.memory?.tokens) return;
  const space = scope === "last-main" ? "normalized request transcript" : "R projection insertion point";
  return `Memory index (${space}, zero-based): ${layout.memoryIndex ?? "unknown"}`;
}

export function cleanupLines(cleanup: CurrentContext["cleanup"]): string[] {
  if (!cleanup) return [];
  return [`Tool-result cleanup: ${cleanup.enabled ? "on" : "off"} · ${cleanup.saved} saved / ${cleanup.applied} applied · ${cleanup.unavailable.length} unavailable`,
    ...(cleanup.unavailable.length ? [`Unavailable saved cleanup references: ${cleanup.unavailable.join(", ")}`] : [])];
}

function diagnosticLines(notes: readonly DiagnosticNote[]): string[] {
  const shown = notes.filter(note => note.level !== "info");
  if (shown.length === 0) return ["No recent diagnostics."];
  return shown.map(note => `${note.level}: ${firstLine(note.message)}`);
}

export function detailsLines(input: {
  view: ContextView;
  diagnostics: readonly DiagnosticNote[];
  currentWarning?: string;
}): string {
  const current = input.view.current;
  const summary = [
    `Memory: ${current.layout.memory?.slots.length ?? current.contextLayout.slotCount} slots`,
    ...(current.mechanicalFallback ? [`Mechanical fallback: active (${current.mechanicalFallback.code}: ${current.mechanicalFallback.message})`] : []),
    ...cleanupLines(current.cleanup),
    `Occupied: ${current.occupied ? "yes" : "no"}`,
    `Unconfirmed: ${current.unconfirmed ? "yes" : "no"}`,
    `Current warning: ${firstLine(input.currentWarning ?? "none")}`,
  ];
  const notes = diagnosticLines(input.diagnostics);
  return [
    ...summary,
    "", "Current budgets",
    ...budgetLines(current).map(line => `  ${line}`),
    ...(input.view.lastMain ? ["", "Last main", ...lastMainLines(input.view.lastMain).map(line => `  ${line}`)] : []),
    "", "Last maintenance",
    ...maintenanceLines(input.view.lastMaintenance).map(line => `  ${line}`),
    "", "Recent diagnostics",
    ...notes.map(line => `  ${line}`),
    "", `Pi ${VERSION} · budgets are estimates`,
  ].join("\n");
}

import { readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { getCurrentSystemPrompt, getCurrentTools, type Api, type Model, type Tool } from "@earendil-works/pi-ai";
import { convertToLlm, getAgentDir, sessionEntryToContextMessages, VERSION, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext, type SessionBeforeCompactEvent, type SessionBeforeCompactResult } from "@earendil-works/pi-coding-agent";
import type { FixedContext, MaintenanceInput, MaintenanceResult, MechanicalFallbackInfo, Memory, ToolResultRef } from "./engine/index.js";
import { emptyMemory, maintain, piComplete, loadPolicy, memoryPlan, parsePatch, renderMemoryWithFallback, validateExtractionResponseCapacity, withTopicBoundaryFlushPolicy } from "./engine/index.js";
import { maintenanceThinkingOptions, maintenanceWireOutputCap, subscriptionBilling, omitsRouteOutputCap } from "./engine/pi-model.js";
import { eligibleSemanticCandidates } from "./engine/cleanup.js";
import { withCancellation } from "./engine/engine.js";
import { extractionContext, resolveExtractionRequest } from "./engine/request.js";
import { maintenanceCalibrationRecord, hasEquivalentCalibrationRecord } from "./engine/calibration.js";
import { MEMORY_WRITING_GUIDANCE } from "./engine/policy.js";
import { EngineError, engineErrorCode, record } from "./engine/validation.js";
import { inputLimit, mainAdmissionLimit, mainContext, observeUsage, outputFloor, requestTokens } from "./engine/accounting.js";
import { clearSessionModelOverride, engineConfig, getSessionModelOverride, loadSettingsManager, parseConfig, parseModelSelector, readConfig, resolveExtractionSelection, resolveMemoryTools, resolveToolResultCleanup, setSessionModelOverride, validateNuncSettings, type NuncConfig } from "./pi/config.js";
import { MAINTENANCE_CALIBRATION_TYPE, projectMaintenanceCalibration, branchCalibrationRecords, deriveSlotProvenance, carrierIndexIn, clearMemoryAnchors, effectiveActive, eligibleCleanupScope, compactionCleanupScope, eligibleStarts, eligibleUsageEntryIds, originalResults, searchBranchHistory, project, sealDecisions, withEffectiveMemory, memoryRevision, revisionApplies } from "./pi/projection.js";
import { assertPiContextCompatibility, assertSupportedPiVersion } from "./pi/compat.js";
import { createMemorySurface, markUnconfirmed, sessionUnconfirmed } from "./pi/manual.js";
import { createContextSurface, type ContextHealth, type ExtractionContextSelection } from "./pi/context.js";
import { Admission, type AdmissionLayoutEvent } from "./pi/admission.js";
import { COMMAND_USAGE, commandCompletions, NuncUi, detailsLines, EXTRACTION_SOURCE_LABELS, modelLabel } from "./ui/index.js";

import type { HostSettingsBinding, HostSettingsSource, MaintenanceEvent } from "./pi/index.js";

export type { HostSettingsSource, MaintenanceEvent } from "./pi/index.js";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function sessionFileExists(path: string | undefined): boolean {
  try { return !!path && statSync(path, { throwIfNoEntry: false })?.isFile() === true; }
  catch { return false; }
}

// Keep unrelated config validation intact while separating extraction routing errors.
function projectExtractionRouting(value: unknown, projectFields: (fields: Record<string, unknown>) => Record<string, unknown>): unknown {
  return record(value) ? projectFields(value) : value;
}

function mainSettings<T extends { globalNunc: unknown; projectNunc: unknown }>(host: T) {
  const strip = ({ model: _model, models: _models, ...rest }: Record<string, unknown>) => rest;
  return { ...host, globalNunc: projectExtractionRouting(host.globalNunc, strip), projectNunc: projectExtractionRouting(host.projectNunc, strip) };
}

function mainEngineConfig(config: NuncConfig, model: Model<Api>, compaction: Parameters<typeof engineConfig>[2]) {
  // Legacy EngineConfig requires an extraction budget, even for main-only
  // planning. Its reserve must not veto a viable main plan.
  const { model: _model, models: _models, ...main } = config;
  return engineConfig({ ...main, extraction: { ...main.extraction, outputTokens: outputFloor(model) } }, model, compaction);
}

export default function nunc(pi: ExtensionAPI): void {
  assertSupportedPiVersion(VERSION);
  const [piMajor, piMinor = 0] = VERSION.split(".").map(Number);
  const legacyHost = piMajor === 1 && piMinor < 7;
  pi.registerFlag("nunc-config", { description: "Nunc JSON configuration path (relative to cwd); policy paths are relative to this file", type: "string" });
  pi.registerFlag("nunc-memory-tools", { description: "Expose nunc_memory_read and nunc_memory_patch model tools", type: "boolean" });
  let generation = 0;
  let uiRunning: AbortController | undefined;
  let hostSettings: HostSettingsSource | undefined;
  let readinessEpisodes: ContextHealth["episodeKeys"] = {};
  const diagnosedModels = new Set<string>();
  let completionContext: ExtensionContext | undefined;
  type CommandMode = { kind: "compact-for"; target: NonNullable<MaintenanceInput["target"]> }
    | { kind: "flush"; instructions: string };
  type CommandState = { kind: "armed" } | { kind: "claimed" }
    | { kind: "CancelledBeforeHandoff"; diagnostic: string }
    | { kind: "ConfirmedSaved"; summary: string }
    | { kind: "PersistenceOrOwnershipUnconfirmed"; diagnostic: string };
  type CommandInvocation = CommandMode & { marker: string; sessionId: string; leafId: string | null; generation: number; state: CommandState };
  let commandInvocation: CommandInvocation | undefined;
  const commandMarkerPrefix = "nunc-command:";
  const commandMarker = new RegExp(`^${commandMarkerPrefix}[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$`);
  type CheckpointDetails = { nuncAttemptId: string; nunc: Memory; toolResultCleanup: ReturnType<typeof sealDecisions>;
    mechanicalFallback?: MechanicalFallbackInfo; maintenanceCalibration?: NonNullable<ReturnType<typeof maintenanceCalibrationRecord>> };
  type PendingCompaction = { preLeafId: string | null; firstKeptEntryId: string | null; summary: string; details: CheckpointDetails;
    command?: { invocation: CommandInvocation; summary: string } };
  type Reason = SessionBeforeCompactEvent["reason"];
  type SessionOwner = { manager: ExtensionContext["sessionManager"]; sessionId: string };
  let owner: SessionOwner | undefined;
  const observedAttempt = new AsyncLocalStorage<string>();
  let attempt: (SessionOwner & { attemptId: string; reason: Reason; controller: AbortController; reported: boolean;
    pending?: PendingCompaction; observeIdle?: ReturnType<typeof setInterval> }) | undefined;
  const invalidate = () => { generation++; attempt?.controller.abort(); uiRunning?.abort(); admission.invalidateUsage(); };
  const getHostSettings = (ctx: ExtensionContext, model: Model<Api> | undefined = ctx.model) => {
    const configShadowed = pi.getFlag("nunc-config") !== undefined;
    if (hostSettings) {
      const read = hostSettings.readSettings(model);
      const projectTrusted = hostSettings.isProjectTrusted ? hostSettings.isProjectTrusted() : ctx.isProjectTrusted();
      const globalNunc = hostSettings.getGlobalSettings ? hostSettings.getGlobalSettings()?.nunc : read.nunc;
      const projectNunc = projectTrusted ? (hostSettings.getProjectSettings ? hostSettings.getProjectSettings()?.nunc : read.nunc) : undefined;
      return {
        compaction: read.compaction,
        blockImages: read.blockImages,
        globalNunc,
        projectNunc,
        projectTrusted,
        configShadowed,
      };
    }
    const manager = loadSettingsManager(ctx.cwd, ctx.isProjectTrusted(), getAgentDir());
    const globalSettings = manager.getGlobalSettings() as Record<string, unknown>;
    const projectSettings = manager.getProjectSettings() as Record<string, unknown>;
    return {
      compaction: manager.getCompactionSettings(model),
      blockImages: manager.getBlockImages(),
      globalNunc: globalSettings.nunc,
      projectNunc: projectSettings.nunc,
      projectTrusted: manager.isProjectTrusted(),
      configShadowed,
    };
  };
  const selectedConfig = (ctx: ExtensionContext, host = getHostSettings(ctx)): ReturnType<typeof readConfig> & {
    routingError?: { extractionError: string; configuredModel?: string; source: "config" | "default" };
  } => {
    const flag = pi.getFlag("nunc-config");
    try { return readConfig(flag, ctx.cwd, host); }
    catch (error) {
      // Recover only invalid routing fields; the rest must still pass the
      // canonical parser. Preserve valid siblings for best-effort admission.
      let routingError: ReturnType<typeof selectedConfig>["routingError"];
      const validateFields = ({ model, models, ...rest }: Record<string, unknown>) => {
        for (const [key, value] of [["model", model], ["models", models]] as const) {
          try { if (value !== undefined) Object.assign(rest, parseConfig({ [key]: value })); }
          catch (cause) {
            routingError ??= { extractionError: errorMessage(cause), source: model === undefined ? "default" : "config",
              ...(typeof model === "string" ? { configuredModel: model } : {}) };
          }
        }
        return rest;
      };
      let selected: ReturnType<typeof readConfig>;
      try {
        if (typeof flag === "string" && flag.trim()) {
          const configFile = resolve(ctx.cwd, flag);
          const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(configFile));
          selected = { configFile, config: parseConfig(projectExtractionRouting(JSON.parse(text), validateFields)) };
        } else {
          selected = readConfig(flag, ctx.cwd, {
            ...host, globalNunc: projectExtractionRouting(host.globalNunc, validateFields),
            projectNunc: host.projectTrusted ? projectExtractionRouting(host.projectNunc, validateFields) : undefined,
          });
        }
      } catch { throw error; }
      return { ...selected, ...(routingError ? { routingError } : {}) };
    }
  };
  const sessionOverride = (ctx: ExtensionContext) => getSessionModelOverride(ctx.sessionManager, ctx.sessionManager.getSessionId());
  const extractionFailure = (error: unknown, override: string | null | undefined,
    selected?: ReturnType<typeof selectedConfig>): ExtractionContextSelection => {
    const selector = override ?? selected?.config.model;
    return { extractionError: errorMessage(error),
      ...(override != null ? { source: "override" } : selected ? { source: selector === undefined ? "default" : "config" } : {}),
      ...(selector === undefined ? {} : { configuredModel: selector, selector }) };
  };
  const describeExtraction = (ctx: ExtensionContext, selected?: ReturnType<typeof selectedConfig>,
    override: string | null | undefined = sessionOverride(ctx), { cloneModel = false } = {}): ExtractionContextSelection => {
    try {
      selected ??= selectedConfig(ctx);
      if (override == null && selected.routingError) {
        const selector = selected.routingError.configuredModel ?? selected.config.model;
        return { ...selected.routingError, ...(selector === undefined ? {} : { source: "config", selector }) };
      }
      // The resolver reads the saved override when given a session manager.
      const routeContext = override === null ? { model: ctx.model, modelRegistry: ctx.modelRegistry,
        ...(ctx.thinkingLevel === undefined ? {} : { thinkingLevel: ctx.thinkingLevel }) } : ctx;
      return resolveExtractionSelection(selected.config, routeContext, override ?? undefined, { cloneModel });
    } catch (error) { return extractionFailure(error, override, selected); }
  };
  let lastCleanupSetting: boolean | undefined;
  const cleanupEnabled = (ctx: ExtensionContext) => resolveToolResultCleanup(mainSettings(getHostSettings(ctx)));
  const syncCleanupSetting = (ctx: ExtensionContext) => {
    const enabled = cleanupEnabled(ctx);
    if (lastCleanupSetting !== undefined && lastCleanupSetting !== enabled) {
      invalidate(); clearMemoryAnchors(ctx.sessionManager.getSessionId(), ctx.sessionManager); contextView.resetPath();
      if (attempt) attempt.reported = false;
    }
    lastCleanupSetting = enabled;
    return enabled;
  };
  const cleanupOpportunity = (ctx: ExtensionContext, memoryValue: ReturnType<typeof project>["memory"], active: ReturnType<typeof project>["active"], saved: ReturnType<typeof project>["cleanup"]) => {
    const enabled = cleanupEnabled(ctx);
    const prefix = enabled ? admission.cleanupAnchor(ctx.sessionManager.getSessionId(), memoryValue) : undefined;
    return { enabled, scope: prefix ? eligibleCleanupScope(active, prefix, saved) : [] };
  };
  const settings = (ctx: ExtensionContext, model?: Model<Api>) => {
    const s = getHostSettings(ctx, model);
    return { compaction: s.compaction, blockImages: s.blockImages };
  };
  const configFor = (ctx: ExtensionContext, model: Model<Api>) => {
    const host = getHostSettings(ctx);
    return mainEngineConfig(selectedConfig(ctx, host).config, model,
      (model === ctx.model ? host : getHostSettings(ctx, model)).compaction);
  };
  const supported = (ctx: ExtensionContext) => {
    assertPiContextCompatibility(ctx);
    if (!ctx.sessionManager.getSessionFile()) throw new EngineError("CONFIG", "Persistent sessions only; start Pi without --no-session");
    const s = getHostSettings(ctx);
    if (s.blockImages) throw new EngineError("CONFIG", "Image-blocking conversion is unsupported; preserve native media");
    validateNuncSettings(mainSettings(s));
  };
  let observeLayout = (_event: AdmissionLayoutEvent) => {};
  const admission = new Admission(pi, (ctx, model) => {
    supported(ctx);
    project(ctx.sessionManager.buildContextEntries());
    // A physical main turn must match the session model. A distinct Role B
    // uses the same input settings but does not have a native rolling trigger.
    const main = ctx.model;
    const separateExecution = main && main.api !== "pi-virtual" && (main.provider !== model.provider || main.id !== model.id);
    return configFor(ctx, separateExecution ? main : model);
  }, event => observeLayout(event), ctx => selectedConfig(ctx).config);
  const fixed = (ctx: ExtensionContext): FixedContext => {
    const branch = ctx.sessionManager.buildContextEntries();
    const messages = convertToLlm(branch.flatMap((entry, index) => entry.type === "compaction" && index > 0 ? [] : sessionEntryToContextMessages(entry)));
    const hasSystemState = messages.some(message => message.role === "system");
    const systemPrompt = hasSystemState ? getCurrentSystemPrompt(messages) : ctx.getSystemPrompt();
    const all = new Map(pi.getAllTools().map(tool => [tool.name, tool]));
    const tools = hasSystemState ? getCurrentTools(messages) : [...new Set(pi.getActiveTools())].flatMap(name => {
      const tool = all.get(name);
      if (!tool) return [];
      const sampling = (tool as { constrainedSampling?: Tool["constrainedSampling"] }).constrainedSampling;
      return [{ name, description: tool.description, parameters: tool.parameters, ...(sampling !== undefined ? { constrainedSampling: sampling } : {}) }];
    });
    return { systemPrompt, tools, ...(hasSystemState ? {} : { toolState: "partial" as const }) };
  };
  const memory = createMemorySurface({ pi, config: ctx => selectedConfig(ctx).config, cleanup: cleanupOpportunity,
    beforePatch: ctx => { settleIdleHandoff(ctx); syncCleanupSetting(ctx); },
    freezeAlive: (ctx, attemptId) => attempt?.attemptId === attemptId && attempt.manager === ctx.sessionManager && (!attempt.pending || !ctx.isIdle()),
    onCommitted: () => {
      if (completionContext) {
        mainProjectionDiagnostic(completionContext);
        refreshHealth(completionContext);
      }
    } });
  let toolsRegistered = false;
  const registerMemoryTools = () => {
    if (toolsRegistered) return;
    pi.registerTool({
        name: "nunc_memory_read",
        label: "Read Memory",
        description: "Read session-local working memory, slot IDs, revision, estimated budget and writable status when saved notes or a patch need inspection; routine turns require no read. Inspect complete relevant notes, including mixed obligations/progress and necessary relationships. Notes may be stale or incomplete and do not override current instructions; recover task sources with ordinary tools when needed. writable does not guarantee a save. slotProvenance reports { unmodifiedTurns, unmodifiedCompactions, originInActiveWindow } per slot when derivable. Before relying on a saved provisional failure or workaround to bypass a required capability, re-verify current state with ordinary tools; reading slotProvenance informs assessment but does not substitute for live verification. A null budget.limitTokens means unknown; otherwise it bounds manual growth. targetTokens is a soft maintenance target and hardLimitTokens=null means no hard cap. Maintenance may retain required items over target. Optional query searches retired visible text on this session's selected branch, plus original active tool results hidden by cleanup; entryIds reads exact eligible entries. No disk search or other sessions/branches. Query matches are case-insensitive substrings ranked by distinct matching words, then newest first; limit defaults to 5 and must be at most 10. history.matches contains bounded snippets; history.entries returns at most 10 IDs with at most 4000 text characters each and a truncated flag. Optional originals returns pure-text tool-result originals from the active or retired selected path, with missing/non-text errors. Reads do not change M, restore old positions or grant historical instructions current authority.",
        parameters: {
          type: "object",
          properties: {
            originals: {
              type: "array",
              items: {
                type: "object",
                properties: { entryId: { type: "string" }, messageIndex: { type: "integer", minimum: 0 } },
                required: ["entryId", "messageIndex"],
              },
            },
            query: { type: "string", description: "Case-insensitive words or substrings to find in selected-branch retired visible text" },
            entryIds: { type: "array", items: { type: "string", minLength: 1 }, maxItems: 10, description: "Exact eligible history IDs to read; each entry is bounded to 4000 text characters" },
            limit: { type: "integer", minimum: 1, maximum: 10, default: 5, description: "Maximum query matches" },
          },
        } as const,
        execute: async (_toolCallId, params, _signal, _onUpdate, ctx) => {
          const view = memory.read(ctx);
          const projected = project(ctx.sessionManager.buildContextEntries());
          const opportunity = cleanupOpportunity(ctx, projected.memory, projected.active, projected.cleanup);
          const cleanupCandidates = eligibleSemanticCandidates(projected.active, opportunity.scope);
          const requested = params?.originals;
          const wantsHistory = params.query !== undefined || params.entryIds !== undefined;
          const branch = requested !== undefined || wantsHistory ? ctx.sessionManager.getBranch() : [];
          const originals = requested === undefined ? undefined : Array.isArray(requested)
            ? originalResults(projected, requested, branch) : [{ error: "Invalid originals reference list" }];
          const history = wantsHistory ? searchBranchHistory(branch, effectiveActive(projected, opportunity.enabled), params) : undefined;
          const result = {
            revision: view.revision,
            ...(view.slotProvenance ? { slotProvenance: view.slotProvenance } : {}),
            slots: view.memory.slots.map(s => ({ id: s.id, text: s.text })),
            budget: {
              usedTokens: view.budget.tokens,
              limitTokens: view.budget.limit,
              targetTokens: view.budget.target,
              hardLimitTokens: view.budget.hardLimit,
            },
            writable: !view.status.occupied && !view.status.unconfirmed,
            ...(cleanupCandidates.length ? { cleanupCandidates } : {}),
            ...(originals === undefined ? {} : { originals }),
            ...(history === undefined ? {} : { history }),
          };
          return {
            content: [{ type: "text" as const, text: JSON.stringify(result) }],
            details: result,
          };
        },
      });
      pi.registerTool({
        name: "nunc_memory_patch",
        label: "Patch Memory",
        description: MEMORY_WRITING_GUIDANCE + "\nRevise session-local working memory atomically with add/update/remove and expectedRevision from nunc_memory_read. Consolidate completed same-domain iterations into the existing baseline. Manual growth is limited by the reported budget even though maintenance may retain required over target; condense or remove obsolete process when needed. Successful patches, including no-ops, return slotProvenance when available. On conflict reread and reconcile; never replay an unconfirmed save automatically. Memory changes may rebuild cache later; do not delay necessary corrections for that reason. Nunc owns placement; no delete/reinsert is needed to move memory.",
        parameters: {
          type: "object",
          properties: {
            expectedRevision: { type: "string", description: "Revision obtained from nunc_memory_read" },
            add: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  key: { type: "string", description: "Temporary unique key for the added item within this batch" },
                  text: { type: "string", description: "Self-contained note body following the patch tool's language and writing guidance; preserve exact values and qualifiers. Use real newlines." },
                },
                required: ["key", "text"],
              },
              description: "Items to add (system assigns final IDs in order). Express subject-relation-result clearly for correspondences, dependencies, or scope; independent facts remain plain sentences. Keep notes self-contained.",
            },
            update: {
              type: "array",
              items: {
                type: "object",
                properties: {
                  id: { type: "string", description: "ID of existing slot to update" },
                  text: { type: "string", description: "Complete replacement body following the patch tool's language and writing guidance; preserve all still-valid content. Use real newlines." },
                },
                required: ["id", "text"],
              },
              description: "Replace complete bodies in place, preserving IDs and order. Overwrite corrected inferences with the effective state; leave completed read ledgers and patch logs out. Inspect mixed slots fully and preserve valid goals, qualifiers, completion criteria, relationships and unfinished obligations.",
            },
            remove: {
              type: "array",
              items: { type: "string", description: "ID of existing slot to remove" },
              description: "Remove obsolete or superseded slots from current M, not history, after preserving valid obligations and qualifiers elsewhere. Retire finished or cancelled groups with no continuing use; keep minimal self-contained results needed elsewhere. Deleting a note does not cancel a requirement; the tool does not detect semantic loss.",
            },
            // The host validates tool arguments before execute. Keep the optional
            // cleanup payload unconstrained there so malformed cleanup never blocks
            // a valid M patch; decideToolResultCleanup validates each item locally.
            toolResultEdits: { description: "Optional array of eligible result edits from nunc_memory_read. Each item: {entryId: string, messageIndex: non-negative integer, action: 'omit' | 'replace', text?: string, memoryRefs?: string[], sourceRefs?: {entryId: string, messageIndex: non-negative integer}[]}. 'replace' requires non-empty text; 'omit' forbids text. Invalid edits are skipped locally without blocking a valid memory patch; memoryRefs must survive this commit's final M selection, while sourceRefs require full retained sources. Later M changes do not automatically undo saved cleanup." },
          },
          required: ["expectedRevision"],
        } as const,
        execute: async (_toolCallId, params, signal, _onUpdate, ctx) => {
          const { expectedRevision, add, update, remove, toolResultEdits, ...unadvertised } = params ?? {};
          // UI-only controls never cross the model-tool boundary.
          const res = Object.keys(unadvertised).some(key => key !== "semanticCandidateScope" && key !== "suppressCleanup")
            ? { ok: false as const, code: "invalid", message: "Invalid patch parameters: unexpected field", view: memory.read(ctx) }
            : memory.patch(ctx, { expectedRevision, ...(add === undefined ? {} : { add }),
              ...(update === undefined ? {} : { update }), ...(remove === undefined ? {} : { remove }), toolResultEdits }, signal);
          if (res.ok) {
            const payload = {
              ok: true,
              revision: res.revision,
              ...(res.slotProvenance ? { slotProvenance: res.slotProvenance } : {}),
              added: res.added,
              budget: res.budget,
              ...(res.cleanup ? { toolResultCleanup: res.cleanup } : {}),
            };
            return {
              content: [{ type: "text" as const, text: JSON.stringify(payload) }],
              details: payload,
            };
          }
          const errPayload = {
            ok: false,
            code: res.code,
            message: res.message,
            recovery: {
              revision: res.view.revision,
              budget: {
                usedTokens: res.view.budget.tokens,
                limitTokens: res.view.budget.limit,
                targetTokens: res.view.budget.target,
                hardLimitTokens: res.view.budget.hardLimit,
              },
              writable: !res.view.status.occupied && !res.view.status.unconfirmed,
            },
          };
          return {
            content: [{ type: "text" as const, text: JSON.stringify(errPayload) }],
            details: errPayload,
            isError: true,
          };
        },
      });
      toolsRegistered = true;
  };
  if (Boolean(pi.getFlag("nunc-memory-tools"))) {
    registerMemoryTools();
  }
  const contextView = createContextSurface({
    pi, memory, fixed,
    config: configFor,
    planning: ctx => {
      try {
        const host = getHostSettings(ctx);
        const selected = selectedConfig(ctx, host);
        const extraction = describeExtraction(ctx, selected);
        if (ctx.model) {
          try { return { extraction, config: mainEngineConfig(selected.config, ctx.model, host.compaction) }; }
          catch { /* Main planning failure does not hide extraction readiness. */ }
        }
        return { extraction };
      } catch (error) { return { extraction: extractionFailure(error, sessionOverride(ctx)) }; }
    },
  });
  const prepareUiCleanup = async (ctx: ExtensionContext, proposal: Memory, signal: AbortSignal): Promise<{ edits?: unknown; semanticCandidateScope?: ToolResultRef[]; warning?: string; stale?: boolean }> => {
    if (signal.aborted) return { stale: true };
    uiRunning?.abort();
    syncCleanupSetting(ctx);
    const manager = ctx.sessionManager;
    if (sessionUnconfirmed(manager)) return { stale: true };
    const entries = manager.buildContextEntries();
    const projected = project(entries);
    const opportunity = cleanupOpportunity(ctx, projected.memory, projected.active, projected.cleanup);
    if (!opportunity.enabled) return {};
    const active = effectiveActive(projected, true);
    const semanticScope = eligibleSemanticCandidates(active, opportunity.scope).map(({ entryId, messageIndex }) => ({ entryId, messageIndex }));
    if (!semanticScope.length) return {};
    if (!ctx.model) return { warning: "Cleanup skipped: current model unavailable; memory can still be saved" };
    const sessionId = manager.getSessionId(), leafId = manager.getLeafId();
    const sourceEntryIds = new Set(entries.map(entry => entry.id));
    const host = structuredClone(getHostSettings(ctx));
    const selected = selectedConfig(ctx, host);
    const selection = describeExtraction(ctx, selected, undefined, { cloneModel: true });
    if ("extractionError" in selection) {
      return { warning: `Cleanup skipped (${selection.extractionError}); memory can still be saved with original results` };
    }
    if (!selection.model.input.includes("text") || !selection.model.input.includes("image") && active.some(entry =>
      entry.messages.some(message => Array.isArray(message.content) && message.content.some(block => block.type === "image")))) {
      return { warning: "Cleanup skipped: extraction model cannot accept the source media; memory can still be saved" };
    }
    const frozen = { generation, sessionId, leafId,
      revision: memoryRevision(sessionId, leafId, entries), model: structuredClone(ctx.model), thinking: ctx.thinkingLevel, host,
      selected, fixed: structuredClone(fixed(ctx)) };
    const stale = () => {
      try {
        const branch = manager.getBranch();
        const edited = branch.slice(branch.findIndex(entry => entry.id === frozen.leafId) + 1)
          .some(entry => entry.type === "context_edit" && sourceEntryIds.has(entry.targetId));
        return signal.aborted || controller.signal.aborted || edited || frozen.generation !== generation || sessionUnconfirmed(manager) ||
          !revisionApplies(frozen.revision, manager.getSessionId(), manager.getLeafId(), manager.buildContextEntries(), branch) ||
          !isDeepStrictEqual(ctx.model, frozen.model) || ctx.thinkingLevel !== frozen.thinking || !isDeepStrictEqual(getHostSettings(ctx), frozen.host) ||
          !isDeepStrictEqual(selectedConfig(ctx), frozen.selected) || !isDeepStrictEqual(describeExtraction(ctx, frozen.selected), selection) ||
          !isDeepStrictEqual(fixed(ctx), frozen.fixed);
      } catch { return true; }
    };
    const controller = new AbortController();
    const timeout = AbortSignal.timeout(hostSettings?.uiCleanupTimeoutMs ?? 60_000);
    const combined = AbortSignal.any([signal, controller.signal, timeout]);
    uiRunning = controller;
    let callStartedAt: number | undefined;
    let observedResponse = false;
    try {
      const config = mainEngineConfig(frozen.selected.config, frozen.model, frozen.host.compaction);
      config.toolResultCleanup = true;
      const policy = await withCancellation(() => loadPolicy({ ...frozen.selected.config, ...(frozen.selected.configFile ? { configFile: frozen.selected.configFile } : {}) }), combined);
      if (controller.signal.aborted || stale()) return { stale: true };
      const extraction = { model: selection.model, ...(selection.thinking === undefined ? {} : { thinking: selection.thinking }), budget: selection.budget };
      const slotProvenance = deriveSlotProvenance(ctx.sessionManager.getBranch(), projected.active, proposal);
      const input = { slotProvenance, binding: { sessionId: frozen.sessionId, leafId: frozen.leafId ?? "", generation: String(generation) },
        model: frozen.model, ...(selection.thinking !== undefined ? { thinking: selection.thinking } : {}), fixed: frozen.fixed, memory: proposal, active: projected.active, priorCleanup: projected.cleanup,
        eligibleUsageEntryIds: eligibleUsageEntryIds(entries, projected.active), cleanupCandidateScope: semanticScope,
        policy, config, extraction };
      const plan = memoryPlan(frozen.fixed, frozen.model, config, input.memory.slots, undefined, extraction);
      const calibratedInput = { ...input, calibration: projectMaintenanceCalibration(ctx.sessionManager.getBranch(), input) };
      const resolved = resolveExtractionRequest(calibratedInput, cap => {
        const context = extractionContext(calibratedInput, 0, plan.organizingTarget, active, [], cap);
        const request = context.messages[0];
        if (request && Array.isArray(request.content)) request.content.push({ type: "text", text:
          `The user has already selected the exact proposed M above. Decide only eligible tool-result cleanup; do not revise M. Return add: [], update: [], remove: [], priority: every current slot ID once, required: [], and optional toolResultEdits. Current slot IDs: ${JSON.stringify(proposal.slots.map(s => s.id))}.` });
        return context;
      }, active);
      const thinkingMode = selection.inherited ? "inherited" : "explicit";
      maintenanceThinkingOptions(selection.model, selection.thinking, resolved.outputTokens, thinkingMode);
      admission.ensure(ctx, selection.model);
      callStartedAt = Date.now();
      const response = await withCancellation(() =>
        admission.complete(piComplete(ctx.modelRegistry, selection.thinking, thinkingMode))({ model: selection.model, context: resolved.context, outputTokens: resolved.outputTokens,
          ...(resolved.calibratedUndercountTokens > 0 ? { calibratedUndercountTokens: resolved.calibratedUndercountTokens } : {}), signal: combined }), combined);
      observedResponse = true;
      const wireCap = record(response) ? maintenanceWireOutputCap(response) : undefined;
      try { pi.events.emit("nunc:ui-cleanup-usage", { status: "response", model: { provider: selection.model.provider, id: selection.model.id },
        elapsedMs: Date.now() - callStartedAt, outputReserveTokens: resolved.outputTokens, outputCapTokens: wireCap === undefined ? resolved.outputCapTokens : wireCap, outputDesiredTokens: resolved.outputDesiredTokens, outputLimitedBy: resolved.outputLimitedBy, stopReason: record(response) ? response.stopReason : null,
        usage: record(response) ? response.usage : null }); } catch { /* Observation only. */ }
      if (stale()) return { stale: true };
      const usage = observeUsage(record(response) ? response.usage : undefined);
      validateExtractionResponseCapacity(calibratedInput, wireCap === undefined ? resolved : { ...resolved, outputCapTokens: wireCap }, usage);
      if (combined.aborted || !record(response) || response.role !== "assistant" || response.stopReason !== "stop" ||
          response.endTurn === false || response.deferred || response.errorMessage ||
          response.model !== selection.model.id || response.provider !== selection.model.provider || response.api !== selection.model.api ||
          (response.responseModel && response.responseModel !== selection.model.id) ||
          !Array.isArray(response.content) || response.content.some(b => !record(b) ||
            !((b.type === "text" && typeof b.text === "string") || (b.type === "thinking" && typeof b.thinking === "string")))) {
        return { warning: "Cleanup did not complete; memory can still be saved with original tool results" };
      }
      const text = response.content.filter(b => record(b) && b.type === "text").map(b => b.text).join("");
      const patch = parsePatch(JSON.parse(text), proposal);
      if (patch.add.length || patch.update?.length || patch.remove.length) return { warning: "Cleanup response changed frozen memory; memory saved without cleanup" };
      return { edits: patch.toolResultEdits ?? [], semanticCandidateScope: semanticScope };
    } catch (error) {
      if (callStartedAt !== undefined && !observedResponse) {
        try { pi.events.emit("nunc:ui-cleanup-usage", { status: "unknown", model: { provider: selection.model.provider, id: selection.model.id },
          elapsedMs: Date.now() - callStartedAt, usage: null }); } catch { /* Observation only. */ }
      }
      if (stale()) return { stale: true };
      const code = engineErrorCode(error);
      const detail = `${code ? `${code}: ` : ""}${error instanceof Error ? error.message : String(error)}`;
      return { warning: `Cleanup did not complete (${detail}); memory can still be saved with original results` };
    } finally {
      if (uiRunning === controller) uiRunning = undefined;
    }
  };
  const readHealth: typeof contextView.readHealth = (ctx, view) => {
    const health = contextView.readHealth(ctx, view);
    const { headroomAdvisory: headroom, runwayAdvisory: runway } = health;
    if (headroom?.source !== "measured" && !runway) return health;
    // Preserve the established notification labels without re-evaluating their conditions.
    const headroomSummary = headroom?.source === "measured"
      ? `Normal-trigger extraction estimate (${headroom.normalExtractionAtTrigger} tokens) exceeds the extraction input limit (${headroom.extractionInputLimit} tokens).`
      : headroom?.summary;
    const runwaySummary = runway && `Candidate post-compaction growth runway is narrow (${runway.growthTokens} tokens at trigger ${runway.effectiveTrigger}).`;
    const summary = health.routeFault ?? headroomSummary ?? runwaySummary;
    return { ...health, ...(headroom && headroomSummary ? { headroomAdvisory: { ...headroom, summary: headroomSummary } } : {}),
      ...(runway && runwaySummary ? { runwayAdvisory: { ...runway, summary: runwaySummary } } : {}),
      ...(summary === undefined ? {} : { activeWarningSummary: summary }) };
  };
  const ui = new NuncUi({ memory, context: { read: contextView.read, readHealth }, supported, prepareSave: prepareUiCleanup,
    onWriteHealth: (ctx, health) => reconcileHealth(ctx, health) });
  const emitDiagnostic = (ctx: ExtensionContext, message: string, level: "warning" | "info") => {
    try { pi.events.emit("nunc:diagnostic", { level, message }); } catch { /* Notification only. */ }
    try { if (ctx.hasUI) ctx.ui.notify(`Nunc: ${message}`, level); else console.error(`Nunc: ${message}`); } catch { /* Observation only. */ }
  };
  const noteWarning = (ctx: ExtensionContext, message: string) => {
    ui.noteDiagnostic("warning", message);
    emitDiagnostic(ctx, message, "warning");
  };
  const failAction = (ctx: ExtensionContext, message: string) => {
    ui.setTransientWarning(message);
    emitDiagnostic(ctx, message, "warning");
  };
  const reconcileHealth = (ctx: ExtensionContext, health: ContextHealth | undefined) => {
    if (!health) return;
    const previous = readinessEpisodes;
    readinessEpisodes = health.episodeKeys;
    const messages = { routeFault: health.routeFault, headroom: health.headroomAdvisory?.summary, runway: health.runwayAdvisory?.summary };
    for (const reason of ["routeFault", "headroom", "runway"] as const) {
      const key = health.episodeKeys[reason], message = messages[reason];
      if (key !== undefined && key !== previous[reason] && message !== undefined) noteWarning(ctx, message);
    }
  };
  const refreshHealth = (ctx: ExtensionContext) => reconcileHealth(ctx, ui.refresh(ctx));
  const unbindSettings = pi.events.on("nunc:host-settings", (value: unknown) => {
    if (typeof value !== "function") return;
    (value as HostSettingsBinding)(source => {
      hostSettings = source;
      const ctx = completionContext;
      if (!ctx) return; // The first session_start reads the bound source.
      invalidate();
      try { syncCleanupSetting(ctx); modelDiagnostics(ctx); }
      catch (error) { noteWarning(ctx, errorMessage(error)); }
      mainProjectionDiagnostic(ctx);
      refreshHealth(ctx);
    }, owner?.manager);
  });
  observeLayout = event => {
    if (event.observation.kind !== "maintenance" ||
        (attempt?.reported && attempt.attemptId === observedAttempt.getStore() && attempt.manager === event.ctx.sessionManager)) {
      contextView.observeAdmission(event);
    }
    if (event.observation.kind === "main") {
      if (event.observation.outcome === "reject") ui.setTransientWarning(`Admission ${event.observation.code ?? "reject"}`);
      else ui.recover();
    }
    reconcileHealth(event.ctx, ui.paintFooter(event.ctx));
  };
  const settleAttempt = (attemptId: string, status: "saved" | "failed") => {
    if (attempt?.attemptId !== attemptId || !memory.endFreeze(attemptId)) return;
    const current = attempt;
    attempt = undefined;
    clearInterval(current.observeIdle);
    if (current.reported) contextView.noteNative(status);
  };
  const unconfirmedHandoff = (ctx: ExtensionContext, current: NonNullable<typeof attempt>, message: string) => {
    const command = current.pending?.command;
    if (command) command.invocation.state = { kind: "PersistenceOrOwnershipUnconfirmed",
      diagnostic: `PersistenceOrOwnershipUnconfirmed: ${message}` };
    settleAttempt(current.attemptId, "failed");
    if (!command) failAction(ctx, message);
  };
  const settleIdleHandoff = (ctx: ExtensionContext) => {
    if (attempt?.pending && attempt.manager === ctx.sessionManager && attempt.sessionId === ctx.sessionManager.getSessionId() && ctx.isIdle()) {
      // Idle proves the writer is gone, not that the save succeeded.
      unconfirmedHandoff(ctx, attempt, "Native compaction ended before Nunc could confirm its prepared checkpoint");
      refreshHealth(ctx);
    }
  };
  const terminalAttempt = (ctx: ExtensionContext, reason: Reason) => {
    if (attempt?.reason === reason && attempt.manager === ctx.sessionManager && attempt.sessionId === ctx.sessionManager.getSessionId()) return attempt;
  };
  const matchesCheckpoint = (entry: ReturnType<ExtensionContext["sessionManager"]["getEntry"]>, pending: PendingCompaction) =>
    entry?.type === "compaction" && entry.fromHook === true && entry.firstKeptEntryId === (pending.firstKeptEntryId ?? entry.id) &&
    entry.summary === pending.summary && isDeepStrictEqual(entry.details, pending.details);
  pi.on("session_compact", (event, ctx) => {
    const current = terminalAttempt(ctx, event.reason);
    if (!current?.pending) return;
    const { attemptId, pending } = current;
    // Native events can report the first summary match, not the newly written
    // checkpoint. Reconcile against the selected branch and the attempt token.
    const checkpoint = ctx.sessionManager.getBranch().findLast(entry => entry.type === "compaction");
    const parentChanged = checkpoint?.parentId !== pending.preLeafId;
    const file = ctx.sessionManager.getSessionFile();
    const owned = matchesCheckpoint(checkpoint, pending) &&
      (pending.command?.invocation.kind !== "flush" || (!parentChanged && sessionFileExists(file)));
    admission.invalidateUsage();
    if (!owned) {
      unconfirmedHandoff(ctx, current, parentChanged && pending.command?.invocation.kind === "flush"
        ? "Checkpoint parent changed after extraction; later entries may already have been retired or a replacement checkpoint persisted."
        : "Native compaction did not match Nunc's prepared checkpoint; save ownership is unconfirmed");
      mainProjectionDiagnostic(ctx);
      refreshHealth(ctx);
      return;
    }
    if (pending.command) pending.command.invocation.state = { kind: "ConfirmedSaved", summary: pending.command.summary };
    settleAttempt(attemptId, "saved");
    const fallback = pending.details.mechanicalFallback;
    if (fallback) noteWarning(ctx, `${fallback.code}: ${fallback.message}; rolled window mechanically preserving current M (${pending.details.nunc.slots.length} slots) and recent K (@ ${fallback.firstKeptEntryId}) so session can continue`);
    else ui.recover();
    mainProjectionDiagnostic(ctx);
    refreshHealth(ctx);
  });
  pi.on("session_compact_failed", (event, ctx) => {
    if (event.aborted && !event.fromExtension && memory.noteForeignFailure(event.reason)) return;
    const current = terminalAttempt(ctx, event.reason);
    if (!current?.pending) return; // A running hook settles its own cancellation.
    const { pending } = current;
    const manager = ctx.sessionManager, leaf = manager.getLeafId();
    // Pi 1.7+ rolls failed native appends back. On older hosts, only the
    // failing extension-owned checkpoint can be the dirty native leaf.
    if (legacyHost && event.fromExtension && !event.aborted && leaf &&
        matchesCheckpoint(manager.getEntry(leaf), pending)) markUnconfirmed(manager, pending.preLeafId);
    unconfirmedHandoff(ctx, current, event.aborted ? "Native compaction was aborted before checkpoint confirmation"
      : `Native compaction failed${event.errorMessage ? `: ${event.errorMessage}` : " before checkpoint confirmation"}`);
    refreshHealth(ctx);
  });
  const modelDiagnostics = (ctx: ExtensionContext) => {
    const model = ctx.model;
    if (!model) return;
    const noteOnce = (kind: string, scope: Model<Api>, message: string) => {
      const key = JSON.stringify([kind, scope.provider, scope.id]);
      if (diagnosedModels.has(key)) return;
      diagnosedModels.add(key);
      noteWarning(ctx, message);
    };
    const selected = selectedConfig(ctx);
    const output = selected.config.extraction?.outputTokens;
    if (typeof output === "number") {
      const execution = describeExtraction(ctx, selected);
      if (!("extractionError" in execution)) {
        const { model: extractionModel } = execution;
        if (output === extractionModel.maxTokens) {
          noteOnce("extraction-output", extractionModel, `Explicit extraction.outputTokens=${output} reserves the full output capability. Remove the override to use automatic output planning. Settings were not changed.`);
        }
      }
    }
    if (selected.config.memory?.hardMaxTokens !== undefined) {
      noteOnce("memory-hard-limit", model, `Explicit memory.hardMaxTokens=${selected.config.memory.hardMaxTokens} may block required-memory maintenance. For an elastic organizing target, use memory.targetTokens and remove hardMaxTokens. Settings were not changed.`);
    }
    if (!omitsRouteOutputCap(model, ctx.modelRegistry) && model.maxTokens >= 0.8 * model.contextWindow) {
      noteOnce("catalog-output", model, "Oversized catalog output caps may trigger early provider rejections on dense inputs. Nunc applies a best-effort output-only clamp when safe headroom exists; native compaction still handles full-context limits.");
    }
  };
  const mainProjectionDiagnostic = (ctx: ExtensionContext) => {
    let advisory: { summary: string; diagnostic: string } | undefined;
    try {
      const model = ctx.model;
      if (model) {
        const config = configFor(ctx, model);
        const projected = project(ctx.sessionManager.buildContextEntries());
        const estimate = requestTokens(mainContext(fixed(ctx), projected.memory.slots, effectiveActive(projected, cleanupEnabled(ctx)), projected.mechanicalFallback), config.imageTokens) + config.main.extraInputTokens;
        const limit = mainAdmissionLimit(model, config.main);
        if (estimate > limit) advisory = {
          summary: `Main estimate: ${estimate} > ${limit} tokens`,
          diagnostic: `Selected model context estimate ${estimate} exceeds input limit ${limit}. Native automatic recovery may require compaction; success is not guaranteed. With automatic compaction disabled, compact explicitly or choose a larger model. This is a projection, not the next provider payload.`,
        };
      }
    } catch { /* No static projection is available. Admission remains independent. */ }
    if (ui.setProjectionAdvisory(advisory?.summary) && advisory) noteWarning(ctx, advisory.diagnostic);
  };
  const resetPath = (ctx: ExtensionContext) => {
    invalidate();
    if (attempt?.pending?.command) unconfirmedHandoff(ctx, attempt, "Session path changed before checkpoint confirmation");
    else if (attempt) settleAttempt(attempt.attemptId, "failed");
    if (owner) clearMemoryAnchors(owner.sessionId, owner.manager);
    owner = { manager: ctx.sessionManager, sessionId: ctx.sessionManager.getSessionId() };
    contextView.resetPath();
  };
  pi.on("session_start", (_event, ctx) => {
    completionContext = ctx;
    diagnosedModels.clear();
    readinessEpisodes = {};
    lastCleanupSetting = undefined;
    resetPath(ctx);
    ui.resetSession();
    try {
      supported(ctx);
      syncCleanupSetting(ctx);
      const memoryToolsEnabled = resolveMemoryTools({ ...mainSettings(getHostSettings(ctx)), cliFlag: pi.getFlag("nunc-memory-tools") });
      if (memoryToolsEnabled) registerMemoryTools();
      admission.ensure(ctx);
      modelDiagnostics(ctx);
    } catch (error) { noteWarning(ctx, error instanceof Error ? error.message : "Invalid startup configuration"); }
    mainProjectionDiagnostic(ctx);
    reconcileHealth(ctx, ui.attach(ctx));
  });
  // Pi 1.7 sends session_start for committed switch/fork operations; older
  // versions expose the separate commit events on the same public on API.
  if (legacyHost) {
    const onNavigation = pi.on.bind(pi) as unknown as (event: "session_switch" | "session_fork", handler: (event: unknown, ctx: ExtensionContext) => void) => void;
    for (const name of ["session_switch", "session_fork"] as const) onNavigation(name, (_event, ctx) => {
      completionContext = ctx;
      diagnosedModels.clear();
      readinessEpisodes = {};
      lastCleanupSetting = undefined;
      resetPath(ctx);
      ui.resetSession();
      try { modelDiagnostics(ctx); } catch (error) { noteWarning(ctx, errorMessage(error)); }
      mainProjectionDiagnostic(ctx);
      reconcileHealth(ctx, ui.attach(ctx));
    });
  }
  pi.on("session_tree", (_event, ctx) => {
    completionContext = ctx;
    resetPath(ctx);
    ui.recover();
    mainProjectionDiagnostic(ctx);
    refreshHealth(ctx);
  });
  pi.on("session_shutdown", (_event, ctx) => {
    completionContext = undefined;
    resetPath(ctx); owner = undefined; unbindSettings(); admission.close(ctx); ui.shutdown(ctx);
  });
  pi.on("model_select", (_event, ctx) => {
    completionContext = ctx;
    invalidate();
    try {
      admission.ensure(ctx);
      modelDiagnostics(ctx);
    } catch (error) { noteWarning(ctx, error instanceof Error ? error.message : "Cannot estimate selected model capacity"); }
    mainProjectionDiagnostic(ctx);
    refreshHealth(ctx);
  });
  pi.on("thinking_level_select", (_event, ctx) => { completionContext = ctx; invalidate(); refreshHealth(ctx); });
  pi.on("agent_settled", (_event, ctx) => { admission.settled(); refreshHealth(ctx); });
  pi.on("message_end", (event, ctx) => {
    if (ctx.hasUI) ui.paintFooter(ctx);
    if (event.message.role === "assistant") {
      const message = admission.finalized(event.message);
      if (message) return { message };
    }
  });
  pi.on("context", (event, ctx) => {
    // Pi puts the newest native checkpoint first, even when its kept range
    // includes earlier checkpoints. Keep that carrier once and every real K.
    try {
      admission.ensure(ctx);
      const sessionId = ctx.sessionManager.getSessionId();
      const entries = ctx.sessionManager.buildContextEntries();
      const projected = project(entries);
      const messages = withEffectiveMemory(event.messages, projected.memory, { sessionId, sessionManager: ctx.sessionManager, entries,
        decisions: projected.cleanup, enabled: syncCleanupSetting(ctx),
        ...(projected.mechanicalFallback ? { mechanicalFallback: projected.mechanicalFallback } : {}) });
      // Inspect Pi's public native mapping without changing real AgentMessages
      // that later context hooks still consume. Native user/assistant/toolResult
      // objects (and our carrier) survive conversion and witness this projection.
      const converted = convertToLlm(messages);
      const originals = new Set<object>(messages);
      if (ctx.model) {
        const memoryIndex = carrierIndexIn(converted);
        admission.bindProjection({
          sessionId, signal: ctx.signal, model: ctx.model, messages: converted,
          identityMessages: converted.filter(message => originals.has(message)),
          ...(projected.mechanicalFallback ? { mechanicalFallback: projected.mechanicalFallback } : {}),
          memory: projected.memory,
          ...(memoryIndex !== undefined ? { memoryIndex } : {}),
        });
      }
      return { messages };
    } catch (error) {
      noteWarning(ctx, error instanceof Error ? error.message : "Invalid memory projection");
      let seen = false;
      return { messages: event.messages.filter(m => {
        if (m.role === "assistant" && ["error", "aborted"].includes(m.stopReason)) return false;
        if (m.role !== "compactionSummary") return true;
        if (seen) return false;
        seen = true; return true;
      }) };
    }
  });
  pi.on("session_before_compact", async (event, ctx) => {
    const manager = ctx.sessionManager;
    const intent = commandInvocation;
    const cancel = (diagnostic: string) => {
      if (intent) intent.state = { kind: "CancelledBeforeHandoff", diagnostic };
      else failAction(ctx, diagnostic);
      return { cancel: true } as const;
    };
    if (intent) {
      // The invocation record is single-use, even if a host callback is replayed.
      if (intent.state.kind !== "armed") {
        if (attempt) memory.beginFreeze(attempt.attemptId, event.reason); // Track the foreign rejection.
        return { cancel: true };
      }
      if (event.reason !== "manual" || event.customInstructions !== intent.marker || generation !== intent.generation ||
          manager.getSessionId() !== intent.sessionId || manager.getLeafId() !== intent.leafId) {
        return cancel("CANCELLED: Command compaction invocation changed before Nunc could claim it");
      }
      intent.state = { kind: "claimed" };
    } else if (event.customInstructions && commandMarker.test(event.customInstructions)) {
      return cancel("CANCELLED: No active invocation for this command compaction marker");
    }
    const retention = intent?.kind === "flush" ? "none" : "rolling";
    const target = intent?.kind === "compact-for" ? intent.target : undefined;
    const attemptId = randomUUID();
    if (!memory.beginFreeze(attemptId, event.reason)) {
      const rejected = cancel("CANCELLED: Maintenance already active");
      refreshHealth(ctx);
      return rejected;
    }
    // Claim the command against its original generation, then sync only once
    // native preparation has entered the hook. A settings change invalidates
    // the old projection before we bind this attempt or install its controller.
    const cleanupSetting = (() => {
      try { return { enabled: syncCleanupSetting(ctx) } as const; }
      catch (error) { return { error } as const; }
    })();
    const binding = { sessionId: manager.getSessionId(), leafId: manager.getLeafId() ?? "", generation: String(generation) };
    const file = manager.getSessionFile();
    uiRunning?.abort();
    const controller = new AbortController();
    const current: NonNullable<typeof attempt> = { attemptId, manager, sessionId: manager.getSessionId(), reason: event.reason, controller, reported: false };
    attempt = current;
    const abort = () => controller.abort();
    event.signal.addEventListener("abort", abort, { once: true });
    if (event.signal.aborted) controller.abort();
    try {
      if (!ctx.model) throw new EngineError("CONFIG", "No current model");
      const entries = manager.buildContextEntries();
      const projected = project(entries);
      const sourceBranch = manager.getBranch();
      const slotProvenance = deriveSlotProvenance(sourceBranch, projected.active, projected.memory);
      const model = structuredClone(ctx.model), thinking = ctx.thinkingLevel, f = structuredClone(fixed(ctx));
      const preflightTarget = target ? {
        provider: target.model.provider, modelId: target.model.id,
        inputLimit: mainAdmissionLimit(target.model, target.config.main),
        plannedInputLimit: Math.min(target.config.triggerTokens, inputLimit(target.model, target.config.main)),
        growthReserve: target.config.growthTokens, estimatedInputTokens: null, fits: false,
      } : undefined;
      const { selected, host, config, selection, enabled } = (() => {
        let config: ReturnType<typeof mainEngineConfig> | undefined;
        let extraction: ReturnType<typeof describeExtraction> | undefined;
        try {
          if ("error" in cleanupSetting) throw cleanupSetting.error;
          const selected = selectedConfig(ctx), host = settings(ctx);
          config = mainEngineConfig(selected.config, model, event.preparation.settings);
          extraction = describeExtraction(ctx, selected, undefined, { cloneModel: true });
          return { selected, host, config, selection: extraction, enabled: cleanupSetting.enabled };
        } finally {
          contextView.beginMaintenance({ ctx, model, fixed: f, memory: projected.memory, active: projected.active, reason: event.reason, retention,
            ...(config ? { config } : {}), ...(extraction ? { extraction } : {}), ...(preflightTarget ? { target: preflightTarget } : {}), slotProvenance });
          current.reported = true;
        }
      })();
      if ("extractionError" in selection) throw new EngineError("CONFIG", selection.extractionError);
      supported(ctx);
      if (sessionUnconfirmed(manager)) throw new EngineError("CANCELLED", "Resource /reload does not reread the session file; resume or switchSession this file before writing");
      if (event.reason === "overflow" && admission.recoveryCancelled()) throw new EngineError("CANCELLED", "User cancelled the rejected request; no capacity recovery");
      if (!isDeepStrictEqual(host.compaction, event.preparation.settings)) throw new EngineError("CONFIG", "Host settings differ from preparation; reload settings before maintenance");
      if (retention === "none" && !sessionFileExists(file)) throw new EngineError("CONFIG", "Flush requires an existing session file");
      const extraction = { model: selection.model, thinkingMode: selection.inherited ? "inherited" : "explicit",
        budget: target ? { ...selection.budget, toolResults: "full" } : selection.budget } satisfies NonNullable<MaintenanceInput["extraction"]>;
      const sourceRevision = memoryRevision(binding.sessionId, manager.getLeafId(), entries);
      const sourceEntryIds = new Set(entries.map(entry => entry.id));
      const eligible = eligibleStarts(event.branchEntries, projected.active, projected.latestId);
      const opportunity = { enabled, scope: enabled ? compactionCleanupScope(projected.active, projected.cleanup) : [] };
      const active = structuredClone(projected.active);
      const verifyFrozen = (exactLeaf: boolean) => {
        if (sessionUnconfirmed(manager)) throw new EngineError("CANCELLED", "Resource /reload does not reread the session file; resume or switchSession this file before writing");
        const leaf = manager.getLeafId();
        const invalidated = () => new EngineError("CANCELLED", "Session, path, model, tools or configuration changed during maintenance; candidate discarded");
        if (controller.signal.aborted || event.signal.aborted || String(generation) !== binding.generation ||
            manager.getSessionId() !== binding.sessionId || manager.getSessionFile() !== file ||
            (exactLeaf && leaf !== binding.leafId) || (retention === "none" && !sessionFileExists(file))) throw invalidated();
        const currentEntries = manager.buildContextEntries();
        const currentProjection = project(currentEntries);
        const branch = manager.getBranch();
        // Only rolling mode may accept later D; edits to delivered source are never allowed.
        const editedSource = branch.slice(branch.findIndex(entry => entry.id === binding.leafId) + 1)
          .some(entry => entry.type === "context_edit" && sourceEntryIds.has(entry.targetId));
        if (editedSource || !revisionApplies(sourceRevision, manager.getSessionId(), leaf, currentEntries, branch) ||
            !isDeepStrictEqual({ ...currentProjection, active: [] }, { ...projected, active: [] }) ||
            !isDeepStrictEqual(ctx.model, model) || ctx.thinkingLevel !== thinking || !isDeepStrictEqual(fixed(ctx), f) ||
            !isDeepStrictEqual(selectedConfig(ctx), selected) || !isDeepStrictEqual(describeExtraction(ctx, selected), selection) ||
            !isDeepStrictEqual(settings(ctx), host) || cleanupEnabled(ctx) !== opportunity.enabled) throw invalidated();
        if (target && (!isDeepStrictEqual(ctx.modelRegistry.find(target.model.provider, target.model.id), target.model) ||
            !isDeepStrictEqual(mainEngineConfig(selected.config, target.model, getHostSettings(ctx, target.model).compaction), target.config))) {
          throw new EngineError("CANCELLED", "Target model or target settings changed during maintenance");
        }
        return { branch, currentProjection };
      };
      refreshHealth(ctx);
      // Freeze delivered R only. Pending/future D is neither observed nor consumed.
      const loaded = await withCancellation(() => loadPolicy({ ...selected.config, ...(selected.configFile ? { configFile: selected.configFile } : {}) }), controller.signal);
      const instructions = intent?.kind === "flush" ? intent.instructions : !intent ? event.customInstructions : undefined;
      const composedPolicy = { ...loaded, user: loaded.user + (instructions ? `\nAdditional user maintenance preferences:\n${instructions}` : "") };
      const policy = retention === "none" ? withTopicBoundaryFlushPolicy(composedPolicy) : composedPolicy;
      if (controller.signal.aborted) throw new EngineError("CANCELLED", "Maintenance cancelled");
      if (retention === "none") verifyFrozen(true);
      else if (getSessionModelOverride(manager, binding.sessionId) !== (selection.source === "override" ? selection.selector : undefined)) {
        throw new EngineError("CANCELLED", "Session model override changed during maintenance preparation");
      }
      config.toolResultCleanup = opportunity.enabled;
      const input: MaintenanceInput = { binding, retention, model, ...(selection.thinking !== undefined ? { thinking: selection.thinking } : {}), extraction, priorCleanup: projected.cleanup, slotProvenance, ...(target ? { target } : {}), fixed: f, memory: projected.memory, active,
        eligibleUsageEntryIds: eligibleUsageEntryIds(entries, active), eligibleKeptEntryIds: eligible, cleanupCandidateScope: opportunity.scope, policy, config, signal: controller.signal };
      const calibration = projectMaintenanceCalibration(manager.getBranch(), input);
      const maintenanceInput = { ...input, calibration };
      // maintain owns bounded transport retries; each call enters a fresh admission ALS scope.
      admission.ensure(ctx, selection.model);
      const result = await observedAttempt.run(attemptId, () => maintain(maintenanceInput, admission.complete(piComplete(ctx.modelRegistry, selection.thinking, extraction.thinkingMode))));
      if (attempt?.attemptId !== attemptId) return cancel("CANCELLED: Session path changed during maintenance; candidate discarded");
      if (current.reported) contextView.noteEngine(result);
      // Native subscription receipts/catalog estimates are not an observed USD bill.
      if (subscriptionBilling(selection.model, ctx.modelRegistry)) result.observations.usage.cost = null;
      try { pi.events.emit("nunc:maintenance", { reason: event.reason, willRetry: event.willRetry, result: structuredClone(result.ok ? result : { ok: false, code: result.code, message: result.message, observations: result.observations }) } satisfies MaintenanceEvent); } catch { /* Notification only. */ }
      let mechanicalFallback: MechanicalFallbackInfo | undefined;
      const candidate = result.ok ? result.candidate : !intent ? result.fallbackCandidate : undefined;
      // Rolling retains its binding/recovery diagnosis even on extraction failure.
      // Flush preserves the extraction diagnosis while fencing its evidence append.
      const rolling = retention === "rolling" ? verifyFrozen(false) : undefined;
      const failedExtraction = (failure: Extract<MaintenanceResult, { ok: false }>) => {
        try {
          const { branch } = rolling ?? verifyFrozen(true);
          const saved = maintenanceCalibrationRecord(maintenanceInput, failure);
          if (saved && !hasEquivalentCalibrationRecord(branchCalibrationRecords(branch), saved)) {
            const preLeafId = manager.getLeafId();
            try { pi.appendEntry(MAINTENANCE_CALIBRATION_TYPE, saved); }
            catch (error) { markUnconfirmed(manager, preLeafId); throw error; }
          }
        } catch (error) { if (retention === "rolling") throw error; }
        return cancel(`${failure.code}: ${failure.message}`);
      };
      if (!result.ok && !candidate) return failedExtraction(result);
      const { branch, currentProjection } = rolling ?? verifyFrozen(true);
      if (!candidate || (retention === "none" ? candidate.firstKeptEntryId !== null :
          candidate.firstKeptEntryId === null || !eligibleStarts(branch, currentProjection.active, currentProjection.latestId).includes(candidate.firstKeptEntryId))) {
        if (!result.ok) return failedExtraction(result);
        throw new EngineError("INPUT", "Candidate boundary is no longer host-visible");
      }
      if (!result.ok && result.fallbackCandidate) {
        mechanicalFallback = { code: "RESPONSE", message: result.message, retiredEntryCount: candidate.retiredEntryIds.length,
          firstKeptEntryId: result.fallbackCandidate.firstKeptEntryId };
        if (current.reported) contextView.noteFallback(mechanicalFallback, candidate);
      }
      const committedCalibration = maintenanceCalibrationRecord(maintenanceInput, result, candidate);
      const nextDecisions = candidate.toolResultCleanup?.persisted ?? candidate.toolResultCleanup?.applied ?? [];
      const summary = renderMemoryWithFallback(candidate.memory.slots, mechanicalFallback);
      const toolResultCleanup = sealDecisions(projected.active, nextDecisions);
      const accounting = result.observations.accounting!;
      const fit = result.observations.target;
      if (intent?.kind === "compact-for" && !fit) throw new EngineError("RESPONSE", "Targeted candidate lacks a fit observation");
      const completion = intent?.kind === "flush"
        ? `Saved flush: ${candidate.memory.slots.length} slots, ${candidate.retiredEntryIds.length} retired entries, main planning estimate ${accounting.mainBeforeTokens} -> ${accounting.mainAfterTokens} tokens.`
        : intent?.kind === "compact-for" && fit
          ? `Saved compaction for ${fit.provider}/${fit.modelId}: projected input ${fit.estimatedInputTokens}, planning limit ${fit.plannedInputLimit}, growth reserve ${fit.growthReserve}. Current model unchanged; switch manually. Later prompt/tools/input can change actual capacity.`
          : undefined;
      const details: CheckpointDetails = { nuncAttemptId: attemptId, nunc: candidate.memory, toolResultCleanup,
        ...(mechanicalFallback ? { mechanicalFallback } : {}), ...(committedCalibration ? { maintenanceCalibration: committedCalibration } : {}) };
      current.pending = { preLeafId: manager.getLeafId(), firstKeptEntryId: candidate.firstKeptEntryId,
        summary, details: structuredClone(details), ...(intent && completion ? { command: { invocation: intent, summary: completion } } : {}) };
      current.observeIdle = setInterval(() => settleIdleHandoff(ctx), 50);
      current.observeIdle.unref();
      // Pi accepts null in appendCompaction, but the hook result d.ts still says string.
      return { compaction: { summary, firstKeptEntryId: candidate.firstKeptEntryId as NonNullable<SessionBeforeCompactResult["compaction"]>["firstKeptEntryId"], tokensBefore: accounting.mainBeforeTokens,
        details } };
    } catch (error) {
      if (attempt?.attemptId === attemptId) {
        if (!current.reported) {
          let fallbackFixed: FixedContext = { systemPrompt: "", tools: [], toolState: "partial" };
          try { fallbackFixed = fixed(ctx); } catch { /* Preserve the preparation failure. */ }
          contextView.beginMaintenance({ ctx, model: ctx.model, fixed: fallbackFixed, memory: emptyMemory(), active: [], reason: event.reason, retention });
          current.reported = true;
        }
        contextView.noteInvalidated(error);
        const code = engineErrorCode(error);
        return cancel(`${code ? `${code}: ` : intent ? "CONFIG: " : ""}${errorMessage(error)}`);
      }
      return cancel("CANCELLED: Session path changed during maintenance; candidate discarded");
    } finally {
      if (attempt?.attemptId === attemptId && event.signal.aborted && event.reason !== "manual") admission.cancelRun();
      event.signal.removeEventListener("abort", abort);
      if (attempt?.attemptId === attemptId && !current.pending) {
        settleAttempt(attemptId, "failed");
        refreshHealth(ctx);
      }
    }
  });
  pi.registerShortcut("f7", { description: "Open Nunc overlay", handler: async ctx => {
    if (ctx.mode !== "tui") return;
    try {
      supported(ctx);
      await ui.openOverlay(ctx);
    } catch (error) { emitDiagnostic(ctx, errorMessage(error), "warning"); }
  } });
  const modelReport = (selection: ExtractionContextSelection) => {
    const source = selection.source === undefined ? "unknown source" : EXTRACTION_SOURCE_LABELS[selection.source];
    return "extractionError" in selection
      ? `Maintenance execution model: unresolved; thinking: unresolved (${source}). Extraction unavailable: ${selection.extractionError}`
      : `Maintenance execution model: ${modelLabel(selection.model)}; thinking: ${selection.thinking ?? "not set"} (${source})`;
  };
  const compactFromCommand = async (ctx: ExtensionCommandContext, mode: CommandMode) => {
    const manager = ctx.sessionManager;
    const invocation: CommandInvocation = { ...mode, marker: `${commandMarkerPrefix}${randomUUID()}`, sessionId: manager.getSessionId(),
      leafId: manager.getLeafId(), generation, state: { kind: "armed" } };
    commandInvocation = invocation;
    try {
      const hostResult = await new Promise<void>((resolve, reject) => ctx.compact({ customInstructions: invocation.marker,
        onComplete: () => resolve(), onError: reject })).then(() => ({ ok: true } as const), error => ({ ok: false, error } as const));
      if (attempt?.pending?.command?.invocation === invocation) {
        unconfirmedHandoff(ctx, attempt, "Native compaction ended before Nunc could confirm its prepared checkpoint");
      }
      switch (invocation.state.kind) {
        case "ConfirmedSaved":
          emitDiagnostic(ctx, invocation.state.summary, "info");
          if (!hostResult.ok) noteWarning(ctx, `Post-save observer warning: ${errorMessage(hostResult.error)}`);
          break;
        case "CancelledBeforeHandoff":
        case "PersistenceOrOwnershipUnconfirmed":
          failAction(ctx, invocation.state.diagnostic);
          ui.paintFooter(ctx);
          break;
        case "armed":
        case "claimed": {
          let diagnostic = hostResult.ok ? "CANCELLED: Command compaction has no confirmed result" : errorMessage(hostResult.error);
          if (invocation.state.kind === "armed" && diagnostic === "Nothing to compact (session too small)") {
            try {
              const keepRecent = getHostSettings(ctx).compaction.keepRecentTokens;
              if (keepRecent > 1) diagnostic += ` (effective keepRecentTokens: ${keepRecent}). Setting effective keepRecentTokens: 1 in settings.json lowers Pi's pre-hook gate and changes Nunc's unconfigured rolling target to min(32768, max(1, floor(H * 0.15))).`;
            } catch { /* Preserve the actual preparation error when settings cannot be read. */ }
          }
          failAction(ctx, diagnostic);
          ui.paintFooter(ctx);
          break;
        }
      }
    } finally { if (commandInvocation === invocation) commandInvocation = undefined; }
  };
  pi.registerCommand("nunc", { description: "Show memory/report, choose a maintenance model, compact for a target model, or flush a completed topic",
    getArgumentCompletions: prefix => {
      const ctx = completionContext;
      if (!ctx || !/^\s*(?:model|compact-for)\s/i.test(prefix)) return commandCompletions(prefix);
      let catalog: Model<Api>[] = [];
      try { catalog = ctx.modelRegistry.getAll(); } catch { /* Fixed candidates are still available. */ }
      try {
        if (/^\s*model\s/i.test(prefix)) {
          let selected: ReturnType<typeof selectedConfig>, host: ReturnType<typeof getHostSettings>;
          try { host = getHostSettings(ctx); selected = selectedConfig(ctx, host); }
          catch { return commandCompletions(prefix, catalog, { ctx, config: {} }); }
          const current = describeExtraction(ctx, selected);
          let staticTriggerBaseline: number | undefined;
          try {
            if (ctx.model) {
              const config = mainEngineConfig(selected.config, ctx.model, host.compaction);
              staticTriggerBaseline = Math.min(config.triggerTokens, inputLimit(ctx.model, config.main)) - config.main.extraInputTokens;
            }
          } catch { /* Unknown trigger does not suppress suggestions. */ }
          const extraExtractionInputTokens = selected.config.budget?.extraExtractionInputTokens ?? 0;
          return commandCompletions(prefix, catalog, { ctx, config: selected.config, extraExtractionInputTokens,
            ...(staticTriggerBaseline === undefined ? {} : { staticTriggerBaseline }), ...("extractionError" in current ? {} : { current }) });
        }
        return commandCompletions(prefix, catalog);
      } catch { return commandCompletions(prefix); }
    },
    handler: async (args, ctx) => {
    const mode = args.trim();
    if (mode === "model") {
      try {
        supported(ctx);
        const selection = describeExtraction(ctx);
        const health = readHealth(ctx);
        const fault = health.routeFault;
        const note = "extractionError" in selection ? undefined : fault ?? health.headroomAdvisory?.summary;
        emitDiagnostic(ctx, `${modelReport(selection)}${note ? `. ${note}` : ""}`, fault || "extractionError" in selection ? "warning" : "info");
      } catch (error) { emitDiagnostic(ctx, errorMessage(error), "warning"); }
      return;
    }
    if (mode === "details" || (!mode && ctx.mode !== "tui")) {
      try {
        supported(ctx);
        const snapshot = memory.read(ctx);
        const report = detailsLines({ view: contextView.read(ctx, snapshot), diagnostics: ui.recentDiagnostics(),
          currentWarning: ui.currentWarning(readHealth(ctx, snapshot)) ?? "none" });
        emitDiagnostic(ctx, report, "info");
      } catch (error) { emitDiagnostic(ctx, errorMessage(error), "warning"); }
      return;
    }
    try {
      const modelMatch = /^model\s+(.+)$/.exec(mode);
      if (modelMatch) {
        if (attempt || uiRunning || commandInvocation) throw new EngineError("INPUT", "Wait for active maintenance or cleanup to finish before switching Nunc model");
        supported(ctx);
        const manager = ctx.sessionManager, sessionId = manager.getSessionId();
        const selector = modelMatch[1]!;
        const selected = selectedConfig(ctx);
        const canonical = selector === "default" ? null : parseModelSelector(selector).canonical;
        const selection = canonical === null ? describeExtraction(ctx, selected, null)
          : resolveExtractionSelection(selected.config, ctx, canonical, { cloneModel: false });
        if ("extractionError" in selection) throw new EngineError("CONFIG", modelReport(selection));
        admission.ensure(ctx, selection.model);
        if (canonical === null) clearSessionModelOverride(manager, sessionId);
        else setSessionModelOverride(manager, sessionId, canonical);
        generation++;
        ui.recover();
        try { modelDiagnostics(ctx); } catch (error) { emitDiagnostic(ctx, `Model selection updated; diagnostics unavailable: ${errorMessage(error)}`, "warning"); }
        try { refreshHealth(ctx); } catch { /* Reporting cannot roll back a committed selection. */ }
        emitDiagnostic(ctx, modelReport(selection), "info");
        return;
      }
      const compactMatch = /^compact-for\s+(\S+)$/.exec(mode);
      const flushMatch = /^flush(?:\s+([\s\S]+))?$/.exec(mode);
      if (compactMatch || flushMatch) {
        const command = compactMatch ? "compact-for" : "flush";
        if (!ctx.isIdle() || ctx.hasPendingMessages() || attempt || uiRunning || commandInvocation) {
          throw new EngineError("INPUT", `Wait for an idle session without pending messages or active maintenance before ${command}`);
        }
        supported(ctx);
        if (flushMatch) {
          const manager = ctx.sessionManager;
          if (!manager.getBranch().some(entry => entry.type === "message" && (entry.message.role === "user" || entry.message.role === "assistant"))) {
            throw new EngineError("INPUT", "Flush requires a materialized user or assistant message on the selected branch");
          }
          const file = manager.getSessionFile();
          if (!sessionFileExists(file)) throw new EngineError("CONFIG", "Flush requires an existing session file");
          await compactFromCommand(ctx, { kind: "flush", instructions: flushMatch[1] ?? "" });
          return;
        }
        if (!ctx.model) throw new EngineError("CONFIG", "No current execution model");
        const name = compactMatch![1]!;
        const catalog = ctx.modelRegistry.getAll();
        const exact = catalog.find(m => `${m.provider}/${m.id}` === name);
        const matches = exact ? [exact] : catalog.filter(m => m.id === name);
        if (matches.length !== 1) throw new EngineError("CONFIG", matches.length ? "Ambiguous target; use provider/model-id" : `Unknown target model: ${name}`);
        const targetModel = structuredClone(matches[0]!);
        const selection = selectedConfig(ctx);
        const targetConfig = mainEngineConfig(selection.config, targetModel, getHostSettings(ctx, targetModel).compaction);
        await compactFromCommand(ctx, { kind: "compact-for", target: { model: targetModel, config: targetConfig } });
        return;
      }
      if (mode) {
        failAction(ctx, COMMAND_USAGE);
        ui.paintFooter(ctx);
        return;
      }
      supported(ctx);
      await ui.openOverlay(ctx);
    } catch (error) {
      if (mode) {
        const code = engineErrorCode(error);
        failAction(ctx, `${/^flush(?:\s|$)/.test(mode) && code ? `${code}: ` : ""}${errorMessage(error)}`);
        ui.paintFooter(ctx);
      } else emitDiagnostic(ctx, errorMessage(error), "warning");
    }
  } });
}

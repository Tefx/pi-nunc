import type { SettingsManager, EventBus, ExtensionContext, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import type { MaintenanceResult } from "../engine/index.js";
import { EngineError } from "../engine/validation.js";

type SettingsScope = ReturnType<SettingsManager["drainErrors"]>[number]["scope"];
const failedSettings = new WeakMap<SettingsManager, Map<SettingsScope, EngineError>>();
const activeReload = new WeakMap<SettingsManager, Map<SettingsScope, EngineError>>();
const reloading = new WeakMap<SettingsManager, Promise<void>>();

function replaceFailures(manager: SettingsManager, failures: Map<SettingsScope, EngineError>): void {
  if (failures.size) failedSettings.set(manager, failures);
  else failedSettings.delete(manager);
}

function drainHostSettingsErrors(manager: SettingsManager): EngineError | undefined {
  const issues = manager.drainErrors();
  const previous = failedSettings.get(manager);
  const reload = activeReload.get(manager);
  if (!issues.length && !previous && !reload) return;
  const failures = previous ?? new Map<SettingsScope, EngineError>();
  const projectTrusted = manager.isProjectTrusted();
  if (!projectTrusted) {
    failures.delete("project");
    reload?.delete("project");
  }
  for (const { scope, path, error } of issues) {
    if (scope === "project" && !projectTrusted) continue;
    const failure = new EngineError("CONFIG", `Cannot load ${scope} settings${path ? `: ${path}` : ""}: ${error.message}`, { cause: error });
    failures.set(scope, failure);
    reload?.set(scope, failure);
  }
  replaceFailures(manager, failures);
  return failures.get("global") ?? failures.get("project");
}

export function checkHostSettingsErrors(manager: SettingsManager): void {
  const failure = drainHostSettingsErrors(manager);
  if (failure) throw failure;
}

/** Recover a bound manager without guessing from disk or losing errors to readers. */
export function reloadHostSettings(manager: SettingsManager): Promise<void> {
  const previous = reloading.get(manager) ?? Promise.resolve();
  const pending = previous.catch(() => {}).then(async () => {
    await manager.flush();
    drainHostSettingsErrors(manager);
    const failures = new Map<SettingsScope, EngineError>();
    activeReload.set(manager, failures);
    try {
      await manager.reload();
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      failures.set("global", new EngineError("CONFIG", `Cannot load global settings: ${detail}`, { cause: error }));
      throw error;
    } finally {
      drainHostSettingsErrors(manager);
      activeReload.delete(manager);
      replaceFailures(manager, failures);
    }
  }).finally(() => {
    if (reloading.get(manager) === pending) reloading.delete(manager);
  });
  reloading.set(manager, pending);
  return pending;
}
export { SUPPORTED_PI_RANGE, isSupportedPiVersion, assertSupportedPiVersion } from "./compat.js";
export { parseConfig, readConfig, engineConfig, type NuncConfig, parseNuncSettings, validateNuncSettings, resolveMemoryTools, resolveToolResultCleanup, type NuncSettings } from "./config.js";
export { deriveSlotProvenance, project, eligibleStarts, withEffectiveMemory, carrierIndexIn, isNuncCarrier, peekMemoryAnchor, currentMemoryIndex, clearMemoryAnchors, MANUAL_MEMORY_TYPE, memoryRevision, revisionApplies } from "./projection.js";
export { createMemorySurface, memorySurface, type MemorySurface, type MemoryView, type ManualSaveResult, type MemoryPatchParams, type MemoryPatchResult, type MemoryBudgetView, type MemoryFreeze } from "./manual.js";
export { createContextSurface, contextSurface, type ContextSurface, type ContextView, type CurrentContext, type LastMainContext, type LastMaintenanceContext, type ContextLayout, type ContextBudget, type ToolsLayer, type ToolDefinitionView } from "./context.js";

/** Optional public settings source for component fixtures; stock CLI uses its settings. */
export interface HostSettingsSource {
  readSettings: (model?: ExtensionContext["model"]) => {
    compaction: ReturnType<SettingsManager["getCompactionSettings"]>;
    blockImages: boolean;
    nunc?: unknown;
  };
  uiCleanupTimeoutMs?: number;
  getGlobalSettings?: () => Record<string, unknown>;
  getProjectSettings?: () => Record<string, unknown>;
  isProjectTrusted?: () => boolean;
}
export interface MaintenanceEvent { reason: SessionBeforeCompactEvent["reason"]; willRetry: boolean; result: MaintenanceResult }

/** Call after resource loading, before bindExtensions, again after each reload.
 * The bus must be the loader's eventBus. No settings or session writes occur here.
 */
export type HostSettingsBinding = (install: (source: HostSettingsSource) => void, owner?: ExtensionContext["sessionManager"]) => void;

export function bindHostSettings(bus: EventBus, manager: SettingsManager, options: { uiCleanupTimeoutMs?: number; sessionManager?: ExtensionContext["sessionManager"] } = {}): void {
  // Collect before installing: broadcasting a source on a shared bus would
  // silently change the settings of every listening session.
  const matches: ((source: HostSettingsSource) => void)[] = [];
  const reply: HostSettingsBinding = (install, owner) => {
    if (!options.sessionManager || options.sessionManager === owner) matches.push(install);
  };
  bus.emit("nunc:host-settings", reply);
  if (matches.length !== 1) throw new EngineError("CONFIG", "Host settings require exactly one Nunc owner on this bus; select the live session manager on a shared bus");
  // Install even when settings are invalid; reads report CONFIG without aborting startup.
  matches[0]!({
    ...(options.uiCleanupTimeoutMs !== undefined ? { uiCleanupTimeoutMs: options.uiCleanupTimeoutMs } : {}),
    readSettings: model => {
      checkHostSettingsErrors(manager);
      const g = manager.getGlobalSettings() as Record<string, unknown>;
      const p = manager.getProjectSettings() as Record<string, unknown>;
      return {
        compaction: manager.getCompactionSettings(model),
        blockImages: manager.getBlockImages(),
        nunc: (manager.isProjectTrusted() ? p.nunc : undefined) ?? g.nunc,
      };
    },
    getGlobalSettings: () => manager.getGlobalSettings() as Record<string, unknown>,
    getProjectSettings: () => manager.getProjectSettings() as Record<string, unknown>,
    isProjectTrusted: () => manager.isProjectTrusted(),
  } satisfies HostSettingsSource);
}

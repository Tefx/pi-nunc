import type { SettingsManager, EventBus, ExtensionContext, SessionBeforeCompactEvent } from "@earendil-works/pi-coding-agent";
import type { MaintenanceResult } from "../engine/index.js";
import { EngineError } from "../engine/validation.js";

export { SUPPORTED_PI_RANGE, isSupportedPiVersion, assertSupportedPiVersion } from "./compat.js";
export { parseConfig, readConfig, engineConfig, extractionBudget, mergeSettingsConfig, resolveExtractionModel, resolveExtractionSelection,
  parseNuncSettings, validateNuncSettings, resolveMemoryTools, resolveToolResultCleanup,
  parseModelSelector, getSessionModelOverride, setSessionModelOverride, clearSessionModelOverride,
  type NuncConfig, type NuncSettings, type ExtractionConfig, type ExtractionModelContext, type ExtractionSelection,
  type HostCompactionSettings, type ParsedModelSelector } from "./config.js";
export { deriveSlotProvenance, project, eligibleStarts, withEffectiveMemory, carrierIndexIn, isNuncCarrier, peekMemoryAnchor, currentMemoryIndex, clearMemoryAnchors, MANUAL_MEMORY_TYPE, memoryRevision, revisionApplies } from "./projection.js";
export { createMemorySurface, memorySurface, type MemorySurface, type MemoryView, type ManualSaveResult, type MemoryPatchParams, type MemoryPatchResult, type MemoryBudgetView, type MemoryFreeze } from "./manual.js";
export { createContextSurface, contextSurface, type ContextSurface, type ContextObserver, type ContextView, type ExtractionContextSelection, type MaintenanceStart, type CurrentContext, type LastMainContext, type LastMaintenanceContext, type ContextLayout, type ContextBudget, type ToolsLayer, type ToolDefinitionView } from "./context.js";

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
  const getGlobalSettings = () => manager.getGlobalSettings() as Record<string, unknown>;
  const getProjectSettings = () => manager.getProjectSettings() as Record<string, unknown>;
  matches[0]!({
    ...(options.uiCleanupTimeoutMs !== undefined ? { uiCleanupTimeoutMs: options.uiCleanupTimeoutMs } : {}),
    readSettings: model => ({
      compaction: manager.getCompactionSettings(model),
      blockImages: manager.getBlockImages(),
      nunc: (manager.isProjectTrusted() ? getProjectSettings().nunc : undefined) ?? getGlobalSettings().nunc,
    }),
    getGlobalSettings,
    getProjectSettings,
    isProjectTrusted: () => manager.isProjectTrusted(),
  });
}

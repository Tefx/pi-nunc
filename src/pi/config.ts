import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { clampThinkingLevel } from "@earendil-works/pi-ai/compat";
import { getAgentDir, SettingsManager, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { EngineConfig } from "../engine/index.js";
import { extractionOutputPlan, inputLimit, omitsSerializedOutputCap, outputFloor } from "../engine/accounting.js";
import { maintenanceThinkingOptions } from "../engine/pi-model.js";
import { EngineError, validateConfig, validateExtractionBudget } from "../engine/validation.js";

const thinkingLevels: ReadonlySet<string> = new Set<ModelThinkingLevel>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
function isThinkingLevel(value: string): value is ModelThinkingLevel { return thinkingLevels.has(value); }

export interface ExtractionConfig {
  toolResults?: "auto" | "full";
  headTailChars?: number;
  outputTokens?: number | "auto";
}

export interface NuncConfig {
  model?: string;
  models?: string[];
  policyFile?: string;
  memory?: { fraction?: number; maxTokens?: number; targetTokens?: number; hardMaxTokens?: number };
  rolling?: { keepRecentFraction?: number; targetTokens?: number };
  extraction?: ExtractionConfig;
  budget?: { safetyTokens?: number; growthTokens?: number; extraMainInputTokens?: number; extraExtractionInputTokens?: number; inputLimit?: number; imageTokens?: number };
}
function object(value: unknown, keys: string[] | undefined, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new EngineError("CONFIG", `${label} must be an object`);
  if (keys) for (const key of Object.keys(value)) if (!keys.includes(key)) throw new EngineError("CONFIG", `Unknown ${label}.${key}`);
  return value as Record<string, unknown>;
}
export type ParsedModelSelector =
  | { kind: "session"; canonical: string; thinking?: ModelThinkingLevel }
  | { kind: "model"; canonical: string; provider: string; rest: string };

export function parseModelSelector(value: unknown, label = "model selector"): ParsedModelSelector {
  if (typeof value === "string") {
    const raw = value.trim();
    if (raw === "session") return { kind: "session", canonical: raw };
    if (raw.startsWith("session:")) {
      const thinking = raw.slice("session:".length);
      if (!isThinkingLevel(thinking)) throw new EngineError("CONFIG", `Invalid ${label}: invalid thinking level "${thinking}" in "${raw}"`);
      return { kind: "session", canonical: raw, thinking };
    }
    const slash = raw.indexOf("/");
    if (slash >= 0) {
      const provider = raw.slice(0, slash).trim();
      const rest = raw.slice(slash + 1).trim();
      // Colons inside a model ID are legal; only the catalog can disambiguate.
      if (provider && rest && !/\s/.test(provider) && !/\s|^:|::|:$/.test(rest)) {
        return { kind: "model", canonical: `${provider}/${rest}`, provider, rest };
      }
    }
  }
  throw new EngineError("CONFIG", `Invalid ${label}: expected "session[:thinking]" or "<provider>/<model-id>[:thinking]" without internal whitespace or empty colon segments`);
}

const overrideKey = Symbol.for("pi-nunc.session-model-overrides.v1");
const overrideHost: typeof globalThis & { [overrideKey]?: WeakMap<object, Map<string, string>> } = globalThis;
const sessionModelOverrides = overrideHost[overrideKey] ??= new WeakMap();

export function getSessionModelOverride(sessionManager: object, sessionId: string): string | undefined {
  return sessionModelOverrides.get(sessionManager)?.get(sessionId);
}

export function setSessionModelOverride(sessionManager: object, sessionId: string, selector: string): string {
  const { canonical } = parseModelSelector(selector);
  let sessions = sessionModelOverrides.get(sessionManager);
  if (!sessions) sessionModelOverrides.set(sessionManager, sessions = new Map());
  sessions.set(sessionId, canonical);
  return canonical;
}

export function clearSessionModelOverride(sessionManager: object, sessionId: string): boolean {
  const sessions = sessionModelOverrides.get(sessionManager);
  if (!sessions?.delete(sessionId)) return false;
  if (!sessions.size) sessionModelOverrides.delete(sessionManager);
  return true;
}

const configSections = {
  memory: ["fraction", "maxTokens", "targetTokens", "hardMaxTokens"], rolling: ["keepRecentFraction", "targetTokens"],
  extraction: ["toolResults", "headTailChars", "outputTokens"],
  budget: ["safetyTokens", "growthTokens", "extraMainInputTokens", "extraExtractionInputTokens", "inputLimit", "imageTokens"],
} satisfies Record<string, string[]>;

export function parseConfig(value: unknown): NuncConfig {
  const root = { ...object(value, ["model", "models", "policyFile", "memory", "rolling", "extraction", "budget"], "nunc") };
  if (root.model !== undefined) root.model = parseModelSelector(root.model, "nunc.model").canonical;
  if (root.models !== undefined) {
    if (!Array.isArray(root.models)) throw new EngineError("CONFIG", "Invalid nunc.models: expected an array of model selectors");
    root.models = [...new Set(Array.from(root.models, (value: unknown, index) => parseModelSelector(value, `nunc.models[${index}]`).canonical))];
  }
  if (root.policyFile !== undefined && (typeof root.policyFile !== "string" || !root.policyFile.trim())) throw new EngineError("CONFIG", "policyFile must be a nonempty path");
  for (const [section, keys] of Object.entries(configSections)) {
    if (root[section] === undefined) continue;
    const fields = { ...object(root[section], keys, section) };
    for (const [key, v] of Object.entries(fields)) {
      if (v === undefined) continue;
      const valid = key === "toolResults" ? v === "auto" || v === "full"
        : key === "outputTokens" && v === "auto" ? true
        : key === "fraction" ? typeof v === "number" && v >= 0 && v < 1
        : key === "keepRecentFraction" ? typeof v === "number" && v > 0 && v < 1
        : typeof v === "number" && Number.isSafeInteger(v) && (key.startsWith("extra") ? v >= 0 : v > 0);
      if (!valid) throw new EngineError("CONFIG", `Invalid ${section}.${key}`);
    }
    root[section] = fields;
  }
  return root as NuncConfig; // The canonical model list and validated scalar sections are already detached.
}
export function readConfig(flag: unknown, cwd: string, settings: { projectNunc?: unknown; globalNunc?: unknown; projectTrusted?: boolean } = {}): { config: NuncConfig; configFile?: string } {
  if (flag === undefined) {
    const [global, project] = parseSettingsLayers(settings);
    const { memoryTools: _memoryTools, toolResultCleanup: _cleanup, ...config } = mergeSettingsConfig(global, project);
    if (config.policyFile !== undefined && !isAbsolute(config.policyFile)) config.policyFile = resolve(cwd, config.policyFile);
    return { config };
  }
  if (typeof flag !== "string" || !flag.trim()) throw new EngineError("CONFIG", "--nunc-config requires a path");
  const configFile = isAbsolute(flag) ? flag : resolve(cwd, flag);
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(configFile));
    return { config: parseConfig(JSON.parse(text)), configFile };
  } catch (cause) {
    if (cause instanceof EngineError) throw cause;
    throw new EngineError("CONFIG", `Cannot load Nunc configuration: ${configFile}`, { cause });
  }
}
function splitModelThinking(rest: string) {
  const colon = rest.lastIndexOf(":");
  return colon > 0 ? { base: rest.slice(0, colon), suffix: rest.slice(colon + 1) } : undefined;
}

// Without a catalog, only a selector that cannot name this model is known to
// have a separate extraction budget. Exact colon-bearing IDs still count.
function configuredExtractionIdentity(config: NuncConfig, model: Model<Api>) {
  if (config.model === undefined) return;
  const selector = parseModelSelector(config.model, "nunc.model");
  if (selector.kind === "session") return;
  const { provider, rest } = selector;
  if (provider === model.provider) {
    if (rest === model.id) return;
    const split = splitModelThinking(rest);
    if (split?.base === model.id && isThinkingLevel(split.suffix)) return;
  }
  return selector;
}

export type ExtractionModelContext = Pick<ExtensionContext, "model"> & {
  modelRegistry: Pick<ExtensionContext["modelRegistry"], "getAll">;
  sessionManager?: Pick<ExtensionContext["sessionManager"], "getSessionId">;
};

function resolvePhysicalSelection(config: NuncConfig, ctx: ExtractionModelContext, overrideSelector?: string):
  Pick<ExtractionSelection, "model" | "source" | "selector" | "configuredModel" | "configuredThinking"> {
  const manager = ctx.sessionManager;
  const override = overrideSelector ?? (manager && getSessionModelOverride(manager, manager.getSessionId()));
  const source = override !== undefined ? "override" : config.model !== undefined ? "config" : "default";
  const raw = override ?? config.model;
  const parsed = raw === undefined ? undefined : parseModelSelector(raw, source === "config" ? "nunc.model" : "model selector");
  let model = ctx.model;
  let configuredModel: string | undefined;
  let configuredThinking: ModelThinkingLevel | undefined;
  if (parsed?.kind === "model") {
    const { provider, rest } = parsed;
    let catalog: Model<Api>[] | undefined;
    const find = (id: string) => ctx.model?.provider === provider && ctx.model.id === id ? ctx.model
      : (catalog ??= ctx.modelRegistry.getAll()).find(candidate => candidate.provider === provider && candidate.id === id);
    model = find(rest);
    if (!model) {
      const split = splitModelThinking(rest);
      if (split && (model = find(split.base))) {
        if (!isThinkingLevel(split.suffix)) throw new EngineError("CONFIG", `Invalid thinking level "${split.suffix}" in model selector "${raw}"`);
        configuredThinking = split.suffix;
      } else throw new EngineError("CONFIG", `Unknown extraction model: ${parsed.canonical}`);
    }
    configuredModel = `${model.provider}/${model.id}`;
  } else if (parsed) {
    configuredModel = "session";
    configuredThinking = parsed.thinking;
  }
  if (!model) throw new EngineError("CONFIG", "No session model selected for extraction");
  if (model.api === "pi-virtual") throw new EngineError("CONFIG", "Extraction requires a physical model, not a pi-virtual model");
  return { model, source, selector: parsed?.canonical, configuredModel, configuredThinking };
}

/** Resolve just the physical model, independently of thinking and budget validation. */
export function resolveExtractionModel(config: NuncConfig, ctx: ExtractionModelContext, overrideSelector?: string): Model<Api> {
  return resolvePhysicalSelection(config, ctx, overrideSelector).model;
}

function sharedBudget(config: NuncConfig) {
  return { safetyTokens: config.budget?.safetyTokens ?? 1024, ...(config.budget?.inputLimit === undefined ? {} : { inputLimit: config.budget.inputLimit }) };
}

function makeExtractionBudget(config: NuncConfig, model: Model<Api>, uncapped: boolean, configuredOutput: number | "auto" | undefined): EngineConfig["extraction"] {
  const outputAuto = typeof configuredOutput !== "number";
  return { ...sharedBudget(config), outputTokens: outputAuto ? Math.min(8192, model.maxTokens) : configuredOutput,
    ...(outputAuto ? { outputAuto: true } : {}), ...(uncapped ? { outputUncapped: true } : {}),
    extraInputTokens: config.budget?.extraExtractionInputTokens ?? 0, toolResults: config.extraction?.toolResults ?? "auto", headTailChars: config.extraction?.headTailChars ?? 200 };
}

export function extractionBudget(config: NuncConfig, executionModel: Model<Api>, uncapped = omitsSerializedOutputCap(executionModel)): EngineConfig["extraction"] {
  const budget = makeExtractionBudget(config, executionModel, uncapped, config.extraction?.outputTokens);
  validateExtractionBudget(budget);
  inputLimit(executionModel, budget);
  return budget;
}

export interface ExtractionSelection {
  model: Model<Api>;
  thinking: ModelThinkingLevel | undefined;
  budget: EngineConfig["extraction"];
  source: "override" | "config" | "default";
  selector: string | undefined;
  configuredModel: string | undefined;
  configuredThinking: ModelThinkingLevel | undefined;
  inherited: boolean;
}

/** By default detach the model for maintenance; cloneModel: false borrows it for synchronous inspection only. */
export function resolveExtractionSelection(config: NuncConfig, ctx: ExtractionModelContext & Pick<ExtensionContext, "thinkingLevel">,
  overrideSelector?: string, { cloneModel = true }: { cloneModel?: boolean } = {}): ExtractionSelection {
  const selection = resolvePhysicalSelection(config, ctx, overrideSelector);
  const model = cloneModel ? structuredClone(selection.model) : selection.model;
  const { configuredThinking } = selection;
  const inherited = configuredThinking === undefined;
  let thinking = configuredThinking ?? ctx.thinkingLevel;
  let budget: EngineConfig["extraction"];
  try {
    budget = extractionBudget(config, model);
  } catch (error) {
    if (error instanceof EngineError && error.code === "CAPACITY") throw new EngineError("CONFIG", error.message, { cause: error });
    throw error;
  }
  if (!inherited) {
    maintenanceThinkingOptions(model, configuredThinking, budget.outputAuto ? extractionOutputPlan(model, budget).desired : budget.outputTokens, "explicit");
  } else if (selection.model !== ctx.model) {
    thinking = model.reasoning && thinking !== undefined ? clampThinkingLevel(model, thinking) : undefined;
    // OpenAI-family raw adapters implement off by omitting the effort option.
    // An empty options object on any other route means no raw thinking control.
    const offByOmission = thinking === "off" && ["openai-completions", "openai-responses", "openai-codex-responses", "azure-openai-responses"].includes(model.api);
    if (!offByOmission && Object.keys(maintenanceThinkingOptions(model, thinking, budget.outputTokens)).length === 0) thinking = undefined;
  }
  return { ...selection, model, thinking, budget, inherited };
}

export interface HostCompactionSettings { reserveTokens: number; keepRecentTokens: number }
export function engineConfig(config: NuncConfig, model: Model<Api>, settings: HostCompactionSettings, uncapped = omitsSerializedOutputCap(model)): EngineConfig {
  const triggerTokens = model.contextWindow - settings.reserveTokens;
  if (!Number.isSafeInteger(settings.reserveTokens) || settings.reserveTokens <= 0 || triggerTokens <= 0 ||
      !Number.isSafeInteger(settings.keepRecentTokens) || settings.keepRecentTokens < 0 || settings.keepRecentTokens >= triggerTokens) {
    throw new EngineError("CONFIG", "Pi reserveTokens must leave a positive H, and 0 <= keepRecentTokens < H; lower keepRecentTokens with an earlier trigger");
  }
  // These native streamSimple adapters clamp output to remaining context:
  // Google uses buildBaseOptions; Anthropic reclamps after thinking adjustment.
  // Keep their defaults; input admission must not subtract the full output cap.
  // Uncapped routes use planning headroom too, without claiming an output cap.
  // Other adapters retain fixed-reserve accounting until context sizing is verified.
  const nativeContextOutput = omitsSerializedOutputCap(model) ||
    ["openai-completions", "openai-responses", "openai-codex-responses", "azure-openai-responses", "anthropic-messages",
      "google-generative-ai", "google-vertex", "mistral-conversations", "bedrock-converse-stream"].includes(model.api);
  const mainOutput = model.maxTokens;
  const mainReserve = Math.min(mainOutput, Math.max(outputFloor(model), settings.reserveTokens));
  // A separate execution model gets its own budget when resolved. Keep a
  // session-compatible default here for callers that still need EngineConfig.
  const extraction = configuredExtractionIdentity(config, model)
    ? makeExtractionBudget(config, model, uncapped, undefined)
    : extractionBudget(config, model, uncapped);
  const result: EngineConfig = {
    triggerTokens,
    memory: { fraction: config.memory?.fraction ?? 0.1, targetTokens: config.memory?.targetTokens ?? 8192,
      ...(config.memory?.hardMaxTokens === undefined ? {} : { hardMaxTokens: config.memory.hardMaxTokens }),
      ...(config.memory?.maxTokens === undefined ? {} : { maxTokens: config.memory.maxTokens }) },
    keepRecentFraction: config.rolling?.keepRecentFraction ?? 0.5,
    ...(config.rolling?.targetTokens !== undefined ? { keepRecentTargetTokens: config.rolling.targetTokens }
      : config.rolling?.keepRecentFraction === undefined ? { keepRecentTargetTokens: settings.keepRecentTokens > 1 ? Math.max(1, settings.keepRecentTokens) : Math.min(32768, Math.max(1, Math.floor(triggerTokens * 0.15))) } : {}),
    ...(config.rolling?.keepRecentFraction === undefined ? { keepRecentTokens: settings.keepRecentTokens } : {}),
    hostKeepRecentTokens: settings.keepRecentTokens,
    growthTokens: config.budget?.growthTokens ?? 1024,
    main: { ...sharedBudget(config), outputTokens: mainOutput, ...(nativeContextOutput ? { nativeOutputReserve: mainReserve } : {}), extraInputTokens: config.budget?.extraMainInputTokens ?? 0 },
    extraction,
    ...(config.budget?.imageTokens === undefined ? {} : { imageTokens: config.budget.imageTokens }),
  };
  validateConfig(result);
  return result;
}

export interface NuncSettings extends NuncConfig {
  /** Enables both memory tools, including selected-branch read-only history lookup; default false. */
  memoryTools?: boolean;
  toolResultCleanup?: boolean;
}

function definedFields<T extends object>(value: T): Partial<T> {
  const fields: Partial<T> = { ...value };
  for (const key in fields) {
    if (Object.hasOwn(fields, key) && fields[key] === undefined) delete fields[key];
  }
  return fields;
}

/** Merge parsed settings from global and trusted project layers. */
export function mergeSettingsConfig(global: NuncSettings, project: NuncSettings): NuncSettings {
  const merged: NuncSettings = { ...definedFields(global), ...definedFields(project) };
  for (const section of ["memory", "rolling", "extraction", "budget"] as const) {
    const base = global[section], override = project[section];
    if (base !== undefined || override !== undefined) merged[section] = { ...definedFields(base ?? {}), ...definedFields(override ?? {}) };
  }
  return merged;
}

export function loadSettingsManager(cwd: string, projectTrusted: boolean, agentDir = getAgentDir()): SettingsManager {
  const manager = SettingsManager.create(cwd, agentDir, { projectTrusted });
  const failure = manager.drainErrors().find(issue => issue.scope === "global" || projectTrusted);
  if (failure) {
    throw new EngineError("CONFIG", `Cannot load ${failure.scope} settings.json${failure.path ? ` (${failure.path})` : ""}: ${failure.error.message}`, { cause: failure.error });
  }
  return manager;
}

interface SettingsLayers {
  projectTrusted?: boolean;
  projectNunc?: unknown;
  globalNunc?: unknown;
  /** True when --nunc-config owns the engine configuration. */
  configShadowed?: boolean;
}

export function parseNuncSettings(value: unknown, label: string = "settings.json: nunc", configShadowed = false): NuncSettings {
  if (value === undefined) return {};
  const obj = object(value, configShadowed ? undefined :
    ["memoryTools", "toolResultCleanup", "model", "models", "rolling", "memory", "extraction", "budget", "policyFile"], label);
  const { memoryTools, toolResultCleanup, ...config } = obj;
  const parsed = configShadowed ? {} : parseConfig(config);
  if (memoryTools !== undefined && typeof memoryTools !== "boolean") {
    throw new EngineError("CONFIG", `Invalid ${label}.memoryTools: expected boolean, got ${typeof memoryTools}`);
  }
  if (toolResultCleanup !== undefined && typeof toolResultCleanup !== "boolean") {
    throw new EngineError("CONFIG", `Invalid ${label}.toolResultCleanup: expected boolean, got ${typeof toolResultCleanup}`);
  }
  return { ...parsed, ...(memoryTools === undefined ? {} : { memoryTools }),
    ...(toolResultCleanup === undefined ? {} : { toolResultCleanup }) };
}

function parseSettingsLayers(settings: SettingsLayers): [global: NuncSettings, project: NuncSettings] {
  return [parseNuncSettings(settings.globalNunc, "global settings.json: nunc", settings.configShadowed),
    settings.projectTrusted === true ? parseNuncSettings(settings.projectNunc, "project settings.json: nunc", settings.configShadowed) : {}];
}

export function validateNuncSettings(settings: SettingsLayers): void {
  parseSettingsLayers(settings);
}

function resolveNuncSetting<K extends "memoryTools" | "toolResultCleanup">(options: SettingsLayers, key: K): NuncSettings[K] | undefined {
  const [global, project] = parseSettingsLayers(options);
  return project[key] ?? global[key];
}

export function resolveToolResultCleanup(options: SettingsLayers): boolean {
  return resolveNuncSetting(options, "toolResultCleanup") ?? true;
}

export function resolveMemoryTools(options: SettingsLayers & { cliFlag?: unknown }): boolean {
  if (Boolean(options.cliFlag)) return true;
  return resolveNuncSetting(options, "memoryTools") ?? false;
}


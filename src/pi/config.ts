import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { EngineConfig } from "../engine/index.js";
import { omitsSerializedOutputCap, outputFloor } from "../engine/accounting.js";
import { EngineError, validateConfig } from "../engine/validation.js";

export interface NuncConfig {
  policyFile?: string;
  memory?: { fraction?: number; maxTokens?: number; targetTokens?: number; hardMaxTokens?: number };
  rolling?: { keepRecentFraction?: number; targetTokens?: number };
  extraction?: { toolResults?: "auto" | "full"; headTailChars?: number; outputTokens?: number | "auto" };
  budget?: { safetyTokens?: number; growthTokens?: number; extraMainInputTokens?: number; extraExtractionInputTokens?: number; inputLimit?: number; imageTokens?: number };
}
function object(value: unknown, keys: string[] | undefined, label: string): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new EngineError("CONFIG", `${label} must be an object`);
  if (keys) for (const key of Object.keys(value)) if (!keys.includes(key)) throw new EngineError("CONFIG", `Unknown ${label}.${key}`);
  return value as Record<string, unknown>;
}
export function parseConfig(value: unknown): NuncConfig {
  const root = object(value, ["policyFile", "memory", "rolling", "extraction", "budget"], "nunc");
  if (root.policyFile !== undefined && (typeof root.policyFile !== "string" || !root.policyFile.trim())) throw new EngineError("CONFIG", "policyFile must be a nonempty path");
  const sections: Record<string, string[]> = {
    memory: ["fraction", "maxTokens", "targetTokens", "hardMaxTokens"], rolling: ["keepRecentFraction", "targetTokens"], extraction: ["toolResults", "headTailChars", "outputTokens"],
    budget: ["safetyTokens", "growthTokens", "extraMainInputTokens", "extraExtractionInputTokens", "inputLimit", "imageTokens"],
  };
  for (const [section, keys] of Object.entries(sections)) {
    if (root[section] === undefined) continue;
    for (const [key, v] of Object.entries(object(root[section], keys, section))) {
      const valid = key === "toolResults" ? v === "auto" || v === "full"
        : key === "outputTokens" && v === "auto" ? true
        : key === "fraction" ? typeof v === "number" && v >= 0 && v < 1
        : key === "keepRecentFraction" ? typeof v === "number" && v > 0 && v < 1
        : typeof v === "number" && Number.isSafeInteger(v) && (key.startsWith("extra") ? v >= 0 : v > 0);
      if (!valid) throw new EngineError("CONFIG", `Invalid ${section}.${key}`);
    }
  }
  return structuredClone(root) as NuncConfig; // Every allowed field is checked above.
}
export function readConfig(flag: unknown, cwd: string, settings: { projectNunc?: unknown; globalNunc?: unknown; projectTrusted?: boolean } = {}): { config: NuncConfig; configFile?: string } {
  if (flag === undefined) {
    const [global, project] = parseSettingsLayers(settings);
    const { memoryTools: _memoryTools, toolResultCleanup: _cleanup, ...config } = { ...global, ...project };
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
  // Existing explicit values remain effective; /nunc explains legacy full-ceiling reserves.
  const outputAuto = config.extraction?.outputTokens === undefined || config.extraction.outputTokens === "auto";
  const outputTokens = outputAuto ? Math.min(8192, model.maxTokens) : config.extraction!.outputTokens as number;
  const common = { safetyTokens: config.budget?.safetyTokens ?? 1024, ...(config.budget?.inputLimit === undefined ? {} : { inputLimit: config.budget.inputLimit }) };
  const result: EngineConfig = {
    triggerTokens,
    memory: { fraction: config.memory?.fraction ?? 0.1, targetTokens: config.memory?.targetTokens ?? 8192,
      ...(config.memory?.hardMaxTokens === undefined ? {} : { hardMaxTokens: config.memory.hardMaxTokens }),
      ...(config.memory?.maxTokens === undefined ? {} : { maxTokens: config.memory.maxTokens }) },
    keepRecentFraction: config.rolling?.keepRecentFraction ?? 0.5,
    ...(config.rolling?.targetTokens !== undefined ? { keepRecentTargetTokens: config.rolling.targetTokens }
      : config.rolling?.keepRecentFraction === undefined ? { keepRecentTargetTokens: settings.keepRecentTokens > 1 ? Math.max(1, settings.keepRecentTokens) : Math.min(32768, Math.max(1, Math.floor(triggerTokens * 0.15))) } : {}),
    ...(config.rolling?.keepRecentFraction === undefined ? { keepRecentTokens: settings.keepRecentTokens } : {}),
    growthTokens: config.budget?.growthTokens ?? 1024,
    main: { ...common, outputTokens: mainOutput, ...(nativeContextOutput ? { nativeOutputReserve: mainReserve } : {}), extraInputTokens: config.budget?.extraMainInputTokens ?? 0 },
    extraction: { ...common, outputTokens, ...(outputAuto ? { outputAuto: true } : {}), ...(uncapped ? { outputUncapped: true } : {}), extraInputTokens: config.budget?.extraExtractionInputTokens ?? 0, toolResults: config.extraction?.toolResults ?? "auto", headTailChars: config.extraction?.headTailChars ?? 200 },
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
    ["memoryTools", "toolResultCleanup", "rolling", "memory", "extraction", "budget", "policyFile"], label);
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


import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { Api, Model, ModelThinkingLevel } from "@earendil-works/pi-ai";
import { clampThinkingLevel } from "@earendil-works/pi-ai/compat";
import { EngineError, integer, record, requireThat } from "./validation.js";
import type { Complete } from "./types.js";
import { PATCH_RESPONSE_JSON_SCHEMA } from "./memory.js";
import { omitsSerializedOutputCap } from "./accounting.js";

// Missing observation (undefined) is distinct from an observed missing cap (null).
const maintenanceWireOutputCaps = new WeakMap<object, number | null>();
export function recordMaintenanceWireOutputCap(response: object, cap: number | null): void {
  maintenanceWireOutputCaps.set(response, cap);
}
export function maintenanceWireOutputCap(response: object): number | null | undefined {
  return maintenanceWireOutputCaps.get(response);
}

/** Read only public native auth metadata, never the credential or an API-key prefix.
 * Legacy Codex's API is subscription-only; other OAuth providers declare their
 * subscription status through the native provider contract. */
export function subscriptionBilling(model: Model<Api>, registry: Pick<ModelRegistry, "isUsingOAuth" | "getProvider">): boolean {
  return model.api === "openai-codex-responses" ||
    (registry.isUsingOAuth(model) && registry.getProvider(model.provider)?.auth?.oauth?.isSubscription === true);
}

export function omitsRouteOutputCap(model: Model<Api>, _registry: Pick<ModelRegistry, "isUsingOAuth" | "getProvider">): boolean {
  return omitsSerializedOutputCap(model);
}

/** Public Pi complete: native authentication/transport remain host-owned.
 * Raw calls need API-specific thinking options; omitting them does not inherit
 * the session's thinking level. */
export function piComplete(registry: Pick<ModelRegistry, "complete">, thinking?: ModelThinkingLevel,
  thinkingMode: "explicit" | "inherited" = "inherited"): Complete {
  return ({ model, context, outputTokens, signal }) => {
    if (hasRawSamplingParams(model.samplingParams) || hasRawSamplingParams(model.samplingParamsByThinkingLevel)) {
      throw new EngineError("CONFIG", "Raw model sampling overrides are unsupported for maintenance");
    }
    return registry.complete(model, context, {
      maxTokens: outputTokens,
      signal,
      maxRetries: 0,
      cacheRetention: "none",
      transport: "sse",
      sessionId: randomUUID(),
      ...maintenanceThinkingOptions(model, thinking, outputTokens, thinkingMode),
      ...(["google-vertex", "google-generative-ai"].includes(model.api) ? {
        onPayload: (payload: unknown) => {
          if (!record(payload)) throw new EngineError("CONFIG", "Expected a Google payload object");
          return { ...structuredClone(payload), config: { ...(record(payload.config) ? payload.config : {}),
            responseMimeType: "application/json", responseJsonSchema: PATCH_RESPONSE_JSON_SCHEMA } };
        },
      } : {}),
    });
  };
}
export function hasRawSamplingParams(value: unknown): boolean {
  return value !== undefined && value !== null && (!record(value) || Object.keys(value).length > 0);
}
function httpStatus(failure: unknown, message: string): number | undefined {
  if (record(failure)) {
    for (const status of [failure.status, failure.statusCode]) {
      if (integer(status, 100) && status <= 599) return status;
    }
  }
  // Pi may flatten SDK errors into an assistant message (including Google JSON errors).
  const match = /(?:^|\(|\b(?:HTTP(?:\/[\d.]+)?|status(?:[ _]?code)?|error code)[\s:=]+|"code"\s*:\s*)([45]\d{2})(?=$|[\s:,})])/i.exec(message);
  return match ? Number(match[1]) : undefined;
}

export function rateLimited(message: string, failure?: unknown): boolean {
  const status = httpStatus(failure, message);
  return status === 429 || (status === undefined && /\bRESOURCE_EXHAUSTED\b/i.test(message));
}
/** Retrying must wrap Admission.complete, never run inside its single-use ALS ticket.
 * Only transport interruptions/throttling/server failures qualify; parsing and length
 * failures stay terminal. The delay is injectable for time-decoupled local tests. */
export function retryMaintenanceComplete(complete: Complete, baseDelayMs = 1000): Complete {
  return async request => {
    for (let attempt = 0; ; attempt++) {
      request.signal.throwIfAborted();
      let response: unknown;
      try { response = await complete(request); }
      catch (error) {
        if (request.signal.aborted || attempt >= 2 || !(error instanceof Error) ||
            error.name === "AbortError" || !transientTransportError(error, error.message)) throw error;
        await delay(baseDelayMs * 2 ** attempt, undefined, { signal: request.signal });
        continue;
      }
      if (request.signal.aborted || attempt >= 2 || !record(response) || response.role !== "assistant" ||
          response.model !== request.model.id || response.provider !== request.model.provider || response.api !== request.model.api ||
          (response.responseModel !== undefined && response.responseModel !== request.model.id) ||
          response.stopReason !== "error" ||
          !transientTransportError(response, typeof response.errorMessage === "string" ? response.errorMessage : "")) return response;
      await delay(baseDelayMs * 2 ** attempt, undefined, { signal: request.signal });
    }
  };
}
const transientSocketCode = /^(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|UND_ERR_SOCKET)$/;
function transientTransportError(failure: Record<string, unknown> | Error, message: string): boolean {
  if (/Nunc local|context[_ ]length|context window|overflow|malformed|invalid json|quota|billing|usage.limit|out of budget|available balance|cancel|abort/i.test(message)) return false;
  const status = httpStatus(failure, message);
  if (status !== undefined) return status === 429 || status >= 500;
  if (record(failure)) {
    const code = failure.code ?? (record(failure.cause) ? failure.cause.code : undefined);
    if (typeof code === "string" && transientSocketCode.test(code)) return true;
  }
  return /\b(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EPIPE|UND_ERR_SOCKET|RESOURCE_EXHAUSTED)\b|rate limit|too many requests|stream ended before (?:a terminal response event|message_stop)|stream (?:was interrupted|disconnected before completion)|^terminated$|connection (?:error|lost|refused|reset|closed)|network error|fetch failed|socket hang up|other side closed|upstream_stream_read_error/i.test(message);
}
/** Validate numeric controls against a frozen output cap, without resizing it. */
export function validateThinkingBudget(kind: "anthropic" | "google", budget: unknown, outputTokens: number): void {
  const valid = kind === "anthropic" ? integer(budget, 1024) && budget < outputTokens
    : budget === -1 || (integer(budget) && budget < outputTokens);
  requireThat(valid, "CONFIG", kind === "anthropic"
    ? `Anthropic thinkingBudgetTokens must be at least 1024 and below max_tokens (${outputTokens})`
    : `Google thinkingBudget must be -1 (automatic) or a nonnegative integer below maxOutputTokens (${outputTokens})`);
}

export function maintenanceThinkingOptions(model: Model<Api>, thinking: ModelThinkingLevel | undefined, outputTokens: number,
  mode: "explicit" | "inherited" = "inherited"): Record<string, unknown> {
  if (thinking === undefined) return {};
  const google = model.api === "google-generative-ai" || model.api === "google-vertex";
  const id = model.id.toLowerCase();
  if (mode === "explicit" && thinking === "off" && google && id.includes("2.5-pro")) {
    throw new EngineError("CONFIG", "Maintenance thinking off is unsupported by Gemini 2.5 Pro; it requires a positive thinking budget");
  }
  const rawSupported = google || ["openai-completions", "openai-responses", "openai-codex-responses", "azure-openai-responses", "anthropic-messages"].includes(model.api);
  if (mode === "inherited" && !rawSupported) return {};
  requireThat(rawSupported || thinking === "off", "CONFIG", `Maintenance thinking ${thinking} is unsupported by raw API ${model.api}`);
  requireThat(clampThinkingLevel(model, thinking) === thinking, "CONFIG", `Maintenance thinking ${thinking} is unsupported by the current native model`);
  if (!rawSupported) return {};
  if (model.api === "anthropic-messages") {
    if (thinking === "off") return { thinkingEnabled: false };
    const effort = model.thinkingLevelMap?.[thinking] ?? (thinking === "minimal" ? "low" : thinking);
    const compat = model.compat;
    if (compat && (("forceAdaptiveThinking" in compat && compat.forceAdaptiveThinking === true) ||
        ("supportsMidConvoEffort" in compat && compat.supportsMidConvoEffort === true))) return { thinkingEnabled: true, effort };
    // Keep Pi's reply runway when possible, while respecting Anthropic's minimum
    // thinking budget even when the frozen cap leaves less than 1024 for text.
    const budget = { minimal: 1024, low: 2048, medium: 8192, high: 16384, xhigh: 16384, max: 16384 }[thinking];
    const thinkingBudgetTokens = Math.min(budget, Math.max(1024, outputTokens - 1024));
    validateThinkingBudget("anthropic", thinkingBudgetTokens, outputTokens);
    return { thinkingEnabled: true, effort, thinkingBudgetTokens };
  }
  if (google) {
    const compat = model.compat;
    const thinkingConfig = record(compat) && "thinkingConfig" in compat ? compat.thinkingConfig : undefined;
    if (thinkingConfig !== undefined) {
      requireThat(thinkingConfig === "level" || thinkingConfig === "budget", "CONFIG",
        `Google compat.thinkingConfig must be "level" or "budget" for ${model.provider}/${model.id}`);
    }
    if (thinking === "off") return { thinking: { enabled: false } };
    const level = (model.thinkingLevelMap?.[thinking] ?? thinking).toLowerCase();
    if (level !== "minimal" && level !== "low" && level !== "medium" && level !== "high" && level !== "xhigh") {
      throw new EngineError("CONFIG", `Unsupported Google thinking level mapping for ${model.provider}/${model.id}: ${thinking}`);
    }
    const major = Number(/gemini(?:-live)?-(\d+)/.exec(id)?.[1]);
    const usesLevelById = /gemini-3(?:\.\d+)?-(?:pro|flash)|gemma-?4/.test(id) || major >= 4 ||
      id === "gemini-flash-latest" || id === "gemini-flash-lite-latest";
    const usesLevel = thinkingConfig !== undefined ? thinkingConfig === "level" : usesLevelById;
    if (usesLevel) return { thinking: { enabled: true, level: level.toUpperCase() } };
    const budgets = { minimal: id.includes("2.5-flash-lite") ? 512 : 128, low: 2048, medium: 8192, high: id.includes("2.5-flash") ? 24576 : 32768 };
    let budgetTokens = /2\.5-(?:pro|flash)/.test(id) ? budgets[level === "xhigh" ? "high" : level] : -1;
    if (mode === "inherited" && budgetTokens >= outputTokens && budgetTokens !== -1) {
      requireThat(outputTokens >= 2048, "CONFIG", "Clamping inherited Google thinkingBudget requires maxOutputTokens of at least 2048");
      budgetTokens = Math.min(budgetTokens, outputTokens - 1024);
    }
    validateThinkingBudget("google", budgetTokens, outputTokens);
    return { thinking: { enabled: true, budgetTokens } };
  }
  return thinking === "off" ? {} : { reasoningEffort: thinking };
}

/** Effective native thinking control. Numeric values are token budgets (-1 means automatic),
 * not effort levels. Trailing conversation controls override request-level defaults. */
export function payloadThinking(payload: unknown): string | number | undefined {
  if (!record(payload)) return;
  if (Array.isArray(payload.input)) {
    const updates = payload.input.filter(item => record(item) && item.type === "configuration_update" && record(item.reasoning) && typeof item.reasoning.effort === "string");
    const last = updates.at(-1);
    if (record(last) && record(last.reasoning)) return last.reasoning.effort as string;
  }
  if (record(payload.reasoning) && typeof payload.reasoning.effort === "string") return payload.reasoning.effort;
  if (typeof payload.reasoning_effort === "string") return payload.reasoning_effort;
  if (record(payload.thinking) && payload.thinking.type === "disabled") return "off";
  if (Array.isArray(payload.messages)) {
    const updates = payload.messages.filter(item => record(item) && item.role === "system" && record(item.output_config) && typeof item.output_config.effort === "string");
    const last = updates.at(-1);
    if (record(last) && record(last.output_config)) return last.output_config.effort as string;
  }
  if (record(payload.output_config) && typeof payload.output_config.effort === "string") return payload.output_config.effort;
  if (record(payload.thinking)) {
    if (payload.thinking.type === "enabled" && typeof payload.thinking.budget_tokens === "number") return payload.thinking.budget_tokens;
    if (payload.thinking.type === "adaptive") return "adaptive";
  }
  const config = record(payload.config) ? payload.config : record(payload.generationConfig) ? payload.generationConfig : payload;
  if (record(config.thinkingConfig)) {
    if (typeof config.thinkingConfig.thinkingLevel === "string") return config.thinkingConfig.thinkingLevel.toLowerCase();
    if (typeof config.thinkingConfig.thinkingBudget === "number") return config.thinkingConfig.thinkingBudget;
  }
}

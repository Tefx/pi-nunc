import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual, types } from "node:util";
import { createAssistantMessageEventStream, getCurrentSystemPrompt, getCurrentTools, getInitialSystemMessage, InMemoryCredentialStore, lazyStream, normalizeContext, type Api, type AssistantMessage, type Context, type Model, type Provider, type SimpleStreamOptions, type SystemMessage, type TranscriptContext } from "@earendil-works/pi-ai";
import { ModelRuntime, type ExtensionAPI, type ExtensionContext, type ModelRegistry } from "@earendil-works/pi-coding-agent";
import { validateInterruptedToolBatch, type MechanicalFallbackInfo, type Complete, type EngineConfig, type Memory } from "../engine/index.js";
import { inputLimit, isSystemMessage, mainAdmissionLimit, memoryTokens, messageTokens, outputFloor, requestTokens, textTokens, usableAssistantUsageTokens } from "../engine/accounting.js";
import { renderMemoryWithFallback } from "../engine/memory.js";
import { carrierIndexIn, isNuncCarrier, peekMemoryAnchor } from "./projection.js";
import { EngineError, engineErrorCode, integer, record } from "../engine/validation.js";
import { omitsRouteOutputCap, recordMaintenanceWireOutputCap } from "../engine/pi-model.js";
import { authorizePayload, jsonView, outputCapPaths, type PayloadObservation } from "./payload.js";

type Installation = {
  wrapper: Provider;
  original: Provider | undefined;
  legacy: ReturnType<ModelRegistry["getRegisteredProviderConfig"]>;
  owners: Map<Admission, ExtensionContext>;
};
// The registered wrapper witnesses runtime identity even across two public
// ModelRegistry facades. No access to the registry's private runtime is needed.
const interposer = Symbol.for("pi-nunc.provider-interposer.v1");
function installedInterposer(provider: Provider | undefined): Installation | undefined {
  if (!provider || !(interposer in provider)) return;
  const entry = (provider as Provider & { [interposer]: Installation })[interposer];
  if (entry.wrapper === provider) return entry;
}

function declarativeHeaders(legacy: Installation["legacy"]) {
  const models = legacy?.models?.filter(model => (model.type ?? "chat") === "chat" && Object.keys(model.headers ?? {}).length);
  if (!models?.length) return;
  // Registering a native provider removes Pi's declarative layer. Resolve its
  // per-model headers with the public runtime in isolation: no real credentials,
  // disk configuration, network, or custom auth/stream hooks in this resolver.
  const provider = "nunc-header-resolution";
  const apiKey = "nunc-header-resolution";
  let resolver: Promise<ModelRuntime> | undefined;
  const modelIds = new Set(models.map(model => model.id));
  return (model: Model<Api>, context: Context | TranscriptContext, options: Parameters<Provider["stream"]>[2],
    send: (model: Model<Api>, context: Context | TranscriptContext, options: Parameters<Provider["stream"]>[2]) => ReturnType<Provider["stream"]>) => {
    if (!modelIds.has(model.id)) return send(model, context, options);
    return lazyStream(model, async () => {
      resolver ??= ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false }).then(runtime => {
        runtime.registerProvider(provider, { ...(legacy?.api ? { api: legacy.api } : {}),
          baseUrl: "https://invalid.example", apiKey, models });
        return runtime;
      });
      const runtime = await resolver;
      options?.signal?.throwIfAborted();
      const resolved = await runtime.getAuth({ ...model, provider }, { apiKey,
        ...(options?.env ? { env: options.env } : {}), ...(options?.signal ? { signal: options.signal } : {}) });
      if (!resolved) throw new EngineError("CONFIG", "Declarative model headers could not be resolved");
      const headers = new Map(Object.entries(resolved.auth.headers ?? {}).map(([key, value]) => [key.toLowerCase(), [key, value]]));
      for (const [key, value] of Object.entries(options?.headers ?? {})) headers.set(key.toLowerCase(), [key, value]);
      return send(model, context, { ...options, headers: Object.fromEntries(headers.values()) });
    }, undefined, options?.signal);
  };
}

type CallRecord = {
  context: Context | TranscriptContext;
  effectiveContext?: Context | TranscriptContext | undefined;
  model: Model<Api>;
  signal: AbortSignal | undefined;
  simple: boolean;
  seen: WeakSet<Provider>;
};
interface MainReceipt {
  model: Model<Api>;
  systemPrompt: string | undefined;
  tools: unknown;
  systemHistory: unknown;
  rMessages: unknown;
  rCount: number;
  mTokens: number;
  mContent: string;
  hasM: boolean;
  response: unknown;
}
interface MainSnapshot {
  cleanupAnchor?: { sessionId: string; memory: Memory; prefixEntryIds: string[] };
  model: Model<Api>;
  systemPrompt: string | undefined;
  tools: unknown;
  systemHistory: unknown;
  rMessages: unknown;
  rCount: number;
  mTokens: number;
  mContent: string;
  hasM: boolean;
  generation: number;
  payloadBound: boolean;
}
/** In-process bound for completed receipts; not a call or token cap. */
const MAIN_RECEIPT_LIMIT = 8;
export const LARVA_RESOLVE_SYSTEM_PROMPT_EVENT = "larva:resolve-system-prompt:v1";
export type SystemPromptResolutionStatus = "resolved" | "legacy-no-reply" | "unavailable" | "protocol-error";
export type SystemPromptResolutionDetail = "not ready" | "damaged managed boundaries" | "ambiguous managed boundaries" | "damaged legacy boundaries" | "invalid request" | "unavailable" | "duplicate-reply" | "invalid-payload" | "dispatch-error";
export type ResolveSystemPromptResult =
  | { status: "ok"; systemPrompt: string }
  | { status: "unavailable"; reason: string };
export type ResolveSystemPromptRequest = {
  scope: "main";
  systemPrompt: string;
  reply: (result: ResolveSystemPromptResult) => void;
};
export type AdmissionEstimateReason = "matching-receipt" | "no-receipt" | "model-mismatch" | "system-mismatch" | "tools-mismatch" | "messages-mismatch" | "payload-unbound" | "usage-unusable" | "lifecycle-reset";
export interface ReceiptBreakdown {
  observedU: number;
  deltaRTokens: number;
  currentMTokens: number;
  additionalMTokens: number;
  retainedOldMMargin: boolean;
  oldMTokensEstimate?: number;
}
export interface RequestProjectionBinding {
  sessionId: string;
  signal: AbortSignal | undefined;
  model: Model<Api>;
  messages: Context["messages"];
  /** Messages whose object identity survives Pi's public conversion. */
  identityMessages?: readonly object[];
  memory: Memory;
  mechanicalFallback?: MechanicalFallbackInfo;
  memoryIndex?: number;
}
type BoundProjection = RequestProjectionBinding & { identities: ReadonlySet<object>; convertedSnapshots: unknown[]; carrierSnapshot: unknown; memoryIndex?: number };
function systemHistory(context: Context): unknown {
  let after = 0;
  return jsonView(context.messages.flatMap(message => {
    if (isSystemMessage(message)) return [{ after, message }];
    if (!isNuncCarrier(message)) after++;
    return [];
  }));
}
function carrierMatches(messages: (Context | TranscriptContext)["messages"], binding: BoundProjection): boolean {
  if (!binding.memory.slots.length && !binding.mechanicalFallback) return true;
  const index = binding.memoryIndex;
  if (index !== undefined && index >= 0 && index < messages.length && isDeepStrictEqual(jsonView(messages[index]), binding.carrierSnapshot)) {
    return true;
  }
  return messages.some(m => isNuncCarrier(m) && isDeepStrictEqual(jsonView(m), binding.carrierSnapshot));
}
export interface AdmissionObservation {
  kind: "main" | "maintenance" | "unknown";
  outcome: "delegate" | "reject";
  resolution?: SystemPromptResolutionStatus;
  resolutionDetail?: SystemPromptResolutionDetail;
  inputTokens?: number;
  inputLimit?: number;
  inputLimitEnforced?: boolean;
  plannedInputLimit?: number;
  inputExceededPlan?: boolean;
  outputTokens?: number;
  outputReserveTokens?: number;
  outputCapTokens?: number | null;
  estimator?: "pi-heuristic" | "pi-usage-backed";
  estimateReason?: AdmissionEstimateReason;
  hostPromptMatchesRequest?: boolean;
  anchorTrailingMessages?: number;
  receiptBreakdown?: ReceiptBreakdown;
  code?: string;
  payload?: PayloadObservation;
  memoryIndex?: number;
  memoryContent?: string;
  /** Present only with a consumed projection binding; false explicitly means empty M. */
  memoryPresent?: boolean;
  memoryCarrierCount?: number;
}
export interface AdmissionLayoutEvent {
  ctx: ExtensionContext;
  model: Model<Api>;
  context: Context;
  observation: AdmissionObservation;
  initialMetadataTokens?: number;
  projection?: { memory: Memory; rCount: number; memoryIndex?: number };
  payloadGrowth?: {
    grewTokens: number;
    inputGrewTokens: number;
    chargedTokens: number;
    append: boolean;
    addedTokens?: number;
    addedText?: string;
  };
}

function hasCoupledThinkingBudget(body: unknown): boolean {
  if (!record(body)) return false;
  const positive = (v: unknown) => typeof v === "number" && v > 0;
  const thinking = record(body.thinking) ? body.thinking : {};
  if (positive(thinking.budget_tokens) || record(body.additionalModelRequestFields) &&
      record(body.additionalModelRequestFields.thinking) && positive(body.additionalModelRequestFields.thinking.budget_tokens)) return true;
  for (const container of [body, thinking]) {
    if (["thinking_budget", "thinking_token_budget", "thinking_budget_tokens"].some(key => positive(container[key]))) return true;
  }
  for (const container of [body, body.config, body.generationConfig, record(body.config) ? body.config.generationConfig : undefined]) {
    if (record(container) && record(container.thinkingConfig) && positive(container.thinkingConfig.thinkingBudget)) return true;
  }
  return false;
}

function cloneWithOutputCap(body: unknown, cap: number): unknown {
  // Clone the root and nested cap containers; preserve caller-owned payloads.
  if (!record(body)) return body;
  const next = { ...body };
  for (const path of outputCapPaths(body)) {
    const keys = path.split(".");
    let target = next;
    for (const key of keys.slice(0, -1)) {
      const child = target[key];
      if (!record(child)) break;
      target[key] = { ...child };
      target = target[key] as Record<string, unknown>;
    }
    target[keys.at(-1)!] = cap;
  }
  return next;
}

type MaintenanceScope = { request: Parameters<Complete>[0]; used: boolean; wireOutputCap?: number | null };

/** Admission owns no session or queue mutations. Captured native transport owns I/O. */
export class Admission {
  private readonly maintenance = new AsyncLocalStorage<MaintenanceScope>();
  /** One delegated request: same Context/model/signal/mode, each wrapper visited at most once as inner pass-through. */
  private readonly call = new AsyncLocalStorage<CallRecord>();
  private readonly installed = new Map<string, Installation>();
  private cancelledRun = false;
  private generation = 0;
  private receipts: MainReceipt[] = [];
  private lastSentMemory: { sessionId: string; memory: Memory; prefixEntryIds: string[] } | undefined;
  cleanupAnchor(sessionId: string, memory: Memory): string[] | undefined {
    const anchor = this.lastSentMemory;
    return anchor?.sessionId === sessionId && isDeepStrictEqual(anchor.memory.slots, memory.slots) ? [...anchor.prefixEntryIds] : undefined;
  }
  private activeProjections = new WeakMap<object, BoundProjection>();
  bindProjection(binding: RequestProjectionBinding): void {
    const identities = new Set(binding.identityMessages ?? binding.messages);
    if (!binding.messages.some(message => !isSystemMessage(message) && identities.has(message))) return; // No surviving object provenance: fresh accounting, no receipt.
    const bound: BoundProjection = {
      ...binding, identities,
      convertedSnapshots: binding.messages.map(message => identities.has(message) ? undefined : jsonView(message)),
      model: structuredClone(binding.model),
      messages: [...binding.messages],
      memory: structuredClone(binding.memory),
      ...(binding.memoryIndex !== undefined ? { memoryIndex: binding.memoryIndex } : {}),
      carrierSnapshot: (binding.memory.slots.length || binding.mechanicalFallback) && binding.memoryIndex !== undefined ? jsonView(binding.messages[binding.memoryIndex]) : undefined,
    };
    for (const message of binding.messages) {
      if (!isSystemMessage(message) && identities.has(message)) {
        this.activeProjections.set(message, bound);
      }
    }
  }
  invalidateUsage(): void { this.receipts = []; this.lastSentMemory = undefined; this.generation++; this.activeProjections = new WeakMap(); }
  private takeProjection(ctx: ExtensionContext, model: Model<Api>, context: Context | TranscriptContext, options: SimpleStreamOptions | undefined): BoundProjection | undefined {
    // Unknown/maintenance calls must never consume a prepared main projection.
    if (!ctx.signal || options?.signal !== ctx.signal || options.sessionId !== ctx.sessionManager.getSessionId()) return;
    const candidates = new Set(context.messages.flatMap(message => {
      const binding = this.activeProjections.get(message);
      return binding ? [binding] : [];
    }));
    if (candidates.size !== 1) return;
    const binding = [...candidates][0]!;
    if (binding.sessionId !== options.sessionId || binding.signal !== options.signal ||
        !(isDeepStrictEqual(binding.model, model) || binding.model.api === "pi-virtual" &&
          binding.model.id === ctx.model?.id && binding.model.provider === ctx.model.provider)) return;
    if (!this.matchesProjection(context, binding)) return;
    for (const m of binding.messages) {
      this.activeProjections.delete(m);
    }
    // Identity proves origin; a separate snapshot comparison proves the delivered M.
    // A later context hook may have edited this very object before serialization.
    if (!carrierMatches(context.messages, binding)) return;
    return binding;
  }
  private matchesProjection(context: Context | TranscriptContext, binding: BoundProjection): boolean {
    if (context.messages.length === binding.messages.length && context.messages.every((message, i) =>
      matches(message, i))) return true;
    let i = 0;
    for (const message of context.messages) {
      if (isSystemMessage(message)) continue;
      while (i < binding.messages.length && isSystemMessage(binding.messages[i]!)) i++;
      if (i === binding.messages.length || !matches(message, i++)) return false;
    }
    while (i < binding.messages.length && isSystemMessage(binding.messages[i]!)) i++;
    return i === binding.messages.length;

    function matches(message: Context["messages"][number], index: number): boolean {
      const original = binding.messages[index]!;
      return binding.identities.has(original) ? message === original : isDeepStrictEqual(jsonView(message), binding.convertedSnapshots[index]);
    }
  }
  private readonly rejected = new Map<string, AbortSignal>();
  constructor(private readonly pi: ExtensionAPI, private readonly config: (ctx: ExtensionContext, model: Model<Api>) => EngineConfig, private readonly onLayout?: (event: AdmissionLayoutEvent) => void) {
    // Pi retains its pre-interposer Context, not our resolved/authorized request.
    // The decision event offers no means to substitute the authorized Context.
    pi.on?.("cache_warming_decision", () => ({ action: "stop" }));
  }

  complete(call: Complete): Complete {
    return request => {
      // ModelRuntime normalization retains this array identity, including for
      // legacy prompt/tools and empty transcripts.
      const normalized = { ...request, context: normalizeContext(request.context) };
      const scope: MaintenanceScope = { request: normalized, used: false };
      return this.maintenance.run(scope, async () => {
        const response = await call(normalized);
        const cap = scope.wireOutputCap;
        if (cap !== undefined && record(response) && response.role === "assistant") recordMaintenanceWireOutputCap(response, cap);
        return response;
      });
    };
  }
  ensure(ctx: ExtensionContext): void {
    if (!ctx.model) return;
    // Pi routes before the context hook, but exposes the virtual selection in
    // ExtensionContext. A router may select any physical model in the catalog.
    const ids = ctx.model.api === "pi-virtual"
      ? new Set(ctx.modelRegistry.getAll().filter(model => model.api !== "pi-virtual" && ctx.modelRegistry.hasConfiguredAuth(model)).map(model => model.provider))
      : [ctx.model.provider];
    for (const id of ids) this.install(ctx, id);
  }
  private install(ctx: ExtensionContext, id: string): void {
    const registry = ctx.modelRegistry;
    const original = registry.getRegisteredNativeProvider(id);
    const previous = this.installed.get(id);
    const existing = installedInterposer(original);
    if (existing) {
      if (previous && previous !== existing) { previous.owners.delete(this); this.invalidateUsage(); }
      existing.owners.set(this, ctx);
      this.installed.set(id, existing);
      return;
    }
    // A public registration displaced the interposer. Reuse its participants,
    // but capture the new native registration for dispatch and restoration.
    const delegate = registry.getProvider(id);
    if (!delegate) throw new EngineError("CONFIG", `Provider unavailable: ${id}`);
    const legacy = registry.getRegisteredProviderConfig(id);
    const owners = previous?.owners ?? new Map<Admission, ExtensionContext>();
    const dispatch = (model: Model<Api>, context: Context | TranscriptContext, options: Parameters<Provider["stream"]>[2], simple: boolean) => {
      const sessionId = options && "sessionId" in options ? options.sessionId : undefined;
      for (const [owner, current] of owners) {
        if (simple ? options?.signal && options.signal === current.signal && sessionId === current.sessionManager.getSessionId()
          : owner.matchesMaintenance(context)) {
          return owner.dispatch(current, wrapper, delegate, model, context, options, simple, Boolean(legacy?.streamSimple));
        }
      }
      // An independent SDK call (or a wrapper retained after shutdown) has no
      // session ownership. Do not guess which session should admit or log it.
      const normalized = normalizeContext(context);
      if (owners.size === 1) owners.keys().next().value?.observe({ kind: "unknown", outcome: "delegate" });
      return simple ? delegate.streamSimple(model, normalized, options as SimpleStreamOptions) : delegate.stream(model, normalized, options);
    };
    const headers = declarativeHeaders(legacy);
    const dispatchWithHeaders = (model: Model<Api>, context: Context | TranscriptContext, options: Parameters<Provider["stream"]>[2], simple: boolean) =>
      headers ? headers(model, context, options, (m, c, o) => dispatch(m, c, o, simple)) : dispatch(model, context, options, simple);
    const wrapper: Provider = {
      ...delegate,
      stream: (model, context, options) => dispatchWithHeaders(model, context, options, false),
      streamSimple: (model, context, options) => dispatchWithHeaders(model, context, options, true),
    };
    const entry = { wrapper, original, legacy, owners };
    Object.defineProperty(wrapper, interposer, { value: entry });
    registry.registerProvider(wrapper);
    owners.set(this, ctx);
    for (const owner of owners.keys()) {
      if (previous) owner.invalidateUsage();
      owner.installed.set(id, entry);
    }
  }
  close(_ctx: ExtensionContext): void {
    for (const [id, entry] of this.installed) {
      const registry = entry.owners.get(this)?.modelRegistry;
      entry.owners.delete(this);
      if (entry.owners.size || registry?.getRegisteredNativeProvider(id) !== entry.wrapper) continue;
      if (entry.original) registry.registerProvider(entry.original);
      else {
        registry.unregisterProvider(id);
        if (entry.legacy) registry.registerProvider(id, entry.legacy);
      }
    }
    this.installed.clear(); this.rejected.clear(); this.cancelledRun = false; this.invalidateUsage();
  }
  private matchesMaintenance(context: Context | TranscriptContext): boolean {
    const request = this.maintenance.getStore()?.request;
    return request !== undefined && (request.context === context || request.context.messages === context.messages);
  }
  /** Only errors constructed here are candidates for cancellation precedence. */
  finalized(message: AssistantMessage): AssistantMessage | undefined {
    const key = message.errorMessage;
    if (!key) return;
    const signal = this.rejected.get(key) ?? [...this.rejected.entries()].find(([stored]) => key.includes(stored))?.[1];
    if (!signal) return;
    if (signal.aborted) return { ...message, stopReason: "aborted", errorMessage: "Nunc: request cancelled before capacity recovery" };
  }
  recoveryCancelled(): boolean { return [...this.rejected.values()].some(signal => signal.aborted); }
  cancelRun(): void { this.cancelledRun = true; }
  settled(): void { this.rejected.clear(); this.cancelledRun = false; }
  private hostPromptMatches(ctx: ExtensionContext, context: Context | TranscriptContext): boolean | undefined {
    try {
      const prompt = getCurrentSystemPrompt(normalizeContext(context).messages);
      return ctx.getSystemPrompt() === prompt;
    } catch {
      return undefined;
    }
  }
  private assistantUsageUsable(message: unknown, model: Model<Api>): boolean {
    if (!record(message)) return false;
    if (message.model !== model.id || message.provider !== model.provider || message.api !== model.api) return false;
    return usableAssistantUsageTokens(message) !== undefined;
  }
  private responseView(message: { role?: string; timestamp?: number; content?: unknown; stopReason?: string; model?: string; provider?: string; api?: string; usage?: unknown }): unknown {
    return jsonView({
      role: message.role,
      timestamp: message.timestamp,
      content: message.content,
      stopReason: message.stopReason,
      model: message.model,
      provider: message.provider,
      api: message.api,
      usage: message.usage,
    });
  }
  private selectReceipt(
    effectiveContext: Context | TranscriptContext,
    model: Model<Api>,
    imageTokens?: number,
    binding?: BoundProjection,
    ctx?: ExtensionContext,
  ): {
    reason: AdmissionEstimateReason;
    validAssociation: boolean;
    receipt?: MainReceipt;
    receiptTokens: number;
    anchorTrailingMessages?: number;
    receiptBreakdown?: ReceiptBreakdown;
    rMessages: Context["messages"];
    currentMTokens: number;
    hasM: boolean;
  } {
    let validAssociation = false;
    let rMessages: Context["messages"] = [];
    let currentMTokens = 0;
    let currentMContent = "";
    let hasM = false;

    if (binding && ctx && binding.sessionId === ctx.sessionManager.getSessionId() &&
        this.matchesProjection(effectiveContext, binding) &&
        carrierMatches(effectiveContext.messages, binding)) {
      validAssociation = true;
      hasM = binding.memory.slots.length > 0 || binding.mechanicalFallback !== undefined;
      const conversationMessages = effectiveContext.messages.filter(m => !isSystemMessage(m));
      const candidate = binding.memoryIndex !== undefined ? effectiveContext.messages[binding.memoryIndex] : undefined;
      const carrier = (hasM && binding.memoryIndex !== undefined)
        ? (candidate && isNuncCarrier(candidate)
            ? candidate
            : effectiveContext.messages.find(isNuncCarrier))
        : undefined;
      rMessages = carrier ? conversationMessages.filter(m => m !== carrier) : conversationMessages;
      currentMContent = hasM ? renderMemoryWithFallback(binding.memory.slots, binding.mechanicalFallback) : "";
      currentMTokens = memoryTokens(binding.memory.slots, imageTokens, binding.mechanicalFallback);
    }

    if (!validAssociation) {
      return { reason: "messages-mismatch", validAssociation: false, receiptTokens: 0, rMessages: effectiveContext.messages.filter(m => !isSystemMessage(m)), currentMTokens, hasM };
    }

    if (!this.receipts.length) {
      return { reason: "no-receipt", validAssociation: true, receiptTokens: 0, rMessages, currentMTokens, hasM };
    }

    let reason: AdmissionEstimateReason = "messages-mismatch";
    let best: { receipt: MainReceipt; deltaRTokens: number; uTokens: number; trailing: number } | undefined;
    const currentPrompt = getCurrentSystemPrompt(effectiveContext.messages);
    const tools = jsonView(getCurrentTools(effectiveContext.messages));
    const history = systemHistory(effectiveContext);

    for (const receipt of this.receipts) {
      if (!isDeepStrictEqual(receipt.model, model)) { if (!best) reason = "model-mismatch"; continue; }
      if (receipt.systemPrompt !== currentPrompt) { if (!best) reason = "system-mismatch"; continue; }
      if (!isDeepStrictEqual(receipt.tools, tools)) { if (!best) reason = "tools-mismatch"; continue; }
      if (!isDeepStrictEqual(receipt.systemHistory, history)) { if (!best) reason = "system-mismatch"; continue; }
      if (rMessages.length <= receipt.rCount) { if (!best) reason = "messages-mismatch"; continue; }
      if (!isDeepStrictEqual(jsonView(rMessages.slice(0, receipt.rCount)), receipt.rMessages)) { if (!best) reason = "messages-mismatch"; continue; }
      const anchor = rMessages[receipt.rCount];
      if (!anchor || !this.assistantUsageUsable(anchor, model)) { if (!best) reason = "usage-unusable"; continue; }
      if (!isDeepStrictEqual(this.responseView(anchor), receipt.response)) { if (!best) reason = "messages-mismatch"; continue; }

      const deltaR = rMessages.slice(receipt.rCount + 1);
      const deltaRTokens = deltaR.reduce((sum, m) => sum + messageTokens(m, imageTokens), 0);
      const uTokens = usableAssistantUsageTokens(anchor)!;
      const trailing = deltaR.length;
      if (!best || receipt.rCount >= best.receipt.rCount) {
        best = { receipt, deltaRTokens, uTokens, trailing };
      }
    }

    if (best) {
      // U already contains delivered M. Never subtract old occupancy on shrinkage.
      const additionalMTokens = best.receipt.hasM
        ? best.receipt.mContent === currentMContent ? 0 : Math.max(0, currentMTokens - best.receipt.mTokens)
        : currentMTokens;
      const receiptTokens = best.uTokens + best.deltaRTokens + additionalMTokens;
      const receiptBreakdown: ReceiptBreakdown = {
        observedU: best.uTokens,
        deltaRTokens: best.deltaRTokens,
        currentMTokens,
        additionalMTokens,
        retainedOldMMargin: best.receipt.hasM,
        ...(best.receipt.hasM ? { oldMTokensEstimate: best.receipt.mTokens } : {}),
      };
      return {
        reason: "matching-receipt",
        validAssociation: true,
        receipt: best.receipt,
        receiptTokens,
        anchorTrailingMessages: best.trailing,
        receiptBreakdown,
        rMessages,
        currentMTokens,
        hasM,
      };
    }

    return {
      reason,
      validAssociation: true,
      receiptTokens: 0,
      rMessages,
      currentMTokens,
      hasM,
    };
  }
  private remember(receipt: MainReceipt): void {
    const dup = this.receipts.findIndex(existing => isDeepStrictEqual(existing, receipt));
    if (dup >= 0) this.receipts.splice(dup, 1);
    this.receipts.push(receipt);
    while (this.receipts.length > MAIN_RECEIPT_LIMIT) this.receipts.shift();
  }
  private watchCompletion(stream: { result: () => Promise<AssistantMessage> }, snapshot: MainSnapshot, stillOwned: () => boolean): void {
    void stream.result().then(message => {
      if (snapshot.generation !== this.generation || !snapshot.payloadBound || !stillOwned()) return;
      if (!this.assistantUsageUsable(message, snapshot.model)) return;
      const response = this.responseView(message);
      if (snapshot.cleanupAnchor) this.lastSentMemory = snapshot.cleanupAnchor;
      this.remember({
        model: snapshot.model,
        systemPrompt: snapshot.systemPrompt,
        tools: snapshot.tools,
        systemHistory: snapshot.systemHistory,
        rMessages: snapshot.rMessages,
        rCount: snapshot.rCount,
        mTokens: snapshot.mTokens,
        mContent: snapshot.mContent,
        hasM: snapshot.hasM,
        response,
      });
    }).catch(() => { /* Failed stream or response view; no receipt. */ });
  }
  private observe(value: AdmissionObservation, detail?: Omit<AdmissionLayoutEvent, "observation">): void {
    try { this.pi.events.emit("nunc:admission", value); } catch { /* Notification-only consumers. */ }
    if (!detail || (value.kind !== "main" && value.kind !== "maintenance")) return;
    try { this.onLayout?.({ ...detail, observation: value }); } catch { /* Read-only observer. */ }
  }
  private sameCall(record: CallRecord | undefined, model: Model<Api>, context: Context | TranscriptContext, options: SimpleStreamOptions | Parameters<Provider["stream"]>[2], simple: boolean): record is CallRecord {
    if (!record) return false;
    const sameContext = record.context === context ||
      (record.effectiveContext !== undefined && record.effectiveContext === context) ||
      record.context.messages === context.messages ||
      (record.effectiveContext !== undefined && record.effectiveContext.messages === context.messages);
    return sameContext &&
      record.model === model &&
      record.signal === options?.signal &&
      record.simple === simple;
  }
  private dispatch(ctx: ExtensionContext, wrapper: Provider, delegate: Provider, model: Model<Api>, context: Context | TranscriptContext, options: SimpleStreamOptions | Parameters<Provider["stream"]>[2], simple: boolean, legacyStream: boolean) {
    const entry = this.installed.get(model.provider);
    if (!entry) {
      const normalized = normalizeContext(context);
      return simple ? delegate.streamSimple(model, normalized, options as SimpleStreamOptions) : delegate.stream(model, normalized, options);
    }
    const record = this.call.getStore();
    if (this.sameCall(record, model, context, options, simple) && entry.wrapper !== wrapper && !record.seen.has(wrapper)) {
      record.seen.add(wrapper);
      const normalized = normalizeContext(context);
      return simple ? delegate.streamSimple(model, normalized, options as SimpleStreamOptions) : delegate.stream(model, normalized, options);
    }
    // Only the first outer main entry can claim a projection. Reentry, held calls
    // and independent nested Context/model/signal/mode invocations get fresh gates.
    const binding = !record && simple ? this.takeProjection(ctx, model, context, options as SimpleStreamOptions) : undefined;
    const next: CallRecord = { context, model, signal: options?.signal, simple, seen: new WeakSet() };
    next.seen.add(wrapper);
    return this.call.run(next, () => this.enter(ctx, wrapper, delegate, model, context, options, simple, legacyStream, binding));
  }
  private resolveSystemPrompt(rawPrompt: string): { status: "resolved"; systemPrompt: string } | { status: "legacy-no-reply" } | { status: "unavailable"; detail: SystemPromptResolutionDetail; error: EngineError } | { status: "protocol-error"; detail: SystemPromptResolutionDetail; error: EngineError } {
    let windowClosed = false;
    type CapturedReply =
      | { kind: "ok"; systemPrompt: string }
      | { kind: "unavailable"; reason: string }
      | { kind: "invalid" };
    const replies: CapturedReply[] = [];
    const reply = (result: unknown) => {
      if (windowClosed) return;
      try {
        if (!record(result)) {
          replies.push({ kind: "invalid" });
          return;
        }
        const status = result.status;
        if (status === "ok") {
          const prompt = result.systemPrompt;
          if (typeof prompt === "string") {
            replies.push({ kind: "ok", systemPrompt: prompt });
          } else {
            replies.push({ kind: "invalid" });
          }
        } else if (status === "unavailable") {
          const reason = result.reason;
          if (typeof reason === "string" && reason.length > 0) {
            replies.push({ kind: "unavailable", reason });
          } else {
            replies.push({ kind: "invalid" });
          }
        } else {
          replies.push({ kind: "invalid" });
        }
      } catch {
        replies.push({ kind: "invalid" });
      }
    };
    try {
      this.pi.events.emit(LARVA_RESOLVE_SYSTEM_PROMPT_EVENT, {
        scope: "main",
        systemPrompt: rawPrompt,
        reply,
      } satisfies ResolveSystemPromptRequest);
    } catch {
      windowClosed = true;
      return {
        status: "protocol-error",
        detail: "dispatch-error",
        error: new EngineError("CONFIG", "Larva system prompt resolution event dispatch threw an exception"),
      };
    }
    windowClosed = true;

    if (replies.length === 0) {
      return { status: "legacy-no-reply" };
    }
    if (replies.length > 1) {
      return {
        status: "protocol-error",
        detail: "duplicate-reply",
        error: new EngineError("CONFIG", "Larva system prompt resolution received duplicate replies"),
      };
    }
    const candidate = replies[0]!;
    if (candidate.kind === "ok") {
      return { status: "resolved", systemPrompt: candidate.systemPrompt };
    }
    if (candidate.kind === "unavailable") {
      const safeReasons = ["not ready", "damaged managed boundaries", "ambiguous managed boundaries", "damaged legacy boundaries", "invalid request"] as const;
      const detail = safeReasons.find(reason => reason === candidate.reason) ?? "unavailable";
      return {
        status: "unavailable", detail,
        error: new EngineError("CONFIG", `Larva system prompt is currently unavailable (${detail})`),
      };
    }
    return {
      status: "protocol-error",
      detail: "invalid-payload",
      error: new EngineError("CONFIG", "Larva system prompt resolution returned invalid payload"),
    };
  }

  private enter(ctx: ExtensionContext, wrapper: Provider, delegate: Provider, model: Model<Api>, context: Context | TranscriptContext, options: SimpleStreamOptions | Parameters<Provider["stream"]>[2], simple: boolean, legacyStream: boolean, binding?: BoundProjection) {
    const scope = this.maintenance.getStore();
    const matchesMaintenanceContext = this.matchesMaintenance(context);
    const ownedMaintenance = !simple && scope && !scope.used && matchesMaintenanceContext &&
      scope.request.signal === options?.signal && scope.request.outputTokens === options?.maxTokens &&
      scope.request.model.id === model.id && scope.request.model.provider === model.provider;
    const running = ctx.signal;
    const mainSession = simple && running !== undefined && options?.signal === running && options.sessionId === ctx.sessionManager.getSessionId();
    // Same-context stream() inside the ALS run is Nunc's own maintenance call, even when
    // already used or the output/signal/model binding drifted. Independent nested calls
    // use a different Context object and do not inherit that budget.
    const kind = ownedMaintenance || (!simple && scope && matchesMaintenanceContext) ? "maintenance"
      : mainSession ? "main" : "unknown";
    if (ownedMaintenance) scope.used = true;
    let inputTokens: number | undefined, limit: number | undefined, outputTokens: number | undefined;
    let initialMetadataTokens = 0;
    let enforceInputLimit = true;
    let budgetObservation: Pick<AdmissionObservation, "resolution" | "resolutionDetail" | "inputLimitEnforced" | "estimator" | "outputReserveTokens" | "outputCapTokens" | "plannedInputLimit" | "inputExceededPlan" | "estimateReason" | "hostPromptMatchesRequest" | "anchorTrailingMessages" | "receiptBreakdown" | "memoryIndex" | "memoryContent"> = {};
    let snapshot: MainSnapshot | undefined;
    let clampInput: ((payload: unknown, growth: number) => number) | undefined;
    let clampConfig: EngineConfig | undefined;
    let projection: AdmissionLayoutEvent["projection"];
    let delegated = false;
    let effectiveContext = normalizeContext(context);
    try {
      if (kind === "unknown") {
        this.observe({ kind, outcome: "delegate" });
        const normalized = normalizeContext(context);
        return simple ? delegate.streamSimple(model, normalized, options as SimpleStreamOptions) : delegate.stream(model, normalized, options);
      }
      options?.signal?.throwIfAborted();
      // piComplete supplies no metadata. Do not invent an empty serialized object
      // on maintenance calls whose resolved cap already uses all available room.
      // Supplied metadata and subsequent payload growth still consume capacity;
      // retain the existing main-request accounting unchanged.
      initialMetadataTokens = kind === "maintenance" && options?.metadata === undefined
        ? 0 : textTokens(JSON.stringify(options?.metadata ?? {}));
      if (ctx.modelRegistry.getRegisteredNativeProvider(model.provider) !== wrapper) throw new EngineError("CONFIG", "Provider changed after request preparation; reload before continuing");
      if (legacyStream) throw new EngineError("CONFIG", "Legacy stream overrides are unsupported; select a native Provider without a legacy stream override");
      if (model.samplingParams && Object.keys(model.samplingParams).length || model.samplingParamsByThinkingLevel && Object.keys(model.samplingParamsByThinkingLevel).length || options?.samplingParams && Object.keys(options.samplingParams).length) throw new EngineError("CONFIG", "Raw sampling payload overrides are unsupported");
      if (kind === "maintenance" && !ownedMaintenance) throw new EngineError("INPUT", "Nunc maintenance request already used or changed binding");
      // The wire validator checks shape and associations in replay order.
      // The archival legalCuts scan would count calls in assistants Pi skips.
      validateInterruptedToolBatch(context.messages);
      if (kind === "main") {
        // Stock TUI flushes its compaction queue even after Escape. Reject any
        // resulting request until this run settles; leave scheduling/UI to Pi.
        if (this.cancelledRun) throw new EngineError("CANCELLED", "User cancelled native maintenance; no main transport before run settlement");
        if (model.api === "pi-virtual" || ctx.model?.api !== "pi-virtual" &&
            (ctx.model?.id !== model.id || ctx.model.provider !== model.provider)) throw new EngineError("CONFIG", "Selected model does not match the current session model");
        const config = this.config(ctx, model);
        const currentTools = getCurrentTools(effectiveContext.messages);
        // Keep stock Pi output sizing. outputTokens reports an upper bound;
        // nativeOutputReserve is admission headroom, not a simultaneous output cap.
        if (options?.maxTokens !== undefined) throw new EngineError("CONFIG", "Main maxTokens overrides are unsupported; use stock model defaults");
        outputTokens = config.main.outputTokens;
        if (!model.input.includes("image") && context.messages.some(m => Array.isArray(m.content) && m.content.some(b => b.type === "image"))) throw new EngineError("UNSUPPORTED_INPUT", "Current model does not support images");
        if ("systemPrompt" in context && context.systemPrompt !== undefined && typeof context.systemPrompt !== "string") throw new EngineError("INPUT", "System prompt must be a string or undefined");

        const rawPrompt = getCurrentSystemPrompt(effectiveContext.messages);
        const resolved = this.resolveSystemPrompt(rawPrompt);
        if (resolved.status === "resolved") {
          // v1 resolves the complete current prompt. Like Pi's forced-prompt
          // projection, replace its replayed state once; replaying old deltas
          // afterwards would duplicate content and undo explicit deletions.
          // An unchanged result preserves native history and cache placement.
          if (resolved.systemPrompt !== rawPrompt) {
            const head: SystemMessage = {
              role: "system", content: resolved.systemPrompt,
              toolsAdded: currentTools,
              timestamp: getInitialSystemMessage(effectiveContext.messages)?.timestamp ?? 0,
            };
            effectiveContext = normalizeContext({ messages: [head, ...effectiveContext.messages.filter(message => !isSystemMessage(message))] });
          }
          const currentRecord = this.call.getStore();
          if (currentRecord) currentRecord.effectiveContext = effectiveContext;
        } else if (resolved.status === "unavailable" || resolved.status === "protocol-error") {
          budgetObservation = { resolution: resolved.status, resolutionDetail: resolved.detail };
          throw resolved.error;
        }

        const selected = this.selectReceipt(effectiveContext, model, config.imageTokens, binding, ctx);
        clampConfig = config;
        const worstMessage = (message: Context["messages"][number]) => Math.max(messageTokens(message, config.imageTokens), JSON.stringify(message).length);
        clampInput = (payload, growth) => {
          if (selected.receipt && selected.receiptBreakdown) {
            const trailing = selected.rMessages.slice(selected.receipt.rCount + 1);
            const additionalM = selected.receiptBreakdown.additionalMTokens > 0
              ? Math.max(selected.receiptBreakdown.additionalMTokens, Math.max(0, (selected.hasM ? renderMemoryWithFallback(binding!.memory.slots, binding!.mechanicalFallback).length : 0) - selected.receipt.mContent.length)) : 0;
            return selected.receiptBreakdown.observedU + trailing.reduce((n, m) => n + worstMessage(m), 0)
              + additionalM + config.main.extraInputTokens + Math.max(initialMetadataTokens, JSON.stringify(options?.metadata ?? {}).length) + growth;
          }
          const body = record(payload) ? payload : {};
          const size = (value: unknown) => value === undefined ? 0 : JSON.stringify(value).length;
          const googleConfig = record(body.config) ? body.config : {};
          const chars = ["messages", "input", "contents", "context", "system", "instructions", "system_instruction", "systemInstruction", "tools", "toolConfig", "functions"]
            .reduce((n, key) => n + size(body[key]), 0)
            + ["systemInstruction", "tools", "functions"].reduce((n, key) => n + size(googleConfig[key]), 0);
          return Math.max(estimateTokens, chars) + config.main.extraInputTokens
            + Math.max(initialMetadataTokens, JSON.stringify(options?.metadata ?? {}).length) + growth;
        };
        const deliveredMemoryIndex = selected.validAssociation && selected.hasM
          ? carrierIndexIn(effectiveContext.messages) : undefined;
        let estimateTokens: number;
        let estimator: "pi-heuristic" | "pi-usage-backed";
        if (selected.receipt) {
          estimator = "pi-usage-backed";
          estimateTokens = selected.receiptTokens;
        } else {
          estimator = "pi-heuristic";
          estimateTokens = requestTokens(effectiveContext, config.imageTokens);
        }
        inputTokens = estimateTokens + config.main.extraInputTokens + initialMetadataTokens;
        const plannedInputLimit = inputLimit(model, config.main);
        const hostPromptMatchesRequest = this.hostPromptMatches(ctx, effectiveContext);
        budgetObservation = {
          resolution: resolved.status,
          estimator,
          plannedInputLimit,
          inputExceededPlan: inputTokens > plannedInputLimit,
          outputReserveTokens: config.main.nativeOutputReserve ?? config.main.outputTokens,
          estimateReason: selected.reason,
          ...(selected.receipt ? { anchorTrailingMessages: selected.anchorTrailingMessages } : {}),
          ...(hostPromptMatchesRequest === undefined ? {} : { hostPromptMatchesRequest }),
          ...(omitsRouteOutputCap(model, ctx.modelRegistry) ? { outputCapTokens: null } : {}),
          ...(selected.receiptBreakdown ? { receiptBreakdown: selected.receiptBreakdown } : {}),
          ...(deliveredMemoryIndex !== undefined ? { memoryIndex: deliveredMemoryIndex } : {}),
          ...(binding ? { memoryPresent: binding.memory.slots.length > 0 || binding.mechanicalFallback !== undefined, memoryCarrierCount: context.messages.filter(isNuncCarrier).length,
            memoryContent: (binding.memory.slots.length || binding.mechanicalFallback) ? renderMemoryWithFallback(binding.memory.slots, binding.mechanicalFallback) : "" } : {}),
        };
        limit = mainAdmissionLimit(model, config.main);
        enforceInputLimit = config.main.inputLimit !== undefined;
        budgetObservation.inputLimitEnforced = enforceInputLimit;
        if (selected.validAssociation) projection = { memory: structuredClone(binding!.memory), rCount: selected.rMessages.length, ...(deliveredMemoryIndex !== undefined ? { memoryIndex: deliveredMemoryIndex } : {}) };
        if (enforceInputLimit && inputTokens > limit) throw new EngineError("CAPACITY", `Delivered input estimate ${inputTokens} exceeds main input limit ${limit} (${estimator}); native recovery requires automatic compaction and a summarizable prefix. Otherwise compact explicitly, reduce input or select a larger model`);
        if (selected.validAssociation) {
          const snapshotPrompt = getCurrentSystemPrompt(effectiveContext.messages);
          const snapshotTools = getCurrentTools(effectiveContext.messages);
          snapshot = {
            model: structuredClone(model),
            systemPrompt: snapshotPrompt,
            tools: jsonView(snapshotTools),
            systemHistory: systemHistory(effectiveContext),
            rMessages: jsonView(selected.rMessages),
            rCount: selected.rMessages.length,
            mTokens: selected.currentMTokens,
            mContent: selected.hasM ? renderMemoryWithFallback(binding!.memory.slots, binding!.mechanicalFallback) : "",
            hasM: selected.hasM,
            generation: this.generation,
            payloadBound: true,
            ...(binding && deliveredMemoryIndex !== undefined && selected.hasM ? (() => {
              const anchor = peekMemoryAnchor(ctx.sessionManager.getSessionId(), ctx.sessionManager);
              return anchor?.content === renderMemoryWithFallback(binding.memory.slots, binding.mechanicalFallback) && anchor.prefixEntryIds.length
                ? { cleanupAnchor: { sessionId: ctx.sessionManager.getSessionId(), memory: structuredClone(binding.memory), prefixEntryIds: anchor.prefixEntryIds } }
                : {};
            })() : {}),
          };
        }
      }
      if (kind === "maintenance") {
        const config = this.config(ctx, model);
        // Native Sign in with ChatGPT omits max_output_tokens even when the
        // static openai model also supports API keys. Keep the planning reserve,
        // but authorize/observe the full native output capability on this route.
        const uncapped = omitsRouteOutputCap(model, ctx.modelRegistry);
        outputTokens = uncapped ? model.maxTokens : scope!.request.outputTokens;
        budgetObservation = { estimator: "pi-heuristic", outputReserveTokens: scope!.request.outputTokens, outputCapTokens: uncapped ? null : scope!.request.outputTokens };
        const calibration = scope!.request.calibratedUndercountTokens ?? 0;
        if (!integer(calibration)) throw new EngineError("INPUT", "Invalid maintenance input calibration");
        inputTokens = requestTokens(context, config.imageTokens) + config.extraction.extraInputTokens + initialMetadataTokens + calibration;
        // Keep the same correction through subsequent metadata/payload-growth checks, without charging main requests.
        // The engine/UI resolved this exact request once; authorize that actual reserve.
        limit = inputLimit(model, { ...config.extraction, outputTokens: scope!.request.outputTokens });
        if (inputTokens > limit) throw new EngineError("CAPACITY", `Maintenance input estimate ${inputTokens} exceeds planned input ${limit}; no recursive recovery`);
      }
      const onPayload = options?.onPayload;
      const generation = this.generation;
      const installation = this.installed.get(model.provider);
      // Pi composes before_provider_request in load order and returns the current
      // payload object when handlers return undefined. Compare JSON bytes, not
      // prototypes; re-check only capacity-relevant growth/output/illegal fields.
      const stillOwned = () => this.generation === generation && this.installed.get(model.provider) === installation &&
        ctx.modelRegistry.getRegisteredNativeProvider(model.provider) === wrapper;
      let payloadObserved = false;
      const forwarded = { ...options, onPayload: async (payload: unknown, selected: Model<Api>) => {
        payloadObserved = true;
        let finalInputTokens = inputTokens!;
        let observation: PayloadObservation | undefined;
        let layout: Omit<AdmissionLayoutEvent, "observation"> = { ctx, model, context: effectiveContext, initialMetadataTokens, ...(projection ? { projection } : {}) };
        try {
          const before = jsonView(payload);
          const replacement = await onPayload?.(payload, selected);
          options?.signal?.throwIfAborted();
          if (!stillOwned()) {
            throw new EngineError("CANCELLED", "Request ownership changed during payload preparation");
          }
          const final = replacement === undefined ? payload : replacement;
          const uncapped = omitsRouteOutputCap(selected, ctx.modelRegistry);
          let clampTo: number | undefined;
          authorizePayload({ model: selected, uncapped, before, after: final, replacement: { value: replacement, original: payload },
            inputTokens: inputTokens!, inputLimit: limit!, enforceInputLimit, authorizedOutput: outputTokens!, context: effectiveContext,
            allowSystemInstructionRewrite: kind === "main", allowGoogleMaintenanceJsonSchema: kind === "maintenance",
            inspect: ({ delta, observation: payloadObservation, append, chargedTokens, body }) => {
              const cap = delta.outputAfter;
              budgetObservation.outputCapTokens = cap ?? null;
              if (snapshot && delta.categories.some(c => c !== "output")) snapshot.payloadBound = false;
              observation = payloadObservation;
              layout = { ...layout, payloadGrowth: {
                grewTokens: delta.grewTokens, inputGrewTokens: delta.inputGrewTokens, chargedTokens, append: append.ok,
                ...(append.ok ? { addedTokens: append.addedTokens, addedText: append.addedText } : {}),
              } };
              finalInputTokens = inputTokens! + chargedTokens;
              if (budgetObservation.plannedInputLimit !== undefined) budgetObservation.inputExceededPlan = finalInputTokens > budgetObservation.plannedInputLimit;
              if (kind !== "main" || !clampConfig || !clampInput || uncapped || cap === undefined || hasCoupledThinkingBudget(body)) return;
              const conservativeInput = clampInput(before, Math.max(chargedTokens, delta.grewChars));
              const reserve = model.contextWindow - clampConfig.triggerTokens;
              const safeFloor = Math.min(cap, Math.max(outputFloor(model), reserve, Math.min(32768, Math.floor(model.contextWindow * 0.25))));
              const remaining = Math.floor(model.contextWindow - conservativeInput - clampConfig.main.safetyTokens);
              if (conservativeInput + cap > model.contextWindow && remaining >= safeFloor) clampTo = remaining;
            },
          });
          // Record only the authorized wire cap, not the initial planning estimate.
          if (ownedMaintenance) scope.wireOutputCap = budgetObservation.outputCapTokens ?? null;
          // Apply output-only mitigation only to a hook result that passed authorization.
          if (clampTo !== undefined) budgetObservation.outputCapTokens = clampTo;
          this.observe({ kind, outcome: "delegate", ...budgetObservation, inputTokens: finalInputTokens, inputLimit: limit!, outputTokens: outputTokens!, ...(observation ? { payload: observation } : {}) }, layout);
          return clampTo === undefined ? replacement : cloneWithOutputCap(final, clampTo);
        } catch (error) {
          const code = options?.signal?.aborted ? "CANCELLED" : engineErrorCode(error) ?? "CONFIG";
          const aborted = code === "CANCELLED";
          const capacity = kind === "main" && code === "CAPACITY" && !aborted;
          const errorMessage = `${capacity ? "context_length_exceeded: " : ""}Nunc local ${code}; request=${randomUUID()}; ${types.isNativeError(error) ? error.message : "Request rejected"}`;
          if (capacity && options?.signal) this.rejected.set(errorMessage, options.signal);
          this.observe({ kind, outcome: "reject", code, ...budgetObservation, inputTokens: finalInputTokens, inputLimit: limit!, outputTokens: outputTokens!, ...(observation ? { payload: observation } : {}) }, this.generation === generation ? layout : undefined);
          throw new EngineError(code, errorMessage);
        }
      } };
      // The simple branch receives SimpleStreamOptions from wrapper.streamSimple;
      // raw stream options differ only in API-specific fields and never enter it.
      const currentRecord = this.call.getStore();
      if (currentRecord) currentRecord.effectiveContext = effectiveContext;
      delegated = true;
      const stream = simple ? delegate.streamSimple(model, effectiveContext, forwarded as SimpleStreamOptions) : delegate.stream(model, effectiveContext, forwarded);
      // Providers without a serialized-payload hook (for example Pi's faux
      // provider) have only the Context gate. Report them after completion,
      // never speculatively before a hook can fail.
      const observeCompletion = (message?: AssistantMessage) => {
        if (payloadObserved || !stillOwned()) return;
        const cancelled = options?.signal?.aborted || message?.stopReason === "aborted";
        const failed = cancelled || message === undefined || message.stopReason === "error";
        this.observe({ kind, outcome: "delegate", ...(failed ? { code: cancelled ? "CANCELLED" : "RESPONSE" } : {}),
          ...budgetObservation, inputTokens: inputTokens!, inputLimit: limit!, outputTokens: outputTokens! },
          { ctx, model, context: effectiveContext, initialMetadataTokens, ...(projection ? { projection } : {}) });
      };
      void stream.result().then(message => observeCompletion(message), () => observeCompletion());
      if (snapshot) this.watchCompletion(stream, snapshot, stillOwned);
      return stream;
    } catch (error) {
      if (delegated) {
        this.observe({ kind, outcome: "delegate", code: options?.signal?.aborted ? "CANCELLED" : "RESPONSE", ...budgetObservation },
          { ctx, model, context: effectiveContext, initialMetadataTokens, ...(projection ? { projection } : {}) });
        return lazyStream(model, async () => { throw error; }, undefined, options?.signal);
      }
      const failure = engineErrorCode(error);
      const aborted = options?.signal?.aborted === true || failure === "CANCELLED";
      const code = aborted ? "CANCELLED" : failure ?? "INPUT";
      const capacity = kind === "main" && code === "CAPACITY" && !aborted;
      const errorMessage = `${capacity ? "context_length_exceeded: " : ""}Nunc local ${code}; request=${randomUUID()}; ${types.isNativeError(error) ? error.message : "Request rejected"}`;
      if (capacity && options?.signal) this.rejected.set(errorMessage, options.signal);
      const message: AssistantMessage = { role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, timestamp: Date.now(), stopReason: aborted ? "aborted" : "error", errorMessage, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } } };
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "error", reason: aborted ? "aborted" : "error", error: message }); stream.end();
      this.observe({ kind, outcome: "reject", code, ...budgetObservation, ...(inputTokens === undefined ? {} : { inputTokens, inputLimit: limit!, outputTokens: outputTokens! }) }, { ctx, model, context: effectiveContext, initialMetadataTokens, ...(projection ? { projection } : {}) });
      return stream;
    }
  }
}

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { setImmediate } from "node:timers/promises";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxProvider, InMemoryCredentialStore, normalizeContext, type AssistantMessage, type Context, type TranscriptContext } from "@earendil-works/pi-ai";
import { convertToLlm, ModelRegistry, ModelRuntime, SessionManager, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Admission } from "../../src/pi/admission.js";
import { engineConfig } from "../../src/pi/config.js";
import { usableAssistantUsageTokens } from "../../src/engine/accounting.js";
import { piComplete } from "../../src/engine/pi-model.js";
import { emptyMemory } from "../../src/engine/memory.js";
import { carrierIndexIn, clearMemoryAnchors, peekMemoryAnchor, withEffectiveMemory } from "../../src/pi/projection.js";
import { fixture, responsesSSE } from "./fixtures.js";

async function env() {
  const faux = fauxProvider({ api: "openai-completions", provider: "synthetic-review", models: [{ id: "synthetic", contextWindow: 60000, maxTokens: 8192 }] });
  faux.setResponses(Array.from({ length: 20 }, () => fauxAssistantMessage("synthetic answer")));
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
  const registry = new ModelRegistry(runtime);
  registry.registerProvider(faux.provider);
  const model = faux.getModel();
  const observations: Array<{ kind?: string; outcome?: string; code?: string }> = [];
  const signal = new AbortController().signal;
  const ctx = {
    model,
    signal,
    sessionManager: { getSessionId: () => "synthetic-session" },
    modelRegistry: registry,
  } as unknown as ExtensionContext;
  const admission = new Admission({
    registerProvider(...args: Parameters<ModelRegistry["registerProvider"]>) { registry.registerProvider(...args); },
    unregisterProvider(id: string) { registry.unregisterProvider(id); },
    events: { emit(_name: string, value: unknown) { observations.push(value as { kind?: string; outcome?: string; code?: string }); } },
  } as unknown as ExtensionAPI, () => engineConfig({ budget: { inputLimit: 2000, safetyTokens: 100 } }, model, { reserveTokens: 36000, keepRecentTokens: 1 }));
  admission.ensure(ctx);
  const held = registry.getProvider(model.provider);
  assert(held);
  const options = { signal, sessionId: "synthetic-session" };
  const context: TranscriptContext = normalizeContext({ messages: [{ role: "user", content: "short synthetic input", timestamp: 1 }] });
  const huge: TranscriptContext = normalizeContext({ messages: [{ role: "user", content: "x".repeat(16000), timestamp: 1 }] });
  const rewrap = () => {
    registry.registerProvider({
      ...held,
      streamSimple: (m, c, o) => held.streamSimple(m, c, o),
      stream: (m, c, o) => held.stream(m, c, o),
    });
    admission.ensure(ctx);
    return registry.getProvider(model.provider);
  };
  return { faux, runtime, registry, model, ctx, admission, held, options, context, huge, observations, rewrap };
}

for (const terminal of ["stop", "error", "aborted", "late-cancel", "reject"] as const) test(`no-payload completion settles ${terminal} from the real terminal outcome`, async t => {
  const e = await env(); t.after(() => e.admission.close(e.ctx));
  const controller = new AbortController();
  Object.assign(e.ctx, { signal: controller.signal });
  const completed = Promise.withResolvers<AssistantMessage>();
  e.registry.registerProvider({ ...e.faux.provider, streamSimple() {
    const stream = createAssistantMessageEventStream();
    stream.result = () => completed.promise;
    return stream;
  } });
  e.admission.ensure(e.ctx);
  e.admission.bindProjection({ ...e.options, signal: controller.signal, model: e.model, messages: e.context.messages, memory: { version: 1, nextId: 1, slots: [] } });
  const stream = e.registry.getProvider(e.model.provider)!.streamSimple(e.model, e.context, { ...e.options, signal: controller.signal });
  assert.equal(e.observations.filter(o => o.kind === "main").length, 0, "no speculative recovery before completion");
  if (terminal === "late-cancel") controller.abort();
  if (terminal === "reject") completed.reject(new Error("pre-payload transport rejection"));
  else completed.resolve({ ...fauxAssistantMessage("late completion"), stopReason: terminal === "late-cancel" ? "stop" : terminal });
  await stream.result().catch(() => {});
  await Promise.resolve();
  assert.deepEqual(e.observations.filter(o => o.kind === "main").map(o => [o.outcome, o.code]),
    [["delegate", terminal === "stop" ? undefined : terminal === "aborted" || terminal === "late-cancel" ? "CANCELLED" : "RESPONSE"]]);
});

for (const closeFirst of ["first", "second"] as const) test(`two registry facades share one provider interposer; close ${closeFirst} first`, async t => {
  const a = await env();
  const bRegistry = new ModelRegistry(a.runtime);
  const signal = new AbortController().signal;
  // Two managers may present the same persisted session ID. The request signal
  // identifies which active run owns the gate.
  const bCtx = { ...a.ctx, modelRegistry: bRegistry, signal };
  const bObservations: unknown[] = [];
  const b = new Admission({ events: { emit(_name: string, value: unknown) { bObservations.push(value); } } } as ExtensionAPI,
    (_ctx, model) => engineConfig({ budget: { inputLimit: 10000, safetyTokens: 100 } }, model, { reserveTokens: 36000, keepRecentTokens: 1 }));
  t.after(() => { a.admission.close(a.ctx); b.close(bCtx); });
  const registered = a.registry.getRegisteredNativeProvider(a.model.provider);
  b.ensure(bCtx);
  assert.equal(bRegistry.getRegisteredNativeProvider(a.model.provider), registered);
  assert.equal((await a.registry.streamSimple(a.model, a.huge, a.options).result()).stopReason, "error");
  assert.equal((await bRegistry.streamSimple(a.model, a.huge, { ...a.options, signal }).result()).stopReason, "stop");
  assert.equal(a.observations.filter(o => o.kind === "main").length, 1);
  assert.equal(bObservations.filter(o => (o as { kind?: string }).kind === "main").length, 1);
  if (closeFirst === "first") a.admission.close(a.ctx); else b.close(bCtx);
  assert.equal(bRegistry.getRegisteredNativeProvider(a.model.provider), registered);
  const surviving = closeFirst === "first" ? { ...a.options, signal } : a.options;
  assert.equal((await bRegistry.streamSimple(a.model, a.huge, surviving).result()).stopReason, closeFirst === "first" ? "stop" : "error");
  if (closeFirst === "first") b.close(bCtx); else a.admission.close(a.ctx);
  assert.equal(bRegistry.getRegisteredNativeProvider(a.model.provider), a.faux.provider);
});

test("provider replacement prevents an in-flight completion from restoring an old receipt", async t => {
  const e = await env(); t.after(() => e.admission.close(e.ctx));
  const completed = Promise.withResolvers<AssistantMessage>();
  e.registry.registerProvider({ ...e.faux.provider, streamSimple() {
    const stream = createAssistantMessageEventStream();
    stream.result = () => completed.promise;
    return stream;
  } });
  e.admission.ensure(e.ctx);
  e.admission.bindProjection({ ...e.options, model: e.model, messages: e.context.messages, memory: { version: 1, nextId: 1, slots: [] } });
  const pending = e.registry.getProvider(e.model.provider)!.streamSimple(e.model, e.context, e.options);
  e.registry.registerProvider(e.faux.provider);
  e.admission.ensure(e.ctx);
  const first = { ...fauxAssistantMessage("old completion"), api: e.model.api, provider: e.model.provider, model: e.model.id };
  completed.resolve(first);
  await pending.result();
  const follow = normalizeContext({ messages: [...e.context.messages, first, { role: "user", content: "next", timestamp: 2 }] });
  e.admission.bindProjection({ ...e.options, model: e.model, messages: follow.messages, memory: { version: 1, nextId: 1, slots: [] } });
  await e.registry.getProvider(e.model.provider)!.streamSimple(e.model, follow, e.options).result();
  assert.equal((e.observations.at(-1) as { estimateReason?: string }).estimateReason, "no-receipt");
});

test("a usable main completion with empty M clears the previous cleanup anchor", async t => {
  const e = await env(); t.after(() => e.admission.close(e.ctx));
  const manager = SessionManager.inMemory();
  const { sessionId } = e.options;
  const session = { sessionId, sessionManager: e.ctx.sessionManager };
  t.after(() => clearMemoryAnchors(sessionId, session.sessionManager));
  const entryId = manager.appendMessage({ role: "user", content: "Establish a source prefix", timestamp: 1 });
  const memory = { ...emptyMemory(), nextId: 2, slots: [{ id: "s1", text: "First sent memory" }] };
  const send = async (m: typeof memory) => {
    const messages = withEffectiveMemory(manager.buildSessionContext().messages, m, { ...session, entries: manager.buildContextEntries() });
    const context = normalizeContext({ messages: convertToLlm(messages) });
    const memoryIndex = carrierIndexIn(context.messages);
    const prefixEntryIds = peekMemoryAnchor(sessionId, session.sessionManager)?.prefixEntryIds;
    e.admission.bindProjection({ ...e.options, model: e.model, messages: context.messages, memory: m,
      ...(memoryIndex !== undefined ? { memoryIndex } : {}),
      ...(prefixEntryIds ? { prefixEntryIds } : {}),
    });
    prefixEntryIds?.splice(0, 1, "caller mutation");
    const response = await e.held.streamSimple(e.model, context, e.options).result();
    assert.notEqual(usableAssistantUsageTokens(response), undefined);
  };

  await send(memory);
  assert.deepEqual(peekMemoryAnchor(sessionId, session.sessionManager)?.prefixEntryIds, [entryId]);
  assert.deepEqual(e.admission.cleanupAnchor(sessionId, memory), [entryId], "binding owns an independent copy of the sent prefix");
  manager.appendMessage({ role: "user", content: "Continue without memory", timestamp: 2 });
  await send(emptyMemory());
  assert.equal(e.admission.cleanupAnchor(sessionId, memory), undefined);
});

test("maintenance admission carries its measured correction through native input checks without charging main requests", async t => {
  const e = await env(); t.after(() => e.admission.close(e.ctx));
  const complete = e.admission.complete(piComplete(e.registry));
  const request = { model: e.model, context: e.context, outputTokens: 8192, signal: e.options.signal };
  const allowed = await complete({ ...request, calibratedUndercountTokens: 500 }) as AssistantMessage;
  assert.equal(allowed.stopReason, "stop"); assert.equal(e.faux.state.callCount, 1);
  const blocked = await complete({ ...request, calibratedUndercountTokens: 1900 }) as AssistantMessage;
  assert.equal(blocked.stopReason, "error"); assert.match(blocked.errorMessage ?? "", /Maintenance input estimate/);
  assert.equal(e.faux.state.callCount, 1, "measured extra input cannot consume capacity behind the engine's preflight");
  const invalid = await complete({ ...request, calibratedUndercountTokens: -1 }) as AssistantMessage;
  assert.equal(invalid.stopReason, "error"); assert.match(invalid.errorMessage ?? "", /Invalid maintenance input calibration/);
  assert.equal(e.faux.state.callCount, 1);
  const main = await e.registry.streamSimple(e.model, e.context, e.options).result();
  assert.equal(main.stopReason, "stop"); assert.equal(e.faux.state.callCount, 2, "main uses its own unchanged admission estimate");
});

test("explicit maintenance wrapping owns the second provider without taking over its independent calls", async t => {
  const e = await env(); t.after(() => e.admission.close(e.ctx));
  const secondary = fauxProvider({ api: "openai-completions", provider: "secondary", models: [{ id: "extraction", contextWindow: 18000, maxTokens: 10000 }] });
  secondary.setResponses([fauxAssistantMessage("Independent response"), fauxAssistantMessage("Maintenance response")]);
  const model = secondary.getModel();
  e.registry.registerProvider(secondary.provider);
  e.admission.ensure(e.ctx, model);
  assert.notEqual(e.registry.getRegisteredNativeProvider(model.provider), secondary.provider);
  assert.equal(e.registry.getRegisteredNativeProvider(e.model.provider), e.held);
  const request = { model, context: e.context, outputTokens: 9000, signal: e.options.signal };
  const direct = piComplete(e.registry);
  const complete = e.admission.complete(direct);
  assert.equal((await direct(request) as AssistantMessage).stopReason, "stop");
  assert.equal((await complete({ ...request, context: e.huge }) as AssistantMessage).stopReason, "error");
  assert.equal((await complete(request) as AssistantMessage).stopReason, "stop");
  assert.equal(secondary.state.callCount, 2);
  assert.deepEqual(e.observations.map(o => [o.kind, o.outcome, o.code]), [
    ["unknown", "delegate", undefined], ["maintenance", "reject", "CAPACITY"], ["maintenance", "delegate", undefined],
  ]);
  e.admission.close(e.ctx);
  assert.equal(e.registry.getRegisteredNativeProvider(model.provider), secondary.provider);
  assert.equal(e.registry.getRegisteredNativeProvider(e.model.provider), e.faux.provider);
});

test("native interposition preserves declarative per-model headers through Pi authentication and serialization", async t => {
  const e = await env();
  t.after(() => e.admission.close(e.ctx));
  const received: Array<string | string[] | undefined> = [];
  const server = createServer((req, res) => {
    req.resume();
    received.push(req.headers["x-declared-model"]);
    const sse = responsesSSE(e.model.id, "header fixture");
    res.writeHead(200, { "content-type": "text/event-stream" });
    void sse.text().then(text => res.end(text));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  const address = server.address(); assert(address && typeof address === "object");
  const { id, name, contextWindow, maxTokens, cost } = e.model;
  e.registry.registerProvider(e.model.provider, { api: "openai-responses", baseUrl: `http://127.0.0.1:${address.port}/v1`, apiKey: "mock-key",
    models: [{ id, name, contextWindow, maxTokens, cost, reasoning: false, input: ["text"], headers: { "X-Declared-Model": "tenant-${NUNC_HEADER_ID}" } }] });
  const model = e.registry.find(e.model.provider, id); assert(model);
  const ctx = { ...e.ctx, model };
  e.admission.ensure(ctx);
  const options = { ...e.options, apiKey: "mock-key", env: { NUNC_HEADER_ID: "example" } };
  for (const headers of [undefined, { "x-declared-model": "caller-override" }]) {
    const response = await e.registry.streamSimple(model, e.context, { ...options, ...(headers ? { headers } : {}) }).result();
    assert.equal(response.stopReason, "stop", response.errorMessage ?? "");
  }
  assert.deepEqual(received, ["tenant-example", "caller-override"]);

  const provider = e.registry.getProvider(model.provider)!;
  const later = normalizeContext({ messages: [{ role: "user", content: "Later valid dispatch", timestamp: 2 }] });
  const bind = (context: TranscriptContext, signal = options.signal) => e.admission.bindProjection({ ...options, signal, model,
    messages: context.messages, memory: { version: 1, nextId: 1, slots: [] }, checkpoint: { id: "saved", leafId: "leaf" } });
  const error = /Failed to resolve declarative model header "X-Declared-Model"/;
  const missing = { ...options, env: { NUNC_HEADER_ID: "" } };
  // Use a sandboxed SDK env, not a runtime request option that Pi may reject
  // before it invokes the provider wrapper.
  const previous = process.env.NUNC_HEADER_ID;
  delete process.env.NUNC_HEADER_ID;
  t.after(() => { if (previous !== undefined) process.env.NUNC_HEADER_ID = previous; });
  for (const mode of ["missing", "abort", "supersede", "preserve"] as const) await t.test(`first-main ownership: ${mode}`, async () => {
    e.admission.invalidateUsage();
    const inputs: number[] = [];
    e.admission.afterCompaction(() => input => { inputs.push(input); });
    const priorRequests = received.length;
    const rejectHeader = async (stream: ReturnType<typeof provider.stream>) => {
      const failure = await stream.result();
      assert.equal(failure.stopReason, "error");
      assert.match(failure.errorMessage ?? "", error);
    };
    if (mode === "abort") {
      const signal = AbortSignal.abort(new Error("fixture pre-dispatch abort"));
      Object.assign(ctx, { signal });
      try {
        bind(e.context, signal);
        const aborted = await provider.streamSimple(model, e.context, { ...missing, signal }).result();
        assert.equal(aborted.stopReason, "aborted");
        assert.equal(aborted.errorMessage, "fixture pre-dispatch abort");
      } finally { Object.assign(ctx, { signal: options.signal }); }
    } else if (mode === "missing") {
      bind(e.context);
      await rejectHeader(provider.streamSimple(model, e.context, missing));
    } else if (mode === "supersede") {
      const preparing = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
      bind(e.context);
      const first = provider.streamSimple(model, e.context, { ...options, onPayload: async () => {
        preparing.resolve(); await release.promise;
      } }).result();
      try {
        await Promise.race([preparing.promise, first]);
        await rejectHeader(provider.streamSimple(model, later, missing));
      } finally { release.resolve(); }
      assert.equal((await first).stopReason, "stop");
      assert.deepEqual(inputs, [], "a failed outer dispatch supersedes unresolved evidence");
    } else {
      const unrelated = { ...missing, signal: new AbortController().signal };
      await rejectHeader(provider.streamSimple(model, e.context, unrelated));
      await rejectHeader(provider.stream(model, e.context, missing));
      await e.admission.complete(async request => {
        const context = normalizeContext(request.context);
        await rejectHeader(provider.stream(model, context, { ...missing, maxTokens: request.outputTokens }));
        const retry = await provider.stream(model, context, { ...options, maxTokens: request.outputTokens }).result();
        assert.equal(retry.stopReason, "stop", retry.errorMessage ?? "");
        return retry;
      })({ model, context: e.context, signal: options.signal, outputTokens: 128 });
    }
    assert.equal(received.length - priorRequests, mode === "supersede" || mode === "preserve" ? 1 : 0);
    bind(later);
    const response = await provider.streamSimple(model, later, { ...options, ...(mode === "preserve" ? { onPayload: async () => {
      await rejectHeader(provider.streamSimple(model, e.context, missing));
    } } : {}) }).result();
    assert.equal(response.stopReason, "stop", response.errorMessage ?? "");
    assert.deepEqual(inputs, mode === "preserve" ? [12] : []);
  });

  await t.test("same-call reentry through the held wrapper keeps its headers and the outer claim", async () => {
    e.registry.registerProvider({ ...provider, streamSimple: (m, c, o) => provider.streamSimple(m, c, o) });
    e.admission.ensure(ctx);
    const inputs: number[] = [];
    e.admission.afterCompaction(() => input => { inputs.push(input); });
    bind(later);
    const observations = e.observations.length;
    const requests = received.length;
    const response = await e.registry.getProvider(model.provider)!.streamSimple(model, later, options).result();
    assert.equal(response.stopReason, "stop", response.errorMessage ?? "");
    assert.deepEqual(received.slice(requests), ["tenant-example"]);
    assert.deepEqual(e.observations.slice(observations).map(o => [o.kind, o.outcome]), [["main", "delegate"]]);
    assert.deepEqual(inputs, [12]);
  });
});

test("the virtual selection admits the routed physical model and uses its receipts", async t => {
  const observations: Array<{ kind?: string; outcome?: string; estimator?: string; outputTokens?: number; code?: string }> = [];
  const f = await fixture({ config: { budget: { inputLimit: 12000 } }, bus: bus => {
    bus.on("nunc:admission", event => { observations.push(event as typeof observations[number]); });
  } });
  t.after(() => f.close());
  const route = fauxProvider({ api: "openai-completions", provider: "routed-physical", models: [{ id: "target", contextWindow: 60000, maxTokens: 4096 }] });
  route.setResponses([fauxAssistantMessage("first"), fauxAssistantMessage("second")]);
  const model = route.getModel();
  const registry = new ModelRegistry(f.modelRuntime);
  registry.registerProvider(route.provider);
  await f.modelRuntime.refresh({ allowNetwork: false });
  registry.registerVirtualModel({ provider: "virtual-fixture", id: "router", name: "Fixture router", contextWindow: 90000, maxTokens: 16384,
    route: () => ({ model, thinkingLevel: "off" }) });
  const virtual = registry.find("virtual-fixture", "router"); assert(virtual);
  await f.runtime.session.setModel(virtual);
  await f.runtime.session.prompt("first prompt");
  await f.runtime.session.prompt("continue");
  await f.runtime.session.prompt("x".repeat(65000));
  assert.equal(route.state.callCount, 2);
  const main = observations.filter(o => o.kind === "main");
  assert.deepEqual(main.map(o => [o.outcome, o.outputTokens, o.estimator, o.code]), [
    ["delegate", 4096, "pi-heuristic", undefined], ["delegate", 4096, "pi-usage-backed", undefined],
    ["reject", 4096, "pi-usage-backed", "CAPACITY"],
  ]);
});

test("Pi does not warm the pre-admission request when its economy would have sent it", { timeout: 5000 }, async t => {
  const decision = Promise.withResolvers<string>();
  const f = await fixture({ extras: [{ name: "observe-native-warming", factory(pi) {
    pi.on("cache_warming_decision", event => { decision.resolve(event.action); });
  } }] });
  t.after(() => f.close());
  const base = f.faux.getModel();
  const model = { ...base, cost: { ...base.cost, input: 100000 }, promptCache: { short: 10.05 } };
  new ModelRegistry(f.modelRuntime).registerProvider({ ...f.faux.provider, getModels: () => [model] });
  await f.runtime.session.setModel(model);
  f.runtime.session.setCacheWarmingMode("idle");
  await f.runtime.session.prompt("Warmable request");
  assert.equal(await decision.promise, "warm", "native economics would replay this request");
  await setImmediate();
  const status = f.runtime.session.cacheWarmingStatus;
  assert(status?.state === "inactive");
  assert.equal(status.reason, "stopped by extension");
  assert.equal(f.faux.state.callCount, 1, "only the real main request reached the provider");
});

test("closing admission restores the complete native-registry legacy configuration", async () => {
  const e = await env();
  e.registry.unregisterProvider(e.model.provider);
  const legacy: NonNullable<ReturnType<ModelRegistry["getRegisteredProviderConfig"]>> = {
    api: "openai-completions", baseUrl: "https://controlled.invalid",
    models: [{ id: e.model.id, name: e.model.name, reasoning: false, input: ["text"], cost: e.model.cost,
      contextWindow: e.model.contextWindow, maxTokens: e.model.maxTokens, samplingParams: undefined }],
  };
  e.registry.registerProvider(e.model.provider, legacy);
  const saved = e.registry.getRegisteredProviderConfig(e.model.provider); assert(saved);
  e.admission.ensure(e.ctx);
  assert(e.registry.getRegisteredNativeProvider(e.model.provider));
  e.admission.close(e.ctx);
  assert.equal(e.registry.getRegisteredNativeProvider(e.model.provider), undefined);
  assert.deepEqual(e.registry.getRegisteredProviderConfig(e.model.provider), saved);
  assert(e.registry.getProvider(e.model.provider));
});

test("held older wrapper still applies capacity; inner wrap on the live chain still sends", async () => {
  const e = await env();
  const latest = e.rewrap();
  assert(latest);
  const ok = await latest.streamSimple(e.model, e.context, e.options).result();
  assert.equal(ok.stopReason, "stop", ok.errorMessage ?? "");
  const guarded = await latest.streamSimple(e.model, e.huge, e.options).result();
  assert.equal(guarded.stopReason, "error");
  assert.match(guarded.errorMessage ?? "", /exceeds main input limit/);
  const held = await e.held.streamSimple(e.model, e.huge, e.options).result();
  assert.equal(held.stopReason, "error");
  assert.match(held.errorMessage ?? "", /Provider changed after request preparation|exceeds main input limit/);
  assert.equal(e.faux.state.callCount, 1);
});

test("prepareRequest header await wrap does not skip admission on the captured wrapper", async () => {
  const e = await env();
  const before = e.faux.state.callCount;
  const escaped = await e.runtime.streamSimple(e.model, e.huge, {
    ...e.options,
    transformHeaders: async headers => {
      e.rewrap();
      return headers;
    },
  }).result();
  assert.equal(escaped.stopReason, "error", escaped.errorMessage ?? "");
  assert.equal(e.faux.state.callCount, before);
  assert.deepEqual(e.observations.filter(o => o.kind === "main").map(o => [o.outcome, o.code]), [["reject", "CONFIG"]]);
});

test("maintenance same-Context replay via a held older wrapper cannot consume a second extraction", async () => {
  const e = await env();
  const latest = e.rewrap();
  assert(latest);
  let statuses: string[] | undefined;
  await e.admission.complete(async request => {
    const options = { signal: request.signal, maxTokens: request.outputTokens };
    const normalized = normalizeContext(request.context);
    const first = await latest.stream(e.model, normalized, options).result();
    const guarded = await latest.stream(e.model, normalized, options).result();
    const held = await e.held.stream(e.model, normalized, options).result();
    statuses = [first.stopReason, guarded.stopReason, held.stopReason];
    assert.match(guarded.errorMessage ?? "", /already used or changed binding/);
    assert.equal(held.stopReason, "error");
    return first;
  })({ model: e.model, context: e.context, signal: e.options.signal, outputTokens: 128 });
  assert.deepEqual(statuses, ["stop", "error", "error"]);
  assert.equal(e.faux.state.callCount, 1);
});

test("held older wrapper replay from inside the native callback cannot send twice", async () => {
  const e = await env();
  const latest = e.rewrap();
  assert(latest);
  let replay: string | undefined;
  await e.admission.complete(async request => {
    const options = { signal: request.signal, maxTokens: request.outputTokens };
    const normalized = normalizeContext(request.context);
    e.faux.setResponses([async () => {
      const nested = await e.held.stream(e.model, normalized, options).result();
      replay = nested.stopReason;
      return fauxAssistantMessage("synthetic answer");
    }]);
    return latest.stream(e.model, normalized, options).result();
  })({ model: e.model, context: e.context, signal: e.options.signal, outputTokens: 128 });
  assert.equal(replay, "error");
  assert.equal(e.faux.state.callCount, 1);
});

test("held older wrapper oversize from inside the native callback still runs main admission", async () => {
  const e = await env();
  const latest = e.rewrap();
  assert(latest);
  let nested: string | undefined;
  let nestedMessage: string | undefined;
  e.faux.setResponses([async () => {
    const extra = await e.held.streamSimple(e.model, e.huge, e.options).result();
    nested = extra.stopReason;
    nestedMessage = extra.errorMessage;
    return fauxAssistantMessage("synthetic answer");
  }]);
  const first = await latest.streamSimple(e.model, e.context, e.options).result();
  assert.equal(first.stopReason, "stop", first.errorMessage ?? "");
  assert.equal(nested, "error");
  assert.match(nestedMessage ?? "", /exceeds main input limit|Provider changed after request preparation/);
  assert.equal(e.faux.state.callCount, 1);
});

test("repeated same-length completed calls keep a bounded receipt and bind the actual response", async () => {
  const e = await env();
  const provider = e.registry.getProvider(e.model.provider);
  assert(provider);
  // This component test supplies the same explicit projection boundary used by
  // the context hook; unassociated direct provider calls cannot mint receipts.
  const bind = (context: Context | TranscriptContext) => e.admission.bindProjection({ sessionId: e.options.sessionId, signal: e.options.signal, model: e.model, messages: context.messages, memory: { version: 1, nextId: 1, slots: [] } });
  bind(e.context);
  let completed = await provider.streamSimple(e.model, e.context, e.options).result();
  assert.equal(completed.stopReason, "stop", completed.errorMessage ?? "");
  for (let i = 0; i < 11; i++) {
    bind(e.context);
    completed = await provider.streamSimple(e.model, e.context, e.options).result();
    assert.equal(completed.stopReason, "stop", completed.errorMessage ?? "");
  }
  await Promise.resolve();
  e.observations.length = 0;
  const follow: TranscriptContext = normalizeContext({ messages: [e.context.messages[0]!, completed, { role: "user", content: "next synthetic turn", timestamp: 2 }] });
  bind(follow);
  const next = await provider.streamSimple(e.model, follow, e.options).result();
  assert.equal(next.stopReason, "stop", next.errorMessage ?? "");
  const reused = e.observations.filter(o => o.kind === "main").at(-1) as { estimator?: string } | undefined;
  assert.equal(reused?.estimator, "pi-usage-backed");
  e.admission.invalidateUsage();
  e.observations.length = 0;
  const after = await provider.streamSimple(e.model, follow, e.options).result();
  assert.equal(after.stopReason, "stop", after.errorMessage ?? "");
  const fresh = e.observations.filter(o => o.kind === "main").at(-1) as { estimator?: string } | undefined;
  assert.equal(fresh?.estimator, "pi-heuristic");
  e.admission.close(e.ctx);
});

for (const total of [8, 9]) test(`component receipt ring retains eight distinct responses: total=${total}`, async t => {
  const e = await env(); t.after(() => e.admission.close(e.ctx));
  const provider = e.registry.getProvider(e.model.provider)!;
  const bind = (context: TranscriptContext) => e.admission.bindProjection({ ...e.options, model: e.model,
    messages: context.messages, memory: { version: 1, nextId: 1, slots: [] } });
  bind(e.context);
  const first = await provider.streamSimple(e.model, e.context, e.options).result();
  assert.equal(first.stopReason, "stop");
  for (let i = 1; i < total; i++) {
    // Same model, system, tools and R length are insufficient for equivalence.
    const distinct = normalizeContext({ messages: [{ role: "user", content: `distinct-${i}`, timestamp: i }] });
    bind(distinct);
    assert.equal((await provider.streamSimple(e.model, distinct, e.options).result()).stopReason, "stop");
  }
  const follow = normalizeContext({ messages: [...e.context.messages, first, { role: "user", content: "continue first", timestamp: total }] });
  bind(follow);
  assert.equal((await provider.streamSimple(e.model, follow, e.options).result()).stopReason, "stop");
  const last = e.observations.filter(o => o.kind === "main").at(-1) as { estimator?: string; estimateReason?: string };
  assert.equal(last.estimator, total === 8 ? "pi-usage-backed" : "pi-heuristic");
  assert.equal(last.estimateReason, total === 8 ? "matching-receipt" : "messages-mismatch");
});

test("receipt U sums real input/cache/output components instead of inconsistent totalTokens", async () => {
  const e = await env();
  // Controlled Provider result only; this is an admission component check, not
  // evidence for a native serializer or a remote service's usage reporting.
  e.registry.registerProvider({ ...e.faux.provider, streamSimple(model) {
    const stream = createAssistantMessageEventStream();
    const message = { ...fauxAssistantMessage("controlled usage"), api: model.api, provider: model.provider, model: model.id };
    message.usage = { ...message.usage, input: 100, cacheRead: 20, cacheWrite: 5, output: 10, totalTokens: 1 };
    queueMicrotask(() => { stream.push({ type: "done", reason: "stop", message }); stream.end(message); });
    return stream;
  } });
  e.admission.ensure(e.ctx);
  const provider = e.registry.getProvider(e.model.provider)!;
  const bind = (messages: Context["messages"]) => e.admission.bindProjection({ sessionId: e.options.sessionId, signal: e.options.signal, model: e.model, messages, memory: { version: 1, nextId: 1, slots: [] } });
  bind(e.context.messages);
  const first = await provider.streamSimple(e.model, e.context, e.options).result();
  const follow: TranscriptContext = normalizeContext({ messages: [...e.context.messages, first, { role: "user", content: "next", timestamp: 2 }] });
  bind(follow.messages);
  await provider.streamSimple(e.model, follow, e.options).result();
  assert.equal((e.observations.filter(o => o.kind === "main").at(-1) as any).receiptBreakdown.observedU, 135);
  e.admission.close(e.ctx);
});

for (const mode of ["bound", "unbound", "zero-input", "no-usage", "wrong-model", "error", "cancelled", "reordered", "generation"] as const) {
  test(`first post-compaction claim does not migrate between dispatches: ${mode}`, async t => {
    const e = await env(); t.after(() => e.admission.close(e.ctx));
    const pending = Promise.withResolvers<AssistantMessage>();
    const controller = new AbortController();
    Object.assign(e.ctx, { signal: controller.signal });
    const options = { ...e.options, signal: controller.signal };
    const reply = { ...fauxAssistantMessage("usage"), api: e.model.api, provider: e.model.provider, model: e.model.id,
      usage: { ...fauxAssistantMessage("").usage, input: 100, cacheRead: 20, cacheWrite: 5, output: 60, totalTokens: 1 } };
    let sends = 0;
    e.registry.registerProvider({ ...e.faux.provider, streamSimple() {
      const stream = createAssistantMessageEventStream();
      const result = sends++ === 0 ? pending.promise : Promise.resolve(reply);
      stream.result = () => result;
      return stream;
    } });
    e.admission.ensure(e.ctx);
    const provider = e.registry.getProvider(e.model.provider)!;
    const reports: number[] = [];
    const claims: unknown[] = [];
    const path = { id: "saved-checkpoint", leafId: "dispatch-leaf" };
    e.admission.afterCompaction((ctx, model, _config, checkpoint) => {
      claims.push([ctx, model, checkpoint]);
      return input => { reports.push(input); };
    });
    const extraction = await e.admission.complete(piComplete(e.registry))({ model: e.model, context: e.context, outputTokens: 128, signal: controller.signal }) as AssistantMessage;
    assert.equal(extraction.stopReason, "stop", "maintenance does not consume the claim");
    const dispatch = (bound: boolean) => {
      if (bound) e.admission.bindProjection({ ...options, model: e.model, messages: e.context.messages,
        memory: { version: 1, nextId: 1, slots: [] }, checkpoint: path });
      return provider.streamSimple(e.model, e.context, options).result();
    };
    const first = dispatch(mode !== "unbound");
    if (mode === "reordered") await dispatch(true);
    if (mode === "generation") e.admission.invalidateUsage();
    if (mode === "cancelled") controller.abort();
    const zero = { ...reply.usage, input: 0, cacheRead: 0, cacheWrite: 0 };
    pending.resolve(mode === "wrong-model" ? { ...reply, model: "other" }
      : mode === "error" ? { ...reply, stopReason: "error" }
        : mode === "zero-input" ? { ...reply, usage: zero }
          : mode === "no-usage" ? { ...reply, usage: { ...zero, output: 0, totalTokens: 0 } } : reply);
    await first;
    if (mode !== "cancelled" && mode !== "reordered") await dispatch(true);
    assert.deepEqual(claims, mode === "unbound" ? [] : [[e.ctx, e.model, path]]);
    assert.deepEqual(reports, mode === "bound" ? [125] : []);
  });
}

test("shared assistant usage validation uses component sums", async t => {
  const e = await env(); t.after(() => e.admission.close(e.ctx));
  const message = { ...fauxAssistantMessage("usage"), api: e.model.api, provider: e.model.provider, model: e.model.id,
    usage: { ...fauxAssistantMessage("").usage, input: 100, cacheRead: 20, cacheWrite: 5, output: 10, totalTokens: 1 } };
  assert.equal(usableAssistantUsageTokens(message), 135);
  for (const stopReason of ["error", "aborted"] as const) assert.equal(usableAssistantUsageTokens({ ...message, stopReason }), undefined);
  for (const input of [-1, NaN, Infinity, 0.5, "100"]) assert.equal(usableAssistantUsageTokens({ ...message, usage: { ...message.usage, input } }), undefined);
  assert.equal(usableAssistantUsageTokens({ ...message, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 100 } }), undefined);
});

test("ambiguous projection witnesses and missing bindings cannot establish pure-R receipts", async () => {
  const e = await env();
  const first = e.context.messages[0]!;
  const second: Context["messages"][number] = { role: "user", content: "second witness", timestamp: 2 };
  const context: TranscriptContext = normalizeContext({ messages: [first, second] });
  const bind = (messages: Context["messages"]) => e.admission.bindProjection({ sessionId: e.options.sessionId, signal: e.options.signal, model: e.model, messages, memory: { version: 1, nextId: 1, slots: [] } });
  bind(context.messages);
  bind([second, first]);
  const response = await e.held.streamSimple(e.model, context, e.options).result();
  assert.equal(e.faux.state.callCount, 1);
  assert.equal(response.stopReason, "stop");
  assert.equal((e.observations.filter(o => o.kind === "main").at(-1) as any).estimateReason, "messages-mismatch");
  e.admission.invalidateUsage();
  const unbound = await e.held.streamSimple(e.model, context, e.options).result();
  const follow: TranscriptContext = normalizeContext({ messages: [first, second, unbound, { role: "user", content: "follow unbound", timestamp: 3 }] });
  bind(follow.messages);
  await e.held.streamSimple(e.model, follow, e.options).result();
  assert.equal((e.observations.filter(o => o.kind === "main").at(-1) as any).estimateReason, "no-receipt");
  e.admission.close(e.ctx);
});

test("after close, leftover wrappers stay transparent; a different signal stays independent", async () => {
  const e = await env();
  const latest = e.rewrap();
  assert(latest);
  const independent = await latest.streamSimple(e.model, e.huge, { ...e.options, signal: AbortSignal.any([e.options.signal]) }).result();
  assert.equal(independent.stopReason, "stop");
  assert.equal(e.observations[0]?.kind, "unknown");
  e.admission.close(e.ctx);
  Object.defineProperty(e.ctx, "signal", { get: () => { throw new Error("stale ctx access"); } });
  const after = await latest.streamSimple(e.model, e.context, e.options).result();
  assert.equal(after.stopReason, "stop", after.errorMessage ?? "");
});

test("equal-content nested maintenance requests retain independent native identity", async () => {
  const e = await env();
  let nested: string | undefined;
  await e.admission.complete(async request => {
    e.faux.setResponses([async context => {
      // Same contents, model, output and signal; a distinct request owns no
      // maintenance allowance and cannot be rejected as its parent's replay.
      const other = normalizeContext(structuredClone(context));
      nested = (await e.held.stream(e.model, other, { signal: request.signal, maxTokens: request.outputTokens }).result()).stopReason;
      return fauxAssistantMessage("outer maintenance");
    }, fauxAssistantMessage("independent nested")]);
    return e.registry.complete(e.model, request.context, { signal: request.signal, maxTokens: request.outputTokens });
  })({ model: e.model, context: { systemPrompt: "legacy maintenance", messages: e.context.messages }, signal: e.options.signal, outputTokens: 128 });
  assert.equal(nested, "stop");
  assert.equal(e.faux.state.callCount, 2);
  assert(e.observations.some(o => o.kind === "unknown" && o.outcome === "delegate"));
  e.admission.close(e.ctx);
});

test("receipt invalidates when system history changes then reverts to the same effective state", async () => {
  const e = await env();
  const initial = { role: "system" as const, content: "", sections: { rule: "original" }, timestamp: 0 };
  const first = normalizeContext({ messages: [initial, ...e.context.messages] });
  const bind = (context: TranscriptContext) => e.admission.bindProjection({ sessionId: e.options.sessionId, signal: e.options.signal,
    model: e.model, messages: context.messages, memory: { version: 1, nextId: 1, slots: [] } });
  bind(first);
  const response = await e.held.streamSimple(e.model, first, e.options).result();
  assert.equal(response.stopReason, "stop");
  const next = normalizeContext({ messages: [...first.messages, response,
    { role: "system", content: "", sections: { rule: "temporary" }, timestamp: 2 },
    { role: "system", content: "", sections: { rule: "original" }, timestamp: 3 },
    { role: "user", content: "continue", timestamp: 4 }] });
  bind(next);
  assert.equal((await e.held.streamSimple(e.model, next, e.options).result()).stopReason, "stop");
  const observation = e.observations.filter(o => o.kind === "main").at(-1) as { estimator?: string; estimateReason?: string };
  assert.equal(observation.estimator, "pi-heuristic");
  assert.equal(observation.estimateReason, "system-mismatch");
  e.admission.close(e.ctx);
});

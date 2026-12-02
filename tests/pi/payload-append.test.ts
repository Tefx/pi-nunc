import { test } from "node:test";
import assert from "node:assert/strict";
import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openrouterProvider } from "@earendil-works/pi-ai/providers/openrouter";
import { xaiProvider } from "@earendil-works/pi-ai/providers/xai";
import { ModelRegistry, type InlineExtension } from "@earendil-works/pi-coding-agent";
import { applyLastUserTextAppend, SYNTHETIC_LAST_USER_APPEND, SYNTHETIC_LAST_USER_APPEND_B } from "./append-fixture.js";
import type { PayloadObservation } from "../../src/pi/payload.js";
import { responsesSSE, fixture } from "./fixtures.js";

const SYNTHETIC = SYNTHETIC_LAST_USER_APPEND;
const SYNTHETIC_B = SYNTHETIC_LAST_USER_APPEND_B;


function completionsSSE(modelId: string, text: string) {
  const frame = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
  const chunk = (delta: unknown, finish_reason: string | null = null) => frame({ id: "response-1", object: "chat.completion.chunk", created: 1, model: modelId, choices: [{ index: 0, delta, finish_reason }] });
  return new Response(
    chunk({ role: "assistant", content: "" }) + chunk({ content: text }) + chunk({}, "stop") +
    frame({ id: "response-1", object: "chat.completion.chunk", model: modelId, choices: [], usage: { prompt_tokens: 100, completion_tokens: 4, total_tokens: 104 } }) +
    "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
}

async function nativeAppend(t: { after: (fn: () => Promise<void> | void) => void }, args: {
  provider?: Provider; catalog?: Model<Api>; sse?: (id: string, text: string) => Response; prompt?: string;
  inject: (payload: unknown) => unknown; second?: (payload: unknown) => unknown; inputLimit?: number;
}) {
  const provider = args.provider ?? openaiProvider();
  const catalog = args.catalog ?? provider.getModels().find(m => m.id === "gpt-4.1");
  assert(catalog);
  let sends = 0;
  const bodies: Record<string, unknown>[] = [];
  const admissions: Array<{ outcome?: string; code?: string; payload?: PayloadObservation }> = [];
  const transport: typeof fetch = async (resource, init) => {
    sends++;
    bodies.push(await new Request(resource, init).json() as Record<string, unknown>);
    return (args.sse ?? responsesSSE)(catalog.id, "Controlled native response.");
  };
  const bound = { apiKey: "offline-fixture-key", fetch: transport, maxRetries: 0 as const };
  const wrapped: Provider = {
    ...provider,
    streamSimple: (m, context, options) => provider.streamSimple(m as never, context, { ...options, ...bound } as never),
    stream: (m, context, options) => provider.stream(m as never, context, { ...options, ...bound } as never),
  };
  const extras: InlineExtension[] = [
    { name: "watch-admission", factory(pi) { pi.events.on("nunc:admission", (value: unknown) => admissions.push(value as typeof admissions[number])); } },
    { name: "append", factory(pi) { pi.on("before_provider_request", event => args.inject(event.payload)); } },
  ];
  if (args.second) extras.push({ name: "append-b", factory(pi) { pi.on("before_provider_request", event => args.second!(event.payload)); } });
  const f = await fixture({ config: args.inputLimit === undefined ? {} : { budget: { inputLimit: args.inputLimit } }, extras });
  t.after(() => f.close());
  new ModelRegistry(f.modelRuntime).registerProvider(wrapped);
  await f.modelRuntime.setRuntimeApiKey(catalog.provider, "offline-fixture-key");
  await f.runtime.session.setModel(catalog);
  await f.runtime.session.prompt(args.prompt ?? "Native last-user append request");
  return { f, catalog, sends: () => sends, bodies, admissions };
}

test("stock loader last-user append reaches Responses HTTP; original text and tools stay", { timeout: 90000 }, async t => {
  const run = await nativeAppend(t, { inputLimit: 8000, inject: payload => {
    const result = applyLastUserTextAppend(payload, SYNTHETIC);
    return result.changed ? result.payload : undefined;
  } });
  assert.equal(run.sends(), 1);
  const input = run.bodies[0]?.input;
  assert(Array.isArray(input));
  const lastUser = [...input].reverse().find((item): item is { role: string; content: Array<{ type?: string; text?: string }> } =>
    !!item && typeof item === "object" && (item as { role?: unknown }).role === "user");
  assert(lastUser);
  assert.equal(lastUser.content.at(-1)?.type, "input_text");
  assert.equal(lastUser.content.at(-1)?.text, SYNTHETIC);
  assert(lastUser.content.some(part => part.type === "input_text" && part.text?.includes("Native last-user append request")));
  assert(run.admissions.some(a => a.outcome === "delegate" && a.payload?.mode === "replacement" && a.payload.categories.includes("input")));
  assert.doesNotMatch(JSON.stringify(run.admissions), new RegExp(SYNTHETIC));
});

test("two last-user append hooks reach Responses HTTP with both suffix parts", { timeout: 90000 }, async t => {
  const run = await nativeAppend(t, {
    inputLimit: 8000,
    inject: payload => { const result = applyLastUserTextAppend(payload, SYNTHETIC); return result.changed ? result.payload : undefined; },
    second: payload => { const result = applyLastUserTextAppend(payload, SYNTHETIC_B); return result.changed ? result.payload : undefined; },
  });
  assert.equal(run.sends(), 1);
  const input = run.bodies[0]?.input;
  assert(Array.isArray(input));
  const lastUser = [...input].reverse().find((item): item is { content: Array<{ text?: string }> } =>
    !!item && typeof item === "object" && (item as { role?: unknown }).role === "user");
  assert.equal(lastUser?.content.at(-2)?.text, SYNTHETIC);
  assert.equal(lastUser?.content.at(-1)?.text, SYNTHETIC_B);
  assert(run.admissions.some(a => a.outcome === "delegate" && a.payload?.mode === "replacement" && a.payload.categories.includes("input")));
});

test("xai grok-4.6 80k last-user append reaches Responses HTTP; overlarge append is zero-send", { timeout: 90000 }, async t => {
  const xai = xaiProvider();
  const catalog = xai.getModels().find(m => m.id === "grok-4.6");
  assert(catalog && catalog.contextWindow === 500000 && catalog.maxTokens === 500000 && catalog.api === "openai-responses");
  const prompt = `First task ${"a".repeat(80000)}`;
  const small = await nativeAppend(t, {
    provider: xai, catalog, sse: responsesSSE, prompt,
    inject: payload => { const result = applyLastUserTextAppend(payload, SYNTHETIC); return result.changed ? result.payload : undefined; },
  });
  assert.equal(small.sends(), 1);
  const cap = small.bodies[0]?.max_output_tokens;
  assert.equal(typeof cap, "number");
  assert(Number(cap) > 400000 && Number(cap) < catalog.maxTokens);
  const input = small.bodies[0]?.input;
  assert(Array.isArray(input));
  const lastUser = [...input].reverse().find((item): item is { content: Array<{ text?: string }> } =>
    !!item && typeof item === "object" && (item as { role?: unknown }).role === "user");
  assert.equal(lastUser?.content.at(-1)?.text, SYNTHETIC);
  assert(small.admissions.some(a => a.outcome === "delegate" && a.payload?.mode === "replacement" && a.payload.categories.includes("input")));

  const huge = await nativeAppend(t, {
    provider: xai, catalog, sse: responsesSSE, prompt,
    inject: payload => { const result = applyLastUserTextAppend(payload, "x".repeat(200000)); return result.changed ? result.payload : undefined; },
  });
  assert.equal(huge.sends(), 0);
  assert(huge.admissions.some(a => a.outcome === "reject" && a.code === "CAPACITY" && a.payload?.mode === "replacement" && a.payload.categories.includes("input")));
  const last = huge.f.runtime.session.messages.at(-1);
  assert.equal(last?.role, "assistant");
  assert.match(last.role === "assistant" ? last.errorMessage ?? "" : "", /context_length_exceeded: Nunc local CAPACITY/);
  assert.doesNotMatch(JSON.stringify(huge.admissions), /x{20}/);
});

test("openrouter grok-4.6 80k last-user append reaches Completions HTTP; overlarge append is zero-send", { timeout: 90000 }, async t => {
  const openrouter = openrouterProvider();
  const catalog = openrouter.getModels().find(m => m.id === "x-ai/grok-4.6");
  assert(catalog && catalog.contextWindow === 500000 && catalog.maxTokens === 450000 && catalog.api === "openai-completions");
  const prompt = `First task ${"a".repeat(80000)}`;
  const small = await nativeAppend(t, {
    provider: openrouter, catalog, sse: completionsSSE, prompt,
    inject: payload => { const result = applyLastUserTextAppend(payload, SYNTHETIC); return result.changed ? result.payload : undefined; },
  });
  assert.equal(small.sends(), 1);
  const cap = small.bodies[0]?.max_tokens ?? small.bodies[0]?.max_completion_tokens;
  assert.equal(typeof cap, "number");
  assert(Number(cap) > 400000);
  const messages = small.bodies[0]?.messages;
  assert(Array.isArray(messages));
  const lastUser = [...messages].reverse().find((item): item is { content: unknown } =>
    !!item && typeof item === "object" && (item as { role?: unknown }).role === "user");
  const content = lastUser?.content;
  assert(Array.isArray(content));
  assert.equal((content.at(-1) as { text?: string }).text, SYNTHETIC);

  const huge = await nativeAppend(t, {
    provider: openrouter, catalog, sse: completionsSSE, prompt,
    inject: payload => { const result = applyLastUserTextAppend(payload, "x".repeat(200000)); return result.changed ? result.payload : undefined; },
  });
  assert.equal(huge.sends(), 0);
  assert(huge.admissions.some(a => a.outcome === "reject" && a.code === "CAPACITY"));
});

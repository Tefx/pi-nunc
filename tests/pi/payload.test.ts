import { test } from "node:test";
import assert from "node:assert/strict";
import { zstdDecompressSync } from "node:zlib";
import { type Model, type Provider } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { createCodemodeExtension, ModelRegistry } from "@earendil-works/pi-coding-agent";
import type { AdmissionObservation } from "../../src/pi/admission.js";
import { fixture, responsesSSE } from "./fixtures.js";
import { oauthFixture } from "./oauth-fixture.js";
import { noChange } from "../engine/fixtures.js";
import { textTokens } from "../../src/engine/accounting.js";
import { PATCH_RESPONSE_JSON_SCHEMA } from "../../src/engine/memory.js";
import { EngineError } from "../../src/engine/validation.js";
import { authorizePayload, jsonView, outputCapPaths, outputCapState } from "../../src/pi/payload.js";

const catalog = openaiProvider().getModels().find(model => model.id === "gpt-4.1")!;
const base = { stream: true, model: catalog.id, max_output_tokens: 4096, input: [{ role: "user", content: "Original text" }] };
function authorize(before: unknown, after: unknown, overrides: Partial<Parameters<typeof authorizePayload>[0]> = {}) {
  return authorizePayload({ kind: "main", model: { ...catalog, input: ["text"] }, before: jsonView(before), after,
    replacement: { value: after, original: before }, inputTokens: 100, inputLimit: 8000, authorizedOutput: 8192, ...overrides });
}

const capacity = (error: unknown) => error instanceof EngineError && error.code === "CAPACITY";

test("cooperative main mutations charge exactly positive net serialized JSON growth", () => {
  const before = { ...base, metadata: { note: "old".repeat(100) } };
  const after = { ...base, input: [{ role: "user", content: '\\"\n'.repeat(200) }], extension_option: { enabled: true } };
  const growth = textTokens(JSON.stringify(after)) - textTokens(JSON.stringify(before));
  assert(growth > 0);
  const observed = authorize(before, after, { inputLimit: 100 + growth, inspect(inspection) {
    assert.equal(inspection.payloadBound, false);
    assert.deepEqual(inspection.observation, { mode: "replacement", categories: ["input"] });
  } });
  assert.equal(observed.chargedTokens, growth);
  assert.throws(() => authorize(before, after, { inputLimit: 99 + growth }), capacity);
  assert.equal(authorize(before, after, { inputLimit: 1, enforceInputLimit: false }).chargedTokens, growth);
  assert.equal(authorize(after, before, { inputLimit: 100 }).chargedTokens, 0);
});

test("main preserves baseline stream/model and validates the native output ceiling", () => {
  for (const candidate of [{ ...base, stream: false }, { ...base, stream: undefined }]) {
    assert.throws(() => authorize(base, candidate), /native stream field/);
  }
  for (const candidate of [{ ...base, model: "another-model" }, { ...base, model: undefined }]) {
    assert.throws(() => authorize(base, candidate), /native model field/);
  }
  const bedrock = { modelId: "original", inferenceConfig: { maxTokens: 4096 } };
  assert.throws(() => authorize(bedrock, { ...bedrock, modelId: "redirected" },
    { model: { ...catalog, api: "bedrock-converse-stream" } }), /native model field/);
  assert.throws(() => authorize(base, { ...base, max_output_tokens: 8193 }), /exceeds authorization/);
  assert.throws(() => authorize(base, { ...base, max_output_tokens: undefined }), /omitted its native output cap/);
  assert.throws(() => authorize(base, { ...base, max_output_tokens: "1024" }), /positive integer/);
  assert.throws(() => authorize(base, { ...base, max_tokens: 2048 }), /fields disagree/);
  authorize(base, { ...base, max_output_tokens: 8192 }, { inspect(inspection) {
    assert.equal(inspection.payloadBound, true);
    assert.deepEqual(inspection.observation.categories, ["output"]);
  } });
});

test("adding a foreign output cap path to Responses is not an output-only mutation", () => {
  assert.equal(catalog.api, "openai-responses");
  authorize(base, { ...base, max_tokens: base.max_output_tokens }, { inspect(inspection) {
    assert.equal(inspection.payloadBound, false);
    assert.deepEqual(inspection.observation.categories, ["output", "metadata"]);
  } });
});

test("output cap reduction respects native Anthropic and Google thinking budgets", () => {
  const anthropic = { max_tokens: 4096, thinking: { type: "enabled", budget_tokens: 2048 } };
  const google = { config: { maxOutputTokens: 4096, thinkingConfig: { thinkingBudget: 2048 } } };
  assert.throws(() => authorize(anthropic, { ...anthropic, max_tokens: 2048 }), /thinkingBudgetTokens/);
  assert.throws(() => authorize(google, { config: { ...google.config, maxOutputTokens: 2048 } }), /thinkingBudget/);
  authorize(anthropic, { ...anthropic, max_tokens: 2049 });
  authorize(google, { config: { ...google.config, maxOutputTokens: 2049 } });
});

test("text-only models reject image growth in wire content, not opaque metadata", () => {
  const images = [
    { input: [{ role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64,AAAA" }] }] },
    { input: [{ type: "function_call_output", call_id: "c", output: [{ type: "input_image", image_url: "data:image/png;base64,AAAA" }] }] },
    { contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data: "AAAA" } }] }] },
    { messages: [{ role: "user", content: [{ image: { format: "png", source: { bytes: "AAAA" } } }] }] },
  ];
  for (const image of images) {
    const after = { ...base, ...image };
    assert.throws(() => authorize(base, after), (error: unknown) => error instanceof EngineError && error.code === "UNSUPPORTED_INPUT");
    authorize(base, after, { model: { ...catalog, input: ["text", "image"] } });
    authorize(base, { ...base, metadata: image });
  }
  const withImage = (data: string) => ({ contents: [{ role: "user", parts: [{ inlineData: { mimeType: "image/png", data } }] }] });
  assert.throws(() => authorize(withImage("AAAA"), withImage("AAAAAAAA")), /does not support images/);
});

test("maintenance allows only native cap reductions and the exact Google patch schema", () => {
  const model = { ...catalog, api: "google-generative-ai" as const };
  const before = { config: { maxOutputTokens: 4096 }, contents: [{ role: "user", parts: [{ text: "Patch" }] }] };
  const after = { ...before, config: { maxOutputTokens: 2048, responseMimeType: "application/json", responseJsonSchema: PATCH_RESPONSE_JSON_SCHEMA } };
  assert.equal(authorize(before, after, { kind: "maintenance", model, inputLimit: 100 }).chargedTokens, 0);
  for (const candidate of [
    { ...after, extension_option: true },
    { ...after, config: { ...after.config, responseMimeType: "text/plain" } },
    { ...after, config: { ...after.config, responseJsonSchema: {} } },
    { ...after, config: { ...after.config, maxOutputTokens: 4097 } },
    { ...after, config: { ...after.config, maxOutputTokens: undefined }, max_tokens: 2048 },
  ]) assert.throws(() => authorize(before, candidate, { kind: "maintenance", model }), /maintenance payload|exceeds authorization/);
  assert.throws(() => authorize(after, before, { kind: "maintenance", model }), /maintenance payload/);
});

test("output cap reader distinguishes missing, invalid, conflicting and nested native caps", () => {
  assert.deepEqual(outputCapState(base), { kind: "value", value: 4096 });
  assert.deepEqual(outputCapState({}), { kind: "missing" });
  assert.deepEqual(outputCapState({ maxTokens: null }), { kind: "invalid" });
  assert.deepEqual(outputCapState({ max_tokens: 1024, inferenceConfig: { maxTokens: 2048 } }), { kind: "conflict" });
  const nested = { config: { generationConfig: { maxOutputTokens: 16 } }, max_completion_tokens: 16 };
  assert.deepEqual(outputCapPaths(nested), ["config.generationConfig.maxOutputTokens", "max_completion_tokens"]);
  assert.deepEqual(outputCapState(nested), { kind: "value", value: 16 });
});

for (const omit of [false, true]) test(`Codex maintenance validates usage against its ${omit ? "omitted" : "serialized"} wire cap`, async t => {
  const admissions: AdmissionObservation[] = [];
  const f = await fixture({ config: { extraction: { outputTokens: 8192 } }, extras: [{
    name: "watch-maintenance-admission",
    factory(pi) { pi.events.on("nunc:admission", value => admissions.push(value as AdmissionObservation)); },
  }] });
  t.after(() => f.close());
  const provider = openaiCodexProvider();
  const selected = provider.getModels().find(m => m.id === "gpt-6-astra");
  assert(selected);
  assert.notEqual(selected.compat?.supportsMaxOutputTokens, false);
  await f.credentials.modify(selected.provider, async () => oauthFixture());
  const sentCaps: unknown[] = [];
  const outputTokens = omit ? 12000 : 4097;
  const wrapped: Provider = { ...provider, stream: (m, context, options) => {
    const route = m as Model<"openai-codex-responses">;
    // Keep the planning model while exercising the serializer's cap opt-out.
    const serializerModel = omit ? { ...route, compat: { ...route.compat, supportsMaxOutputTokens: false } } : route;
    return provider.stream(serializerModel, context, {
      ...options, maxTokens: 4096,
      onPayload: body => options?.onPayload?.(body, route),
      fetch: async (resource, init) => {
        const request = new Request(resource, init);
        const bytes = Buffer.from(await request.arrayBuffer());
        const json = request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
        const body = JSON.parse(json.toString()) as Record<string, unknown>;
        sentCaps.push(body.max_output_tokens);
        return responsesSSE(selected.id, JSON.stringify(noChange), { inputTokens: 100, outputTokens });
      },
    } as Parameters<typeof provider.stream>[2]);
  } };
  new ModelRegistry(f.modelRuntime).registerProvider(wrapped);
  await f.runtime.session.setModel(selected);
  f.seed("Codex wire cap");
  if (omit) await f.runtime.session.compact();
  else await assert.rejects(f.runtime.session.compact(), /Compaction cancelled/);
  const result = f.events.at(-1)?.result;
  assert(result);
  assert.deepEqual(sentCaps, [omit ? undefined : 4096]);
  const admitted = admissions.find(o => o.kind === "maintenance");
  assert.equal(admitted?.outcome, "delegate");
  assert.equal(admitted?.outputCapTokens, omit ? null : 4096);
  assert.equal(result.ok, omit);
  if (!result.ok) assert.equal(result.code, "CAPACITY");
  assert.equal(result.observations.usage.output, outputTokens);
  assert.equal(result.observations.accounting?.outputReserveTokens, 8192);
  assert.equal(result.observations.accounting?.outputCapTokens, omit ? null : 4096);
});

test("stock Codemode grammar survives native serialization and cooperative replacement hooks", async t => {
  const bodies: Record<string, unknown>[] = [];
  const admissions: AdmissionObservation[] = [];
  const openai = openaiProvider();
  const model = { ...catalog, compat: { ...catalog.compat, supportsOpenAIGrammarTools: true } };
  const fetch: typeof globalThis.fetch = async (resource, init) => {
    bodies.push(await new Request(resource, init).json() as Record<string, unknown>);
    return responsesSSE(model.id, "Controlled HTTP response.");
  };
  const bound = { apiKey: "offline-fixture-key", fetch, maxRetries: 0 as const };
  const provider: Provider = {
    ...openai,
    getModels: () => openai.getModels().map(candidate => candidate.id === model.id ? model : candidate),
    streamSimple: (m, context, options) => openai.streamSimple(m as Model<"openai-responses">, context, { ...options, ...bound }),
  };
  let phase: "identity" | "in-place" | "replacement" = "identity";
  const f = await fixture({ extras: [
    { name: "stock-codemode", factory: createCodemodeExtension() },
    { name: "first-payload-hook", factory(pi) {
      pi.on("before_agent_start", () => { pi.setActiveTools(["codemode"]); });
      pi.events.on("nunc:admission", value => admissions.push(value as AdmissionObservation));
      pi.on("before_provider_request", event => {
        const body = event.payload as Record<string, unknown>;
        if (phase === "identity") return body;
        if (phase === "in-place") { body.temperature = 0; return; }
        return { ...body, temperature: 0 };
      });
    } },
    { name: "second-payload-hook", factory(pi) {
      pi.on("before_provider_request", event => {
        if (phase === "replacement") return { ...event.payload as Record<string, unknown>, temperature: 1 };
      });
    } },
  ] });
  t.after(() => f.close());
  new ModelRegistry(f.modelRuntime).registerProvider(provider);
  await f.modelRuntime.setRuntimeApiKey("openai", bound.apiKey);
  await f.runtime.session.setModel(model);
  for (const [index, mode] of (["identity", "in-place", "replacement"] as const).entries()) {
    phase = mode;
    await f.runtime.session.prompt(`Exercise native grammar: ${mode}`);
    assert.equal(bodies.length, index + 1);
    const body = bodies[index]!;
    const tool = (body.tools as Array<Record<string, unknown>>).find(candidate => candidate.name === "codemode");
    const format = tool?.format as { type?: string; syntax?: string; definition?: string } | undefined;
    assert.equal(tool?.type, "custom");
    assert.equal(tool?.parameters, undefined);
    assert.equal(format?.type, "grammar");
    assert.equal(format?.syntax, "lark");
    assert(format?.definition && format.definition.length > 100, "actual stock Codemode source grammar reaches wire");
    if (mode !== "identity") assert.equal(body.temperature, mode === "replacement" ? 1 : 0);
    const observed = admissions.at(-1);
    assert.equal(observed?.outcome, "delegate");
    // Pi returns its current payload object even when a handler returns undefined.
    assert.equal(observed?.payload?.mode, mode);
  }
});

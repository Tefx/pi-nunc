import { test } from "node:test";
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { runInNewContext } from "node:vm";
import { zstdDecompressSync } from "node:zlib";
import { fauxProvider, InMemoryCredentialStore, type Model, type Provider } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { createEventBus, ModelRegistry, ModelRuntime, type ExtensionAPI, type ExtensionContext, type InlineExtension, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { authorizePayload, classifyPayloadChange, jsonView, outputCapPaths, outputCapState, payloadMode, payloadOutputCeiling } from "../../src/pi/payload.js";
import { canonical, EngineError, engineErrorCode } from "../../src/engine/validation.js";
import { Admission, type AdmissionObservation } from "../../src/pi/admission.js";
import { model, noChange } from "../engine/fixtures.js";
import { responsesSSE, fixture } from "./fixtures.js";
import { oauthFixture } from "./oauth-fixture.js";
function authPayload(args: Omit<Parameters<typeof authorizePayload>[0], "context">) {
  authorizePayload({ ...args, context: { messages: [] } });
}

test("uncalibrated main input is diagnostic while explicit limits and native clamped output room bind", () => {
  const base = { model: model.id, stream: true, max_tokens: 16, messages: [{ role: "user", content: "a" }] };
  const after = { ...base, messages: [{ role: "user", content: [{ type: "text", text: "a" }, { type: "text", text: "tail".repeat(40) }] }] };
  const delta = classifyPayloadChange(base, after, "replacement");
  const args = { model, delta, before: base, after, inputTokens: 100000, inputLimit: 1000, authorizedOutput: 16,
    context: { messages: [{ role: "user" as const, content: "a", timestamp: 0 }] }, allowSystemInstructionRewrite: true };
  assert.doesNotThrow(() => authorizePayload({ ...args, enforceInputLimit: false }));
  assert.throws(() => authorizePayload({ ...args, enforceInputLimit: true }), /remaining safe input/);
  assert.throws(() => authorizePayload({ ...args, model: { ...model, contextWindow: 50 }, enforceInputLimit: false }), /native output clamp/);
  const metadata = { ...base, metadata: { note: "x".repeat(1000) } };
  assert.throws(() => authorizePayload({ ...args, model: { ...model, contextWindow: 100 }, after: metadata,
    delta: classifyPayloadChange(base, metadata, "replacement"), enforceInputLimit: false }), /native output clamp/);
});

test("metadata type labels and tool schemas never enter the content media census", () => {
  const before = { model: model.id, messages: [{ role: "user", content: "a" }] };
  for (const type of ["image", "document", "file"]) {
    const after = { ...before, metadata: { type } };
    const delta = classifyPayloadChange(before, after, "replacement");
    assert.deepEqual(delta.categories, ["metadata"]);
    assert.equal(delta.imagesAdded, 0);
    assert.deepEqual(delta.unsupportedAdded, []);
    authPayload({ model, before, after, delta, inputTokens: 100, inputLimit: 1000, authorizedOutput: model.maxTokens });
    const tools = { ...before, tools: [{ parameters: { type } }] };
    assert.deepEqual(classifyPayloadChange(before, tools, "replacement").categories, ["tools"]);
    const messageMetadata = { ...before, messages: [{ role: "user", content: "a", metadata: { type }, tool_calls: [{ function: { arguments: { type } } }] }] };
    assert.deepEqual(classifyPayloadChange(before, messageMetadata, "replacement").categories, ["input"]);
    const content = { ...before, messages: [{ role: "user", content: [{ type }] }] };
    assert(classifyPayloadChange(before, content, "replacement").categories.includes("media"));
  }
});

class SdkParams {
  model = "engine-test";
  stream = true;
  max_tokens = 16;
  prompt_cache_key: string | undefined = undefined;
}

test("JSON bytes ignore prototypes, undefined keys and identity copies that deep equality rejects", () => {
  const instance = new SdkParams();
  const clone = structuredClone(instance);
  assert.notEqual(Object.getPrototypeOf(instance), Object.prototype);
  assert.equal(Object.getPrototypeOf(clone), Object.prototype);
  assert.equal(isDeepStrictEqual(clone, instance), false);
  assert.equal(canonical(jsonView(instance)), canonical(jsonView({ model: "engine-test", stream: true, max_tokens: 16 })));
  const copy = JSON.parse(JSON.stringify(instance));
  assert.equal(canonical(jsonView(instance)), canonical(jsonView(copy)));
  assert.equal(payloadMode(jsonView(instance), jsonView(copy), copy, instance), "identity");
});

test("classify payload categories without reading bodies; metadata is not capacity", () => {
  const before = { model: "engine-test", stream: true, max_tokens: 16, messages: [{ role: "user", content: "a" }] };
  const meta = classifyPayloadChange(before, { ...before, temperature: 0 }, "replacement");
  assert.deepEqual(meta.categories, ["metadata"]);
  const output = classifyPayloadChange(before, { ...before, max_tokens: 32 }, "in-place");
  assert.deepEqual(output.categories, ["output"]);
  assert.equal(output.outputAfter, 32);
  const illegal = classifyPayloadChange(before, { ...before, model: "other", stream: false }, "replacement");
  assert(illegal.categories.includes("model") && illegal.categories.includes("stream"));
});

test("Bedrock, Mistral and Radius output caps, nested configs, null own-keys and per-field growth", () => {
  const bedrock = { modelId: "anthropic.claude", inferenceConfig: { maxTokens: 1024, temperature: 0.5 }, toolConfig: { tools: [{ toolSpec: { name: "read", inputSchema: { json: {} } } }] } };
  assert.deepEqual(outputCapPaths(bedrock), ["inferenceConfig.maxTokens"]);
  assert.equal(payloadOutputCeiling(bedrock), 1024);
  const bedrockMeta = classifyPayloadChange(bedrock, { ...bedrock, inferenceConfig: { maxTokens: 512, temperature: 0 } }, "replacement");
  assert.deepEqual(bedrockMeta.categories.sort(), ["metadata", "output"]);
  assert.equal(bedrockMeta.outputAfter, 512);
  authPayload({ model: { ...model, api: "bedrock-converse-stream" }, before: bedrock, after: { ...bedrock, inferenceConfig: { maxTokens: 512, temperature: 0 } }, delta: bedrockMeta, inputTokens: 100, inputLimit: 5000, authorizedOutput: 1024 });

  const mistral = { model: "mistral-large", stream: true, maxTokens: 2048, messages: [{ role: "user", content: "hi" }] };
  assert.deepEqual(outputCapPaths(mistral), ["maxTokens"]);
  assert.equal(payloadOutputCeiling(mistral), 2048);
  const mistralDelta = classifyPayloadChange(mistral, { ...mistral, maxTokens: 1024 }, "replacement");
  assert.deepEqual(mistralDelta.categories, ["output"]);
  authPayload({ model: { ...model, api: "mistral-conversations" }, before: mistral, after: { ...mistral, maxTokens: 1024 }, delta: mistralDelta, inputTokens: 100, inputLimit: 5000, authorizedOutput: 2048 });

  const radius = { model: { id: "balanced" }, context: { messages: [] }, options: { maxTokens: 4096, temperature: 0.2 } };
  assert.deepEqual(outputCapPaths(radius), ["options.maxTokens"]);
  assert.equal(payloadOutputCeiling(radius), 4096);
  const radiusDelta = classifyPayloadChange(radius, { ...radius, options: { maxTokens: 2048, temperature: 0 } }, "replacement");
  assert.deepEqual(radiusDelta.categories.sort(), ["metadata", "output"]);
  authPayload({ model: { ...model, api: "pi-messages" }, before: radius, after: { ...radius, options: { maxTokens: 2048, temperature: 0 } }, delta: radiusDelta, inputTokens: 100, inputLimit: 5000, authorizedOutput: 4096 });

  // Added/removed null-valued own keys must never be skipped.
  const base = { model: model.id, stream: true, max_tokens: 16, messages: [{ role: "user", content: "a" }] };
  const addedNull = { ...base, extra: null };
  const addedNullDelta = classifyPayloadChange(base, addedNull, "replacement");
  assert(addedNullDelta.categories.includes("unsupported"));
  assert.throws(() => authPayload({ model, before: base, after: addedNull, delta: addedNullDelta, inputTokens: 100, inputLimit: 5000, authorizedOutput: 16 }), /unrecognized payload field/);
  const removedNullDelta = classifyPayloadChange(addedNull, base, "replacement");
  assert(removedNullDelta.categories.includes("unsupported"));

  // Output cap reduction must not offset metadata growth.
  const largeCap = { ...base, max_tokens: 1000000 };
  const shrunkCapWithMeta = { ...base, max_tokens: 16, metadata: { note: "x".repeat(400) } };
  const perFieldDelta = classifyPayloadChange(largeCap, shrunkCapWithMeta, "replacement");
  assert(perFieldDelta.grewTokens >= 100);
  assert.throws(() => authPayload({ model, before: largeCap, after: shrunkCapWithMeta, delta: perFieldDelta, inputTokens: 950, inputLimit: 1000, authorizedOutput: 1000000 }), /input growth/);
});

test("authorizePayload validates coupled thinking budgets when output caps are reduced", () => {
  const anthropicModel = { ...model, api: "anthropic-messages" as const };
  const anthBefore = { model: model.id, stream: true, max_tokens: 4096, thinking: { type: "enabled", budget_tokens: 2048 }, messages: [{ role: "user", content: "a" }] };
  const anthBad = { ...anthBefore, max_tokens: 2048 };
  assert.throws(() => authPayload({ model: anthropicModel, before: anthBefore, after: anthBad, delta: classifyPayloadChange(anthBefore, anthBad, "replacement"), inputTokens: 100, inputLimit: 10000, authorizedOutput: 4096 }), /thinkingBudgetTokens/);
  const anthOk = { ...anthBefore, max_tokens: 2049 };
  authPayload({ model: anthropicModel, before: anthBefore, after: anthOk, delta: classifyPayloadChange(anthBefore, anthOk, "replacement"), inputTokens: 100, inputLimit: 10000, authorizedOutput: 4096 });

  const googleModel = { ...model, api: "google-generative-ai" as const };
  const gBefore = { model: model.id, contents: [{ role: "user", parts: [{ text: "a" }] }], config: { maxOutputTokens: 4096, thinkingConfig: { thinkingBudget: 1024 } } };
  const gBad = { ...gBefore, config: { ...gBefore.config, maxOutputTokens: 1024 } };
  assert.throws(() => authPayload({ model: googleModel, before: gBefore, after: gBad, delta: classifyPayloadChange(gBefore, gBad, "replacement"), inputTokens: 100, inputLimit: 10000, authorizedOutput: 4096 }), /thinkingBudget/);
});

test("main requests authorize monotone tool-declaration narrowing and reject additions, schema mutations, and maintenance narrowing", () => {
  const toolA = { type: "function", name: "read", description: "Read", parameters: { type: "object" } };
  const toolB = { type: "function", name: "write", description: "Write", parameters: { type: "object" } };
  const placeholder = { name: "__pi_deferred_placeholder__", description: "Reserved", input_schema: { type: "object" }, defer_loading: true };
  const base = { model: model.id, stream: true, max_tokens: 64, tools: [toolA, toolB], messages: [{ role: "user", content: "hi" }] };

  const narrow = { ...base, tools: [toolA] };
  const narrowDelta = classifyPayloadChange(base, narrow, "replacement");
  assert.deepEqual(narrowDelta.categories, ["tools"]);
  authorizePayload({ model, before: base, after: narrow, delta: narrowDelta, inputTokens: 100, inputLimit: 5000, authorizedOutput: 64, context: { messages: [] }, allowSystemInstructionRewrite: true });
  // Maintenance (allowSystemInstructionRewrite: false/omitted) must still reject tool narrowing.
  assert.throws(() => authPayload({ model, before: base, after: narrow, delta: narrowDelta, inputTokens: 100, inputLimit: 5000, authorizedOutput: 64 }), /unvalidated payload tools/);

  // Key removal when emptied or when only __pi_deferred_placeholder__ remains.
  const { tools: _removed, ...emptied } = base;
  authorizePayload({ model, before: base, after: emptied, delta: classifyPayloadChange(base, emptied, "replacement"), inputTokens: 100, inputLimit: 5000, authorizedOutput: 64, context: { messages: [] }, allowSystemInstructionRewrite: true });
  const anthBase = { ...base, tools: [toolA, placeholder] };
  const { tools: _removed2, ...anthEmptied } = anthBase;
  authorizePayload({ model, before: anthBase, after: anthEmptied, delta: classifyPayloadChange(anthBase, anthEmptied, "replacement"), inputTokens: 100, inputLimit: 5000, authorizedOutput: 64, context: { messages: [] }, allowSystemInstructionRewrite: true });

  // Adding a new tool or mutating surviving tool schema must fail closed with CONFIG.
  const added = { ...base, tools: [toolA, { ...toolB, name: "bash" }] };
  assert.throws(() => authorizePayload({ model, before: base, after: added, delta: classifyPayloadChange(base, added, "replacement"), inputTokens: 100, inputLimit: 5000, authorizedOutput: 64, context: { messages: [] }, allowSystemInstructionRewrite: true }), /unvalidated payload tools/);
  const mutated = { ...base, tools: [{ ...toolA, description: "Mutated" }] };
  assert.throws(() => authorizePayload({ model, before: base, after: mutated, delta: classifyPayloadChange(base, mutated, "replacement"), inputTokens: 100, inputLimit: 5000, authorizedOutput: 64, context: { messages: [] }, allowSystemInstructionRewrite: true }), /unvalidated payload tools/);

  // Google config.tools & Bedrock toolConfig narrowing.
  const gBefore = { model: model.id, contents: [], config: { maxOutputTokens: 64, tools: [{ functionDeclarations: [{ name: "a" }, { name: "b" }] }] } };
  const gAfter = { ...gBefore, config: { maxOutputTokens: 64, tools: [{ functionDeclarations: [{ name: "a" }] }] } };
  authorizePayload({ model: { ...model, api: "google-generative-ai" }, before: gBefore, after: gAfter, delta: classifyPayloadChange(gBefore, gAfter, "replacement"), inputTokens: 100, inputLimit: 5000, authorizedOutput: 64, context: { messages: [] }, allowSystemInstructionRewrite: true });
  const bBefore = { modelId: "m", inferenceConfig: { maxTokens: 64 }, toolConfig: { tools: [{ toolSpec: { name: "a" } }, { toolSpec: { name: "b" } }] }, messages: [] };
  const bAfter = { modelId: "m", inferenceConfig: { maxTokens: 64 }, toolConfig: { tools: [{ toolSpec: { name: "a" } }] }, messages: [] };
  authorizePayload({ model: { ...model, api: "bedrock-converse-stream" }, before: bBefore, after: bAfter, delta: classifyPayloadChange(bBefore, bAfter, "replacement"), inputTokens: 100, inputLimit: 5000, authorizedOutput: 64, context: { messages: [] }, allowSystemInstructionRewrite: true });

  // Transcript-embedded carriers: additional_tools, paired tool_search_call/output, messages[] system tool defs.
  const rBefore = {
    model: model.id, stream: true, max_output_tokens: 64,
    input: [
      { type: "additional_tools", role: "developer", tools: [toolA, toolB] },
      { type: "tool_search_call", call_id: "s1", execution: "client", status: "completed", arguments: { query: "read", limit: 1 } },
      { type: "tool_search_output", call_id: "s1", execution: "client", status: "completed", tools: [toolA] },
      { role: "user", content: [{ type: "input_text", text: "go" }] },
    ],
  };
  const rAfter = {
    ...rBefore,
    input: [
      { type: "additional_tools", role: "developer", tools: [toolA] },
      { role: "user", content: [{ type: "input_text", text: "go" }] },
    ],
  };
  authorizePayload({ model: { ...model, api: "openai-responses" }, before: rBefore, after: rAfter, delta: classifyPayloadChange(rBefore, rAfter, "replacement"), inputTokens: 100, inputLimit: 5000, authorizedOutput: 64, context: { messages: [] }, allowSystemInstructionRewrite: true });
  const rUnpaired = { ...rBefore, input: [rBefore.input[0], rBefore.input[2], rBefore.input[3]] };
  assert.throws(() => authorizePayload({ model: { ...model, api: "openai-responses" }, before: rBefore, after: rUnpaired, delta: classifyPayloadChange(rBefore, rUnpaired, "replacement"), inputTokens: 100, inputLimit: 5000, authorizedOutput: 64, context: { messages: [] }, allowSystemInstructionRewrite: true }), /unvalidated payload input/);

  const mBefore = {
    model: model.id, stream: true, max_tokens: 64,
    messages: [
      { role: "system", content: [{ type: "tool_addition", tool: { type: "tool_definition", definition: { name: "a" } } }, { type: "tool_addition", tool: { type: "tool_definition", definition: { name: "b" } } }] },
      { role: "user", content: "hi" },
    ],
  };
  const mAfter = {
    ...mBefore,
    messages: [
      { role: "system", content: [{ type: "tool_addition", tool: { type: "tool_definition", definition: { name: "a" } } }] },
      { role: "user", content: "hi" },
    ],
  };
  authorizePayload({ model: { ...model, api: "anthropic-messages" }, before: mBefore, after: mAfter, delta: classifyPayloadChange(mBefore, mAfter, "replacement"), inputTokens: 100, inputLimit: 5000, authorizedOutput: 64, context: { messages: [] }, allowSystemInstructionRewrite: true });
});

test("authorize allows metadata and identity; rejects overcap, non-stream, model change and input growth", () => {
  const base = { model: model.id, stream: true, max_tokens: 16, messages: [{ role: "user", content: "a" }] };
  const identity = classifyPayloadChange(base, jsonView(base), "identity");
  authPayload({ model, delta: identity, before: base, after: base, inputTokens: 100, inputLimit: 1000, authorizedOutput: model.maxTokens });
  const meta = classifyPayloadChange(base, { ...base, temperature: 0 }, "replacement");
  authPayload({ model, delta: meta, before: base, after: { ...base, temperature: 0 }, inputTokens: 100, inputLimit: 1000, authorizedOutput: model.maxTokens });
  const over = classifyPayloadChange(base, { ...base, max_tokens: model.maxTokens + 1 }, "replacement");
  assert.throws(() => authPayload({ model, delta: over, before: base, after: { ...base, max_tokens: model.maxTokens + 1 }, inputTokens: 100, inputLimit: 1000, authorizedOutput: model.maxTokens }), /native serialized ceiling|exceeds authorization/);
  const stream = classifyPayloadChange(base, { ...base, stream: false }, "replacement");
  assert.throws(() => authPayload({ model, delta: stream, before: base, after: { ...base, stream: false }, inputTokens: 100, inputLimit: 1000, authorizedOutput: model.maxTokens }), /stream field|non-streaming/);
  const renamed = classifyPayloadChange(base, { ...base, model: "outside-selection" }, "replacement");
  assert.throws(() => authPayload({ model, delta: renamed, before: base, after: { ...base, model: "outside-selection" }, inputTokens: 100, inputLimit: 1000, authorizedOutput: model.maxTokens }), /model field|payload model differs/);
  const extra = { ...base, extra: "n".repeat(2000) };
  assert.throws(() => authPayload({ model, delta: classifyPayloadChange(base, extra, "replacement"), before: base, after: extra, inputTokens: 100, inputLimit: 1000, authorizedOutput: model.maxTokens }), /unrecognized payload field/);
  const grown = { ...base, metadata: { note: "n".repeat(2000) } };
  const growth = classifyPayloadChange(base, grown, "replacement");
  assert.deepEqual(growth.categories, ["metadata"]);
  assert(growth.grewTokens > 0);
  assert.throws(() => authPayload({ model, delta: growth, before: base, after: grown, inputTokens: 900, inputLimit: 1000, authorizedOutput: model.maxTokens }), /input growth/);
});

test("serializer-mapped Azure deployment names cannot be replaced with the catalog model id", () => {
  const azure = { ...model, api: "azure-openai-responses" as const };
  const before = { model: "work-deployment", stream: true, max_output_tokens: 16, input: [] };
  const authorize = (after: unknown) => authPayload({ model: azure, before, after,
    delta: classifyPayloadChange(before, after, "replacement"), inputTokens: 100, inputLimit: 1000, authorizedOutput: 16 });
  assert.doesNotThrow(() => authorize({ ...before, temperature: 0 }));
  for (const renamed of [model.id, "other-deployment", "", null]) {
    assert.throws(() => authorize({ ...before, model: renamed }), /native model field/);
  }
  const { model: _model, ...missing } = before;
  assert.throws(() => authorize(missing), /native model field/);
});

test("payloadOutputCeiling reads Completions, Responses and Gemini generationConfig fields", () => {
  assert.equal(payloadOutputCeiling({ max_tokens: 8 }), 8);
  assert.equal(payloadOutputCeiling({ max_output_tokens: 9 }), 9);
  assert.equal(payloadOutputCeiling({ max_completion_tokens: 10 }), 10);
  assert.equal(payloadOutputCeiling({ generationConfig: { maxOutputTokens: 11 } }), 11);
  assert.equal(payloadOutputCeiling({ config: { maxOutputTokens: 12 } }), 12);
  assert.equal(payloadOutputCeiling({ stream: true }), undefined);
  assert.equal(outputCapState({ max_tokens: "16" }).kind, "invalid");
  assert.equal(outputCapState({ max_tokens: 16, max_output_tokens: 32 }).kind, "conflict");
});

test("Google nested config and Completions n are control, not metadata", () => {
  const google = { model: model.id, contents: [{ role: "user", parts: [{ text: "a" }] }], config: { maxOutputTokens: 128 } };
  const expanded = { ...google, config: { ...google.config, maxOutputTokens: 256 } };
  const output = classifyPayloadChange(google, expanded, "replacement");
  assert.deepEqual(output.categories, ["output"]);
  assert.equal(output.outputBefore, 128);
  assert.equal(output.outputAfter, 256);
  assert.throws(() => authPayload({ model, delta: output, before: google, after: expanded, inputTokens: 100, inputLimit: 1000, authorizedOutput: 128 }), /native serialized ceiling|exceeds authorization/);
  const system = { ...google, config: { ...google.config, systemInstruction: "rewrite" } };
  assert.throws(() => authPayload({ model, delta: classifyPayloadChange(google, system, "replacement"), before: google, after: system, inputTokens: 100, inputLimit: 1000, authorizedOutput: 128 }), /unvalidated payload input/);
  const tools = { ...google, config: { ...google.config, tools: [{ functionDeclarations: [{ name: "x" }] }] } };
  assert.throws(() => authPayload({ model, delta: classifyPayloadChange(google, tools, "replacement"), before: google, after: tools, inputTokens: 100, inputLimit: 1000, authorizedOutput: 128 }), /unvalidated payload tools/);
  const thinking = { ...google, config: { ...google.config, thinkingConfig: { thinkingBudget: 8 } } };
  assert.throws(() => authPayload({ model, delta: classifyPayloadChange(google, thinking, "replacement"), before: google, after: thinking, inputTokens: 100, inputLimit: 1000, authorizedOutput: 128 }), /unvalidated payload thinking/);
  const completions = { model: model.id, stream: true, max_tokens: 16, messages: [{ role: "user", content: "a" }] };
  const multi = { ...completions, n: 2 };
  const nDelta = classifyPayloadChange(completions, multi, "replacement");
  assert.deepEqual(nDelta.categories, ["control"]);
  assert.throws(() => authPayload({ model, delta: nDelta, before: completions, after: multi, inputTokens: 100, inputLimit: 1000, authorizedOutput: model.maxTokens }), /unvalidated payload control/);
  const unknown = { prompt: "a" };
  authPayload({ model, delta: classifyPayloadChange(unknown, unknown, "identity"), before: unknown, after: unknown, inputTokens: 100, inputLimit: 1000, authorizedOutput: model.maxTokens });
  const candidate = { ...google, config: { ...google.config, candidateCount: 2 } };
  assert.throws(() => authPayload({ model, delta: classifyPayloadChange(google, candidate, "replacement"), before: google, after: candidate, inputTokens: 100, inputLimit: 1000, authorizedOutput: 128 }), /unrecognized payload field/);
  const cached = { ...google, config: { ...google.config, cachedContent: "cachedContents/synthetic" } };
  assert.throws(() => authPayload({ model, delta: classifyPayloadChange(google, cached, "replacement"), before: google, after: cached, inputTokens: 100, inputLimit: 1000, authorizedOutput: 128 }), /unrecognized payload field/);
  const audioOut = { ...google, config: { ...google.config, responseModalities: ["AUDIO"] } };
  assert.throws(() => authPayload({ model, delta: classifyPayloadChange(google, audioOut, "replacement"), before: google, after: audioOut, inputTokens: 100, inputLimit: 1000, authorizedOutput: 128 }), /unrecognized payload field/);
  const responsesHidden = { model: model.id, stream: true, max_output_tokens: 16, input: [{ role: "user", content: "a" }] };
  for (const patch of [{ previous_response_id: "resp_synthetic" }, { conversation: "conv_synthetic" }, { truncation: "auto" }]) {
    const after = { ...responsesHidden, ...patch };
    assert.throws(() => authPayload({ model, delta: classifyPayloadChange(responsesHidden, after, "replacement"), before: responsesHidden, after, inputTokens: 100, inputLimit: 1000, authorizedOutput: model.maxTokens }), /unrecognized payload field/);
  }
});

for (const container of ["config", "generationConfig", "nested"] as const) test(`Google ${container} validates every changed field before transport authorization`, () => {
  const wrap = (value: Record<string, unknown>) => container === "nested" ? { config: { generationConfig: value } } : { [container]: value };
  const before = { model: model.id, ...wrap({ maxOutputTokens: 128 }) };
  const authorize = (value: Record<string, unknown>) => {
    const after = { model: model.id, ...wrap(value) };
    return authPayload({ model, before, after, delta: classifyPayloadChange(before, after, "replacement"), inputTokens: 100, inputLimit: 10000, authorizedOutput: 128 });
  };
  assert.doesNotThrow(() => authorize({ maxOutputTokens: 64 }));
  for (const [key, value] of Object.entries({ thinking: { budget: 10 }, thinkingConfig: { thinkingBudget: 10 }, modality: "AUDIO", responseModalities: ["AUDIO"], candidateCount: 2, systemInstruction: "changed", tools: [{ name: "read" }], unknown: true })) {
    assert.throws(() => authorize({ maxOutputTokens: 64, [key]: value }), /unvalidated payload|unrecognized payload field/, key);
  }
});

test("same-length input mutation, netted growth, extra image, audio, cap expansion and omitted cap fail", () => {
  const base = { model: model.id, stream: true, max_tokens: 16, metadata: { note: "n".repeat(4000) }, messages: [{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }] }, { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "ok" }] }] };
  const orphan = { ...base, messages: [{ role: "toolResult", toolCallId: "missing", toolName: "read", content: [{ type: "text", text: "ok" }] }] };
  const orphanDelta = classifyPayloadChange(base, orphan, "replacement");
  assert(orphanDelta.categories.includes("input"));
  assert.throws(() => authPayload({ model, delta: orphanDelta, before: base, after: orphan, inputTokens: 100, inputLimit: 100000, authorizedOutput: model.maxTokens }), /unvalidated payload input/);
  const netted = { ...base, metadata: { note: "x" }, messages: [{ role: "user", content: "a".repeat(4000) }] };
  const netDelta = classifyPayloadChange(base, netted, "replacement");
  assert(netDelta.inputGrewTokens > 0);
  assert(netDelta.grewTokens >= netDelta.inputGrewTokens);
  assert.throws(() => authPayload({ model, delta: netDelta, before: base, after: netted, inputTokens: 100, inputLimit: 100000, authorizedOutput: model.maxTokens }), /unvalidated payload input/);
  const imaged = { model: model.id, stream: true, max_tokens: 16, messages: [{ role: "user", content: [{ type: "image", data: "aa", mimeType: "image/png" }, { type: "image", data: "bb", mimeType: "image/png" }] }] };
  const oneImage = { ...imaged, messages: [{ role: "user", content: [{ type: "image", data: "aa", mimeType: "image/png" }] }] };
  const extraImage = classifyPayloadChange(oneImage, imaged, "replacement");
  assert.equal(extraImage.imagesAdded, 1);
  assert(extraImage.categories.includes("media"));
  assert.throws(() => authPayload({ model, delta: extraImage, before: oneImage, after: imaged, inputTokens: 100, inputLimit: 100000, authorizedOutput: model.maxTokens }), /unvalidated payload/);
  const audio = { ...base, messages: [{ role: "user", content: [{ type: "audio", data: "zz" }] }] };
  const audioDelta = classifyPayloadChange(base, audio, "replacement");
  assert.throws(() => authPayload({ model, delta: audioDelta, before: base, after: audio, inputTokens: 100, inputLimit: 100000, authorizedOutput: model.maxTokens }), /unsupported media/);
  const from = { model: model.id, stream: true, max_tokens: 16, messages: [{ role: "user", content: "a" }] };
  const raised = { ...from, max_tokens: 32 };
  const expand = classifyPayloadChange(from, raised, "in-place");
  assert.throws(() => authPayload({ model, delta: expand, before: from, after: raised, inputTokens: 100, inputLimit: 1000, authorizedOutput: model.maxTokens }), /native serialized ceiling/);
  const omitted = { model: model.id, stream: true, messages: [{ role: "user", content: "a" }] };
  assert.throws(() => authPayload({ model, delta: classifyPayloadChange(from, omitted, "replacement"), before: from, after: omitted, inputTokens: 100, inputLimit: 1000, authorizedOutput: model.maxTokens }), /omitted its output cap|cap field was replaced/);
  assert.throws(() => authPayload({ model, delta: classifyPayloadChange(from, { ...from, max_tokens: "16" }, "replacement"), before: from, after: { ...from, max_tokens: "16" }, inputTokens: 100, inputLimit: 1000, authorizedOutput: model.maxTokens }), /not a positive integer/);
  assert.throws(() => authPayload({ model, delta: classifyPayloadChange(from, { ...from, max_output_tokens: 99 }, "replacement"), before: from, after: { ...from, max_output_tokens: 99 }, inputTokens: 100, inputLimit: 1000, authorizedOutput: model.maxTokens }), /disagree|cap field was replaced|native serialized ceiling/);
  const responses = { model: model.id, stream: true, max_output_tokens: 16, input: [] };
  const aliased = { model: model.id, stream: true, max_tokens: 16, input: [] };
  assert.throws(() => authPayload({ model, delta: classifyPayloadChange(responses, aliased, "replacement"), before: responses, after: aliased, inputTokens: 100, inputLimit: 1000, authorizedOutput: model.maxTokens }), /cap field was replaced/);
  const { stream: _s, ...noStream } = responses;
  assert.throws(() => authPayload({ model, delta: classifyPayloadChange(responses, noStream, "replacement"), before: responses, after: noStream, inputTokens: 100, inputLimit: 1000, authorizedOutput: model.maxTokens }), /stream field/);
  const { model: _m, ...noModel } = responses;
  assert.throws(() => authPayload({ model, delta: classifyPayloadChange(responses, noModel, "replacement"), before: responses, after: noModel, inputTokens: 100, inputLimit: 1000, authorizedOutput: model.maxTokens }), /model field/);
  const unstreamed = { model: model.id, max_tokens: 16, messages: [{ role: "user", content: "a" }] };
  authPayload({ model, delta: classifyPayloadChange(unstreamed, { ...unstreamed, temperature: 0 }, "replacement"), before: unstreamed, after: { ...unstreamed, temperature: 0 }, inputTokens: 100, inputLimit: 1000, authorizedOutput: model.maxTokens });
});


function payloadExtra(mode: () => string, second?: (payload: Record<string, unknown>) => unknown): InlineExtension[] {
  const extras: InlineExtension[] = [{ name: "payload-one", factory(pi) {
    pi.on("before_provider_request", event => {
      const payload = event.payload;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
      const rec = payload as Record<string, unknown>;
      switch (mode()) {
        case "identity": return payload;
        case "inplace-meta": rec.temperature = 0; return;
        case "replace-meta": return { ...rec, temperature: 0 };
        case "overcap": return { ...rec, max_output_tokens: 99_999_999 };
        case "expand-cap": {
          const current = rec.max_output_tokens ?? rec.max_tokens ?? rec.max_completion_tokens;
          return { ...rec, max_output_tokens: typeof current === "number" ? current + 1 : 32 };
        }
        case "nostream": return { ...rec, stream: false };
        case "grow": return { ...rec, metadata: { note: "n".repeat(50000) } };
        case "orphan-input": return { ...rec, ...(Array.isArray(rec.input) ? { input: [...rec.input, { role: "tool", call_id: "missing", type: "function_call_output", output: "x" }] } : { messages: [...(Array.isArray(rec.messages) ? rec.messages : []), { role: "tool", tool_call_id: "missing", content: "x" }] }) };
        case "illegal-model": return { ...rec, model: "outside-selection" };
        case "multi-choice": return { ...rec, n: 2 };
        case "alias-cap": {
          const cap = rec.max_output_tokens;
          if (typeof cap !== "number") return rec;
          const { max_output_tokens: _dropped, ...rest } = rec;
          return { ...rest, max_tokens: cap };
        }
        case "drop-stream": {
          const { stream: _stream, ...rest } = rec;
          return rest;
        }
        case "drop-model": {
          const { model: _model, ...rest } = rec;
          return rest;
        }
        default: return;
      }
    });
  } }];
  if (second) extras.push({ name: "payload-two", factory(pi) {
    pi.on("before_provider_request", event => {
      const payload = event.payload;
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) return;
      return second(payload as Record<string, unknown>);
    });
  } });
  return extras;
}

async function nativeMain(t: { after: (fn: () => Promise<void> | void) => void }, mode: () => string, second?: (payload: Record<string, unknown>) => unknown, tools?: ToolDefinition[], extras: InlineExtension[] = []) {
  let sends = 0;
  const bodies: Record<string, unknown>[] = [];
  const admissions: Array<{ outcome?: string; code?: string; payload?: { mode?: string; categories?: string[] } }> = [];
  const openai = openaiProvider();
  const catalog = openai.getModels().find(m => m.id === "gpt-4.1");
  assert(catalog);
  const selected = tools || extras.length ? { ...catalog, compat: { ...catalog.compat, supportsOpenAIGrammarTools: true } } : catalog;
  const transport: typeof fetch = async (resource, init) => {
    sends++;
    bodies.push(await new Request(resource, init).json() as Record<string, unknown>);
    return responsesSSE(catalog.id, "Controlled native response.");
  };
  const bound = { apiKey: "sk-offline-fixture-key", fetch: transport, maxRetries: 0 as const };
  const wrapped: Provider = {
    ...openai,
    getModels: () => openai.getModels().map(m => m.id === catalog.id ? selected : m),
    streamSimple: (m, context, options) => openai.streamSimple(m as Model<"openai-responses">, context, { ...options, ...bound }),
    stream: (m, context, options) => openai.stream(m as Model<"openai-responses">, context, { ...options, ...bound } as Parameters<typeof openai.stream>[2]),
  };
  const f = await fixture({
    config: { budget: { inputLimit: 8000 } },
    ...(tools ? { tools } : {}),
    extras: [
      { name: "watch-admission", factory(pi) { pi.events.on("nunc:admission", (value: unknown) => admissions.push(value as typeof admissions[number])); } },
      ...payloadExtra(mode, second),
      ...extras,
    ],
  });
  t.after(() => f.close());
  new ModelRegistry(f.modelRuntime).registerProvider(wrapped);
  await f.modelRuntime.setRuntimeApiKey("openai", "offline-fixture-key");
  await f.runtime.session.setModel(selected);
  await f.runtime.session.prompt("Native main request through the stock serializer");
  return { f, catalog, sends: () => sends, bodies, admissions };
}

for (const legacy of [true, false]) test(`Codex maintenance validates the ${legacy ? "missing legacy" : "numeric native"} wire cap`, async t => {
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
  const output = legacy ? 12000 : 4097;
  const wrapped: Provider = { ...provider, stream: (m, context, options) => {
    assert(m.api === "openai-codex-responses");
    const route = m as Model<"openai-codex-responses">;
    // Emulate only Pi 1.4's serializer omission; admission still sees the
    // unchanged catalog model without the explicit opt-out flag.
    const serializerModel = legacy ? { ...route, compat: { ...route.compat, supportsMaxOutputTokens: false } } : route;
    return provider.stream(serializerModel, context, {
      ...options, maxTokens: 4096,
      onPayload: body => options?.onPayload?.(body, route),
      fetch: async (resource, init) => {
        const request = new Request(resource, init);
        const bytes = Buffer.from(await request.arrayBuffer());
        const json = request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
        const body = JSON.parse(json.toString()) as Record<string, unknown>;
        sentCaps.push(body.max_output_tokens);
        return responsesSSE(selected.id, JSON.stringify(noChange), { inputTokens: 100, outputTokens: output });
      },
    } as Parameters<typeof provider.stream>[2]);
  } };
  new ModelRegistry(f.modelRuntime).registerProvider(wrapped);
  await f.runtime.session.setModel(selected);
  f.seed("Codex wire cap");
  if (legacy) await f.runtime.session.compact().catch(error => {
    const result = f.events.at(-1)?.result;
    assert.fail(result && !result.ok ? result.message : String(error));
  });
  else await assert.rejects(f.runtime.session.compact(), /Compaction cancelled/);
  const result = f.events.at(-1)?.result;
  assert(result);
  assert.deepEqual(sentCaps, [legacy ? undefined : 4096], result.ok ? "Expected one submitted payload" : result.message);
  const admitted = admissions.find(o => o.kind === "maintenance");
  assert.equal(admitted?.outcome, "delegate");
  assert.equal(admitted?.outputCapTokens, legacy ? null : 4096);
  assert.equal(result.ok, legacy);
  if (!result.ok) assert.equal(result.code, "CAPACITY");
  assert.equal(result.observations.usage.output, output);
  assert.equal(result.observations.accounting?.outputReserveTokens, 8192);
  assert.equal(result.observations.accounting?.outputCapTokens, legacy ? null : 4096);
});

test("foreign EngineError codes survive admission failure formatting", async t => {
  const foreign: unknown = runInNewContext('Object.assign(new Error("Settings are invalid"), { name: "EngineError", code: "CONFIG" })');
  assert(!(foreign instanceof Error));
  assert.equal(engineErrorCode(new EngineError("CAPACITY", "Local limit")), "CAPACITY");
  assert.equal(engineErrorCode(foreign), "CONFIG");
  assert.equal(engineErrorCode({ name: "EngineError", code: "CONFIG" }), undefined);
  assert.equal(engineErrorCode(Object.assign(new Error(), { name: "EngineError", code: "OTHER" })), undefined);

  const faux = fauxProvider({ api: "openai-completions", provider: "offline-settings", models: [{ id: "offline" }] });
  const registry = new ModelRegistry(await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false, allowModelNetwork: false }));
  registry.registerProvider(faux.provider);
  const model = faux.getModel();
  const signal = new AbortController().signal;
  const sessionId = "settings-session";
  const ctx = { model, signal, sessionManager: { getSessionId: () => sessionId }, modelRegistry: registry } as unknown as ExtensionContext;
  const events = createEventBus();
  const codes: unknown[] = [];
  events.on("nunc:admission", value => codes.push((value as AdmissionObservation).code));
  const admission = new Admission({ events } as unknown as ExtensionAPI, () => { throw foreign; });
  admission.ensure(ctx);
  t.after(() => admission.close(ctx));
  const response = await registry.streamSimple(model, { messages: [{ role: "user", content: "Offline probe", timestamp: 0 }] }, { signal, sessionId }).result();
  assert.equal(response.stopReason, "error");
  assert.match(response.errorMessage ?? "", /Nunc local CONFIG;.*Settings are invalid/);
  assert.deepEqual(codes, ["CONFIG"]);
});

test("native grammar declaration is sent as grammar, without replacing it with JSON-schema parameters", async t => {
  const tool: ToolDefinition = {
    name: "constrained", label: "Constrained", description: "Native regex input",
    parameters: Type.Object({ value: Type.String() }),
    constrainedSampling: { type: "grammar", variants: { openai_regex: "[a-z]+" } },
    execute: async () => ({ content: [{ type: "text", text: "unused" }], details: {} }),
  };
  const run = await nativeMain(t, () => "observe", undefined, [tool]);
  assert.equal(run.sends(), 1);
  const wireTool = (run.bodies[0]?.tools as Array<Record<string, unknown>>).find(t => t.name === "constrained");
  assert.deepEqual(wireTool?.format, { type: "grammar", syntax: "regex", definition: "[a-z]+" }, JSON.stringify(wireTool));
  assert.equal(wireTool?.type, "custom");
  assert.equal(wireTool?.parameters, undefined);
  assert.equal(run.f.runtime.session.messages.at(-1)?.role, "assistant");
});

test("Pi 0.99 codemode sends its native Lark grammar through Nunc's actual request", async t => {
  const { createCodemodeExtension } = await import("@earendil-works/pi-coding-agent");
  const run = await nativeMain(t, () => "observe", undefined, undefined, [
    { name: "stock-codemode", factory: createCodemodeExtension() },
    { name: "activate-codemode", factory(pi) { pi.on("before_agent_start", () => { pi.setActiveTools(["codemode"]); }); } },
  ]);
  assert.equal(run.sends(), 1);
  const tool = (run.bodies[0]?.tools as Array<Record<string, unknown>>).find(t => t.name === "codemode");
  const format = tool?.format as { type?: string; syntax?: string; definition?: string } | undefined;
  assert.equal(tool?.type, "custom", JSON.stringify(tool));
  assert.equal(format?.type, "grammar");
  assert.equal(format?.syntax, "lark");
  assert(format?.definition && format.definition.length > 100, "actual stock codemode source grammar reaches wire");
  assert.equal(tool?.parameters, undefined);
});

test("stock loader noop, identity, in-place and replacement metadata reach controlled HTTP", { timeout: 90000 }, async t => {
  for (const mode of ["observe", "identity", "inplace-meta", "replace-meta"] as const) {
    const run = await nativeMain(t, () => mode);
    assert.equal(run.sends(), 1, mode);
    const last = run.f.runtime.session.messages.at(-1);
    assert.equal(last?.role, "assistant");
    if (mode === "inplace-meta" || mode === "replace-meta") {
      assert.equal(run.bodies[0]?.temperature, 0);
      assert(run.admissions.some(a => a.payload?.categories?.includes("metadata")));
    }
  }
});

test("later before_provider_request replacement wins; overcap, non-stream, growth and model change send zero HTTP", { timeout: 90000 }, async t => {
  const order = await nativeMain(t, () => "replace-meta", payload => ({ ...payload, temperature: 1 }));
  assert.equal(order.sends(), 1);
  assert.equal(order.bodies[0]?.temperature, 1);
  for (const mode of ["overcap", "expand-cap", "alias-cap", "nostream", "drop-stream", "drop-model", "grow", "orphan-input", "illegal-model", "multi-choice"] as const) {
    const run = await nativeMain(t, () => mode);
    assert.equal(run.sends(), 0, mode);
    const last = run.f.runtime.session.messages.at(-1);
    assert.equal(last?.role, "assistant");
    assert.equal(last.stopReason, "error");
    if (mode === "grow") assert.match(last.errorMessage ?? "", /context_length_exceeded: Nunc local CAPACITY/);
    else assert.match(last.errorMessage ?? "", /Nunc local CONFIG|unvalidated payload|non-streaming|stream field|model field|cap field|output cap|model differs|native serialized/);
    assert.equal(run.admissions.some(a => a.outcome === "reject" && a.payload), true, mode);
    assert.doesNotMatch(JSON.stringify(run.admissions), /outside-selection|n{20}/);
  }
});

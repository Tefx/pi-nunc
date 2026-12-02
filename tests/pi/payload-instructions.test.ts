import { test } from "node:test";
import assert from "node:assert/strict";
import { zstdDecompressSync } from "node:zlib";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { record } from "../../src/engine/validation.js";
import { authorizePayload, classifyPayloadChange } from "../../src/pi/payload.js";
import { applyLastUserTextAppend } from "./append-fixture.js";
import type { AdmissionObservation } from "../../src/pi/admission.js";
import { responsesSSE, fixture, surfacePort } from "./fixtures.js";
import { oauthFixture } from "./oauth-fixture.js";

const provider = openaiCodexProvider();
const model = provider.getModels().find(m => m.id === "gpt-6-astra")!;
assert(model);
const original = () => ({
  model: model.id, stream: true, instructions: "Base rules. Borrowed role.",
  input: [
    { role: "user", content: [{ type: "input_text", text: "Keep original task." }] },
    { type: "function_call", name: "probe", call_id: "c1", arguments: "{}" },
    { type: "function_call_output", call_id: "c1", output: "Keep tool result." },
    { role: "user", content: [{ type: "input_text", text: "Callback." }] },
  ],
});
function authorize(before: unknown, after: unknown, extra: Partial<Parameters<typeof authorizePayload>[0]> = {}) {
  return authorizePayload({ model, before, after, delta: classifyPayloadChange(before, after, "replacement"),
    inputTokens: 100, inputLimit: 8000, authorizedOutput: model.maxTokens, context: { messages: [] }, allowSystemInstructionRewrite: true, ...extra });
}

test("Codex main instructions can restore identity without rewriting history, including a composed last-user append", () => {
  const before = original(), after = { ...before, instructions: "Base rules. Restored role." };
  authorize(before, after);
  const result = applyLastUserTextAppend(after, "Additional callback context.");
  assert(result.changed);
  authorize(before, result.payload, { inspect: ({ observation, append }) => {
    assert.equal(observation.transform, "codex-system-instructions");
    assert.equal(append.ok, true);
  } });
  assert.deepEqual(before.input, original().input);
  assert.throws(() => authorize(before, after, { allowSystemInstructionRewrite: false }), /unvalidated payload input/);
  assert.throws(() => authorize(before, after, { model: { ...model, api: "openai-responses" } }), /unvalidated payload input/);
});

test("instructions mapper rejects malformed instructions, hidden inputs, message/tool/media rewrites and cap changes", () => {
  const before = original();
  const after = { ...before, instructions: "Restored role." };
  for (const instructions of [undefined, null, 7, [], "", " \n"]) {
    assert.throws(() => authorize(before, { ...after, instructions }), /unvalidated payload input/);
  }
  const mutations = [
    { ...after, input: after.input.slice(1) },
    { ...after, input: after.input.toReversed() },
    { ...after, input: [...after.input, { role: "user", content: "new message" }] },
    { ...after, input: after.input.map((m, i) => i === 0 ? { role: "user", content: "replaced task" } : m) },
    { ...after, input: after.input.map((m, i) => i === 2 ? { ...m, output: "replaced tool result" } : m) },
    { ...after, input: after.input.map((m, i) => i === 3 ? { ...m, content: [{ type: "input_image", image_url: "https://invalid.example/added.png" }] } : m) },
    { ...after, tools: [{ type: "function", name: "unexpected" }] },
    { ...after, previous_response_id: "hidden-input" },
    { ...after, conversation: "hidden-history" },
    { ...after, model: "different-model" },
    { ...after, stream: false },
    { ...after, max_output_tokens: 8192 },
  ];
  for (const mutation of mutations) assert.throws(() => authorize(before, mutation));
});

test("instruction shrinkage never pays for appended text or metadata growth; admission boundary includes JSON framing", () => {
  const before = { ...original(), instructions: "x".repeat(16000) };
  const append = applyLastUserTextAppend({ ...before, instructions: "Short restored identity." }, "\\".repeat(800));
  assert(append.changed);
  for (const after of [append.payload, { ...before, instructions: "Short identity.", metadata: { note: "m".repeat(3200) } }]) {
    let charge = 0;
    authorize(before, after, { inspect: ({ chargedTokens }) => { charge = chargedTokens; } });
    assert(charge >= 400);
    // Entire payload shrinks, while per-field positive growth in another field still consumes headroom.
    assert(classifyPayloadChange(before, after, "replacement").grewTokens >= 400);
    assert.throws(() => authorize(before, after, { inputLimit: 101 }), /Payload input growth/);
    authorize(before, after, { inputLimit: 100 + charge });
    assert.throws(() => authorize(before, after, { inputLimit: 99 + charge }), /Payload input growth/);
  }
  const tiny = original();
  assert.throws(() => authorize(tiny, { ...tiny, instructions: "i".repeat(32000) }), /Payload input growth/);
});

test("serializer-consistent leading instruction slot rewrites cover Responses, Anthropic, Bedrock and Google", () => {
  const responsesModel = { ...model, api: "openai-responses" as const };
  const rBefore = {
    model: responsesModel.id, stream: true, max_output_tokens: 64,
    input: [
      { type: "additional_tools", role: "developer", tools: [{ type: "function", name: "read" }] },
      { role: "developer", content: "Old rules." },
      { role: "user", content: [{ type: "input_text", text: "ask" }] },
    ],
  };
  const rAfter = {
    ...rBefore,
    input: [
      { type: "additional_tools", role: "developer", tools: [{ type: "function", name: "read" }] },
      { role: "developer", content: "New rules." },
      { role: "user", content: [{ type: "input_text", text: "ask" }, { type: "input_text", text: "tail" }] },
    ],
  };
  const rDelta = classifyPayloadChange(rBefore, rAfter, "replacement");
  assert.deepEqual(rDelta.categories, ["input"]);
  authorize(rBefore, rAfter, { model: responsesModel });
  assert.throws(() => authorize(rBefore, { ...rBefore, input: [rBefore.input[0], { role: "developer", content: "  " }, rBefore.input[2]] }, { model: responsesModel }), /unvalidated payload input/);

  const anthModel = { ...model, api: "anthropic-messages" as const };
  const aBefore = { model: anthModel.id, stream: true, max_tokens: 64, system: [{ type: "text", text: "Old sys" }], messages: [{ role: "user", content: "hi" }] };
  const aAfter = { ...aBefore, system: [{ type: "text", text: "New sys" }] };
  assert.deepEqual(classifyPayloadChange(aBefore, aAfter, "replacement").categories, ["input"]);
  authorize(aBefore, aAfter, { model: anthModel });
  const bedrockModel = { ...model, api: "bedrock-converse-stream" as const };
  const bBefore = { inferenceConfig: { maxTokens: 64 }, system: [{ text: "Old Bedrock system" }], messages: [{ role: "user", content: [{ text: "keep" }] }] };
  authorize(bBefore, { ...bBefore, system: [{ text: "New Bedrock system" }] }, { model: bedrockModel });
  assert.throws(() => authorize(bBefore, { ...bBefore, system: [{ text: " " }] }, { model: bedrockModel }), /unvalidated payload input/);

  const googleModel = { ...model, api: "google-generative-ai" as const };
  const gBefore = { model: googleModel.id, contents: [{ role: "user", parts: [{ text: "hi" }] }], config: { maxOutputTokens: 64, systemInstruction: "Old google sys" } };
  const gAfter = { ...gBefore, config: { maxOutputTokens: 64, systemInstruction: "New google sys" } };
  assert.deepEqual(classifyPayloadChange(gBefore, gAfter, "replacement").categories, ["input"]);
  authorize(gBefore, gAfter, { model: googleModel });
  authorize({ ...gBefore, systemInstruction: "Old top-level rules" }, { ...gBefore, systemInstruction: "New top-level rules" }, { model: googleModel });
});

test("leading instruction slots charge growth independently of removed declarations and shorter slots", () => {
  const prior = { max_output_tokens: 8000, input: [
    { type: "additional_tools", role: "developer", tools: [{ name: "removed", description: "tool ".repeat(500) }] },
    { role: "developer", content: "brief" }, { role: "developer", content: "long ".repeat(800) },
    { role: "user", content: "Keep this message" },
  ] };
  const next = { ...prior, max_output_tokens: 64, metadata: "m".repeat(1200), input: [
    { role: "developer", content: "x".repeat(1200) }, { role: "developer", content: "shorter slot" }, prior.input[3],
  ] };
  authorize(prior, next);
  assert.throws(() => authorize(prior, next, { inputLimit: 650 }), /Payload input growth/);
  assert.throws(() => authorize(prior, { ...next, input: [...next.input.slice(0, -1), { role: "user", content: "rewritten" }] }), /unvalidated payload input/);
});

test("real loader and Codex serializer deliver restored instructions on idle callback; growth, arbitrary rewrites and cancellation send nothing", { timeout: 90000 }, async t => {
  type Mode = "unchanged" | "restore" | "overflow" | "rewrite-history" | "cancel";
  let mode: Mode = "unchanged";
  const admissions: AdmissionObservation[] = [], bodies: Record<string, unknown>[] = [];
  const port = surfacePort();
  const f = await fixture({ config: { budget: { inputLimit: 8000 } }, extras: [...port.extras, { name: "identity-projection", factory(pi) {
    pi.events.on("nunc:admission", value => admissions.push(value as AdmissionObservation));
    pi.on("before_agent_start", event => { event.systemPromptOptions.sections.role = "Borrowed role."; });
    pi.on("before_provider_request", (event, ctx) => {
      if (mode === "unchanged") return;
      assert(record(event.payload) && Array.isArray(event.payload.input));
      const input = [...event.payload.input];
      const i = input.findIndex(item => record(item) && item.role === "developer" && typeof item.content === "string" && item.type !== "additional_tools");
      const instruction: unknown = input[i];
      assert(record(instruction) && typeof instruction.content === "string");
      if (mode === "cancel") ctx.abort();
      const restored = instruction.content.replace("Borrowed role.", "Restored role.");
      input[i] = { ...instruction, content: mode === "overflow" ? "x".repeat(40000) : restored };
      return { ...event.payload, input };
    });
  } }, { name: "independent-last-user-append", factory(pi) {
    pi.on("before_provider_request", event => {
      if (mode === "unchanged") return;
      if (mode === "rewrite-history") return { ...event.payload as Record<string, unknown>, input: [{ role: "user", content: "Replaced history." }] };
      const appended = applyLastUserTextAppend(event.payload, "Additional callback context.");
      assert(appended.changed);
      return appended.payload;
    });
  } }] });
  t.after(() => f.close());
  const transport: typeof fetch = async (resource, init) => {
    const request = new Request(resource, init);
    const bytes = Buffer.from(await request.arrayBuffer());
    const decoded = request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
    const body: unknown = JSON.parse(decoded.toString("utf8"));
    assert(record(body)); bodies.push(body);
    return responsesSSE(model.id, "Completed.", { inputTokens: 128 });
  };
  const credential = oauthFixture();
  await f.credentials.modify(model.provider, async () => credential);
  const bound = { apiKey: credential.access, fetch: transport, transport: "sse" as const, maxRetries: 0 as const };
  const nativeModel = (m: Model<Api>): Model<"openai-codex-responses"> => {
    assert.equal(m.api, "openai-codex-responses");
    return { ...m, api: "openai-codex-responses" };
  };
  const wrapped: Provider = { ...provider,
    // Provider's generic raw signature loses the model/options correlation; this fixture binds Codex only.
    stream: (m, context, options) => provider.stream(nativeModel(m), context, { ...options, ...bound } as Parameters<typeof provider.stream>[2]),
    streamSimple: (m, context, options) => provider.streamSimple(nativeModel(m), context, { ...options, ...bound }),
  };
  new ModelRegistry(f.modelRuntime).registerProvider(wrapped);
  await f.runtime.session.setModel(model);
  await f.runtime.session.prompt("Keep this task in history.");
  assert.equal(bodies.length, 1);
  mode = "restore";
  await f.runtime.session.sendCustomMessage({ customType: "child-result", content: "Child completed.", display: true }, { triggerTurn: true });
  assert.equal(bodies.length, 2);
  assert.equal(Object.hasOwn(bodies[1]!, "instructions"), false, "Pi 1.7 serializes Codex instructions in input[]");
  const sentInput = JSON.stringify(bodies[1]!.input);
  assert.match(sentInput, /Restored role\./);
  assert.doesNotMatch(sentInput, /Borrowed role\./);
  assert.match(JSON.stringify(bodies[1]!.input), /Keep this task in history/);
  assert.match(JSON.stringify(bodies[1]!.input), /Additional callback context/);
  const restored = f.runtime.session.messages.at(-1);
  assert(restored?.role === "assistant");
  assert.equal(restored.stopReason, "stop");
  assert.equal(f.runtime.session.sessionManager.getBranch().filter(e => e.type === "custom_message" && e.customType === "child-result").length, 1);
  const mapped = admissions.findLast(o => o.payload?.transform === "system-instructions");
  assert.equal(mapped?.outcome, "delegate");
  const observedPayload = port.context().read(port.ctx()).lastMain?.payload;
  assert.equal(observedPayload?.transform, "system-instructions");
  assert.equal(observedPayload?.addedText, "Additional callback context.");
  assert(mapped.inputTokens! > 0);
  // Projected wire instructions must not create an original-Context usage receipt.
  const nextStart = admissions.length;
  await f.runtime.session.prompt("Next request.");
  assert.equal(bodies.length, 3);
  const next = admissions.slice(nextStart).find(o => o.kind === "main");
  assert.equal(next?.estimator, "pi-usage-backed");
  // Only the first, unmodified response remains an eligible anchor. The callback,
  // its projected response and this new user message must all be re-estimated.
  assert.equal(next.anchorTrailingMessages, 3);
  for (const failure of ["overflow", "rewrite-history", "cancel"] as const) {
    mode = failure;
    const sends: number = bodies.length;
    await f.runtime.session.prompt("Check refusal.");
    assert.equal(bodies.length, sends, failure);
    const last = f.runtime.session.messages.at(-1);
    assert(last?.role === "assistant");
    if (failure === "cancel") assert.equal(last.stopReason, "aborted");
    else assert.match(last.errorMessage ?? "", failure === "overflow" ? /context_length_exceeded:.*CAPACITY/ : /unvalidated payload input/);
  }
});

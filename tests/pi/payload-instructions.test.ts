import { test } from "node:test";
import assert from "node:assert/strict";
import { zstdDecompressSync } from "node:zlib";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import type { Api, Model, Provider } from "@earendil-works/pi-ai";
import { ModelRegistry } from "@earendil-works/pi-coding-agent";
import { record } from "../../src/engine/validation.js";
import { applyLastUserTextAppend } from "./append-fixture.js";
import type { AdmissionObservation } from "../../src/pi/admission.js";
import { responsesSSE, fixture, surfacePort } from "./fixtures.js";
import { oauthFixture } from "./oauth-fixture.js";

const provider = openaiCodexProvider();
const model = provider.getModels().find(m => m.id === "gpt-6-astra")!;
assert(model);

test("real loader and Codex serializer deliver restored instructions on idle callback; growth and cancellation send nothing", { timeout: 90000 }, async t => {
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
  const mapped = admissions.findLast(o => o.kind === "main" && o.payload?.mode === "replacement");
  assert.equal(mapped?.outcome, "delegate");
  assert(mapped?.payload?.categories.includes("input"));
  const observedPayload = port.context().read(port.ctx()).lastMain?.payload;
  assert.equal(observedPayload?.mode, "replacement");
  assert(observedPayload?.categories.includes("input"));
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

  mode = "rewrite-history";
  const sendsBeforeRewrite = bodies.length;
  await f.runtime.session.prompt("Cooperative main rewrite.");
  assert.equal(bodies.length, sendsBeforeRewrite + 1);
  const rewritten = f.runtime.session.messages.at(-1);
  assert(rewritten?.role === "assistant");
  assert.equal(rewritten.stopReason, "stop");

  for (const failure of ["overflow", "cancel"] as const) {
    mode = failure;
    const sends: number = bodies.length;
    await f.runtime.session.prompt("Check refusal.");
    assert.equal(bodies.length, sends, failure);
    const last = f.runtime.session.messages.at(-1);
    assert(last?.role === "assistant");
    if (failure === "cancel") assert.equal(last.stopReason, "aborted");
    else assert.match(last.errorMessage ?? "", /context_length_exceeded:.*CAPACITY/);
  }
});

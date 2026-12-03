import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { decideToolResultCleanup, maintain } from "../../src/engine/index.js";
import { answer, assistant, input, responder, tool, usage, user } from "./fixtures.js";

test("explicit input and output excess take precedence over an incomplete response", async () => {
  const source = await input();
  source.config.extraction.inputLimit = 50000;
  const cap = source.config.extraction.outputTokens;
  for (const [inputTokens, outputTokens, expected, message] of [
    [50001, cap, "CAPACITY", /input exceeded/], [50000, cap + 1, "CAPACITY", /output including reasoning/],
    [50000, cap, "RESPONSE", /Non-complete/],
  ] as const) {
    const result = await maintain(source, async request => ({ ...answer(undefined, request.model), stopReason: "length",
      usage: { ...answer().usage, input: inputTokens, cacheRead: 0, cacheWrite: 0, output: outputTokens } }));
    assert(!result.ok);
    assert.equal(result.code, expected);
    assert.match(result.message, message);
    assert.equal(result.observations.stopReason, "length");
    assert.equal(result.observations.requests, 1);
    assert.equal(result.fallbackCandidate !== undefined, expected === "RESPONSE");
  }
});

test("Role B owns sampling checks, response identity and explicit response capacity", async () => {
  const s = await input();
  const model: typeof s.model = { ...s.model, id: "extractor", maxTokens: 3000, input: ["text"] };
  const budget = { ...s.config.extraction, inputLimit: 25000, outputTokens: 2000 };
  s.extraction = { model, budget };
  s.model.samplingParams = { max_tokens: 999999 };
  const wrongModel = await maintain(s, async request => {
    assert.equal(request.model, model);
    return answer(undefined, s.model);
  });
  assert(!wrongModel.ok); assert.equal(wrongModel.code, "RESPONSE"); assert.match(wrongModel.message, /changed model/);
  const excess = await maintain(s, async request => ({ ...answer(undefined, request.model),
    usage: { ...usage, input: 25001, cacheRead: 0, cacheWrite: 0 } }));
  assert(!excess.ok); assert.equal(excess.code, "CAPACITY"); assert.match(excess.message, /input exceeded/);
  s.active[2]!.messages[0]!.content = [{ type: "image", data: "AAAA", mimeType: "image/png" }];
  const media = await maintain(s, async () => assert.fail("B cannot receive the image even if A can"));
  assert(!media.ok); assert.equal(media.code, "UNSUPPORTED_INPUT");
  model.input.push("image");
  model.samplingParams = { max_tokens: 999999 };
  const sampling = await maintain(s, async () => assert.fail("B must not use raw payload overrides"));
  assert(!sampling.ok); assert.equal(sampling.code, "CONFIG");
});

for (const stopReason of ["length", "pending", "error", "aborted", "toolUse", "deferred", "truncated"]) test(`parseable JSON with ${stopReason} status never becomes a candidate`, async () => {
  const source = await input();
  const result = await maintain(source, async request => ({ ...answer(undefined, request.model), stopReason }));
  assert(!result.ok); assert.equal(result.code, "RESPONSE"); assert.equal(result.observations.requests, 1); assert(!("candidate" in result));
  assert.equal(result.observations.stopReason, stopReason);
  assert.equal(result.fallbackCandidate !== undefined, !["error", "aborted"].includes(stopReason));
  if (result.fallbackCandidate) {
    assert.deepEqual(result.fallbackCandidate.memory, source.memory);
    assert.deepEqual(result.fallbackCandidate.kept, source.active.slice(source.active.findIndex(e => e.entryId === result.fallbackCandidate!.firstKeptEntryId)));
    assert.notEqual(result.fallbackCandidate.memory, source.memory);
    assert.notEqual(result.fallbackCandidate.kept[0], source.active.find(e => e.entryId === result.fallbackCandidate!.firstKeptEntryId));
  }
  assert.equal(result.observations.usage.output, usage.output);
});

test("provider context rejection survives the public failure without retry or memory mutation", async () => {
  const source = await input();
  const before = structuredClone(source.memory);
  const providerError = '400 INVALID_ARGUMENT: The input token count exceeds the maximum number of tokens allowed 1048576.';
  let calls = 0;
  const result = await maintain(source, async request => {
    calls++;
    return { ...answer(undefined, request.model), stopReason: "error", errorMessage: providerError };
  });
  assert(!result.ok);
  assert.equal(result.code, "RESPONSE");
  assert.equal(result.message, `Non-complete maintenance response: error: ${providerError}`);
  assert.equal(result.observations.stopReason, "error");
  assert.equal(calls, 1);
  assert.equal(result.observations.requests, 1);
  assert(!("candidate" in result));
  assert.deepEqual(source.memory, before);
});

test("tool calls, false endTurn, deferred handles, malformed JSON and different response model fail without tool execution/repair", async () => {
  const responses = [
    { ...answer(), content: [{ type: "toolCall", id: "x", name: "delete", arguments: {} }] },
    { ...answer(), endTurn: false }, { ...answer(), deferred: { id: "pending" } },
    { ...answer(), model: "different" }, { ...answer(), content: [{ type: "text", text: "```json\n{}\n```" }] },
  ];
  for (const response of responses) {
    const result = await maintain(await input(), async () => response);
    assert(!result.ok); assert.equal(result.code, "RESPONSE"); assert.equal(result.observations.requests, 1);
    assert.equal(result.observations.stopReason, "stop");
    assert.equal(result.observations.usage.output, usage.output);
  }
});

test("abort before dispatch, during service wait, and immediately before handoff yield explicit cancellation", async () => {
  const source = await input(); const control = new AbortController(); source.signal = control.signal;
  control.abort();
  const before = await maintain(source, async () => { assert.fail("pre-aborted"); });
  assert(!before.ok); assert.equal(before.code, "CANCELLED"); assert.equal(before.observations.requests, 0);

  const duringSource = await input(); const duringControl = new AbortController(); duringSource.signal = duringControl.signal;
  let reached!: () => void;
  const reachedProvider = new Promise<void>(resolve => { reached = resolve; });
  let receivedSignal: AbortSignal | undefined;
  const pending = maintain(duringSource, request => {
    receivedSignal = request.signal; reached();
    // Deliberately non-cooperating wait: the engine must still release its caller and listener.
    return new Promise(() => {});
  });
  await reachedProvider; duringControl.abort();
  const during = await pending;
  assert(!during.ok); assert.equal(during.code, "CANCELLED"); assert(receivedSignal?.aborted);
  assert.equal(getEventListeners(duringControl.signal, "abort").length, 0);
  assert.equal(during.observations.usage.cost, null);
  assert.equal(during.observations.stopReason ?? null, null, "unseen response remains unknown");

  const lastSource = await input(); const lastControl = new AbortController(); lastSource.signal = lastControl.signal;
  const last = await maintain(lastSource, async request => { lastControl.abort(); return answer(undefined, request.model); });
  assert(!last.ok); assert.equal(last.code, "CANCELLED");
});

test("visible terminal and usage survive cancellation during response accounting", async () => {
  const source = await input(), controller = new AbortController(); source.signal = controller.signal;
  const response = { ...answer(), get usage() { controller.abort(); return structuredClone(usage); } };
  const result = await maintain(source, async () => response);
  assert(!result.ok); assert.equal(result.code, "CANCELLED");
  assert.equal(result.observations.stopReason, "stop");
  assert.equal(result.observations.usage.contextInput, usage.input + usage.cacheRead + usage.cacheWrite);
  assert.equal(result.observations.usage.output, usage.output);
});

test("maintain passes model/context, detaches abort listener on settlement, and returns detached binding and kept copies", async () => {
  const source = await input();
  let reached!: () => void, finish!: (value: unknown) => void;
  const reachedProvider = new Promise<void>(resolve => { reached = resolve; });
  const original = structuredClone({ active: source.active, binding: source.binding, model: source.model });
  const pending = maintain(source, async request => {
    assert.deepEqual(request.model, original.model);
    assert(Array.isArray(request.context.messages) && request.context.messages.length > 0);
    reached(); return new Promise(resolve => { finish = resolve; });
  });
  await reachedProvider;
  finish(answer(undefined, original.model));
  const result = await pending; assert(result.ok, result.ok ? "" : result.message);
  assert.equal(getEventListeners(source.signal, "abort").length, 0);
  assert.deepEqual(result.binding, original.binding); // adapter MUST compare this before Pi handoff
  assert.notEqual(result.binding, source.binding);
  assert.deepEqual(result.candidate.kept.at(-1)!.messages, original.active[2]!.messages);
  assert.notEqual(result.candidate.kept.at(-1), source.active[2]);

  result.binding.generation = "mutated-result";
  result.candidate.kept.at(-1)!.messages[0]!.content = "mutated-result";
  assert.equal(source.binding.generation, original.binding.generation);
  assert.deepEqual(source.active[2]!.messages, original.active[2]!.messages);

  source.binding.generation = "mutated-source";
  source.active[2]!.messages[0]!.content = "mutated-source";
  assert.equal(result.binding.generation, "mutated-result");
  assert.equal(result.candidate.kept.at(-1)!.messages[0]!.content, "mutated-result");
});

for (const enabled of [true, false]) for (const fallback of [false, true]) test(
  `${fallback ? "RESPONSE fallback" : "successful candidate"} detaches saved cleanup when ${enabled ? "enabled" : "disabled"}`,
  async () => {
    const source = await input();
    source.active = [source.active[0]!, user("current", "continue"),
      assistant("call", [{ type: "toolCall", id: "a", name: "read", arguments: {} }]),
      tool("scoped", "a", '{\n  "value": [1, 2, 3]\n}')];
    source.eligibleKeptEntryIds = ["current"];
    source.config.toolResultCleanup = enabled;
    const { applied } = decideToolResultCleanup({
      active: source.active, retainedEntries: source.active.slice(1), candidateScope: [{ entryId: "scoped", messageIndex: 0 }],
      initialMemory: source.memory, finalMemory: source.memory, mechanicalWhenMemoryUnchanged: true,
    });
    const [saved] = applied;
    assert.equal(saved?.action, "compact_json");
    source.priorCleanup = applied;
    const expected = structuredClone(saved);

    const result = await maintain(source, async request => ({ ...answer(undefined, request.model), stopReason: fallback ? "length" : "stop" }));
    assert.equal(result.ok, !fallback, result.ok ? "Expected a RESPONSE fallback" : result.message);
    if (!result.ok) assert.equal(result.code, "RESPONSE");
    const cleanup = (result.ok ? result.candidate : result.fallbackCandidate)?.toolResultCleanup;
    assert(cleanup);

    saved.text = "mutated after settlement";
    assert.deepEqual(cleanup.applied, enabled ? [expected] : []);
    assert.deepEqual(cleanup.persisted, enabled ? undefined : [expected]);
  },
);

test("model rejection preserves cause and original memory; listener removed on success and failure", async () => {
  const source = await input(); const sentinel = new Error("controlled provider failed");
  const result = await maintain(source, async () => { throw sentinel; });
  assert(!result.ok); assert.equal(result.code, "MODEL"); assert.equal(result.cause, sentinel);
  assert.match(result.message, /controlled provider failed/);
  assert.equal(result.observations.requests, 1);
  assert.equal(getEventListeners(source.signal, "abort").length, 0);
  const success = await maintain(source, responder()); assert(success.ok);
  assert.equal(getEventListeners(source.signal, "abort").length, 0);
});

test("explicit compact-for and capacity failures never offer a mechanical roll", async () => {
  const source = await input();
  source.target = { model: structuredClone(source.model), config: structuredClone(source.config) };
  source.config.extraction.toolResults = "full";
  const targeted = await maintain(source, async () => ({ ...answer(), stopReason: "length" }));
  assert(!targeted.ok); assert.equal(targeted.code, "RESPONSE"); assert.equal(targeted.fallbackCandidate, undefined);
  delete source.target;
  source.config.extraction.inputLimit = 1;
  const capacity = await maintain(source, async () => assert.fail("capacity must refuse before model"));
  assert(!capacity.ok); assert.equal(capacity.code, "CAPACITY"); assert.equal(capacity.fallbackCandidate, undefined);
});

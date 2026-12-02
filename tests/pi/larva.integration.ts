import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { resolve, join } from "node:path";
import { tmpdir } from "node:os";
import { zstdDecompressSync } from "node:zlib";
import { type Api, type Model, type Provider } from "@earendil-works/pi-ai";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { ModelRegistry, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { AdmissionObservation } from "../../src/pi/admission.js";
import { applyLastUserTextAppend } from "./append-fixture.js";
import { memorySurface, type MemorySurface } from "../../src/pi/manual.js";
import { renderMemory } from "../../src/engine/memory.js";
import { memoryTokens } from "../../src/engine/accounting.js";
import { responsesSSE, fixture, memoryPatch } from "./fixtures.js";
import { oauthFixture } from "./oauth-fixture.js";
import { RunnerError } from "../../bench/live/contract.js";
import { openHost, type NativeHost } from "../../bench/live/host.js";
import { fixture as liveFixture, repository } from "../live/fixtures.js";

test("actual Larva extension integration", { timeout: 300_000 }, async t => {
const larvaExtensionPath = process.env.NUNC_LARVA_EXTENSION;
assert(larvaExtensionPath && existsSync(larvaExtensionPath), `NUNC_LARVA_EXTENSION must point to an accessible Larva extension: ${larvaExtensionPath ?? "<unset>"}`);
const inherited = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.startsWith("LARVA_")));
t.after(() => {
  for (const key of Object.keys(process.env)) if (key.startsWith("LARVA_")) delete process.env[key];
  Object.assign(process.env, inherited);
});

// Clean any inherited parent session LARVA_* environment variables to prevent host leakage.
for (const key of Object.keys(process.env)) {
  if (key.startsWith("LARVA_")) delete process.env[key];
}

// Setup task-isolated LARVA_HOME (config.json + personas/*.md) for real Larva 0.9 PersonaStore
const isolatedDir = mkdtempSync(join(tmpdir(), "nunc-larva-int-"));
t.after(() => {
  rmSync(isolatedDir, { recursive: true, force: true });
  assert(!existsSync(isolatedDir), "Isolated test directory must be completely removed");
});
const larvaHome = join(isolatedDir, "larva-home");
const personasDir = join(larvaHome, "personas");
mkdirSync(personasDir, { recursive: true, mode: 0o700 });
writeFileSync(
  join(larvaHome, "config.json"),
  JSON.stringify({
    default_persona: null,
    switch_mode: "confirm",
    subagent: { root_session_spawn: "persona" },
  }, null, 2),
  { mode: 0o600 },
);
writeFileSync(join(personasDir, "synth-responses.md"), [
  "---",
  "description: Synthetic Responses persona",
  "model: openai/gpt-4.1",
  "thinking: off",
  "can_spawn: true",
  "---",
  "You are synthetic persona synth-responses. Specialized instructions active.",
  "",
].join("\n"), { mode: 0o600 });
writeFileSync(join(personasDir, "synth-codex-primary.md"), [
  "---",
  "description: Synthetic Codex primary persona",
  "model: openai-codex/gpt-6-astra",
  "can_spawn: true",
  "---",
  "You are synthetic persona synth-codex-primary. Specialized instructions active.",
  "",
].join("\n"), { mode: 0o600 });
writeFileSync(join(personasDir, "synth-codex-specialist.md"), [
  "---",
  "description: Synthetic Codex specialist persona",
  "model: openai-codex/gpt-6-astra",
  "can_spawn: false",
  "---",
  "You are synthetic persona synth-codex-specialist. Specialized instructions active.",
  "",
].join("\n"), { mode: 0o600 });

process.env.LARVA_HOME = larvaHome;

function wireInstructions(body: Record<string, unknown>): string {
  if (typeof body.instructions === "string") return body.instructions;
  if (!Array.isArray(body.input)) return "";
  const parts: string[] = [];
  for (const item of body.input) {
    if (!item || typeof item !== "object") continue;
    const record = item as Record<string, unknown>;
    if (record.role !== "developer" && record.role !== "system") break;
    if (typeof record.content === "string") {
      parts.push(record.content);
    } else if (Array.isArray(record.content)) {
      for (const block of record.content) {
        if (block && typeof block === "object" && typeof (block as Record<string, unknown>).text === "string") {
          parts.push((block as Record<string, unknown>).text as string);
        }
      }
    }
  }
  return parts.join("\n\n");
}

function wireToolNames(body: Record<string, unknown>): string[] {
  const names: string[] = [];
  if (Array.isArray(body.tools)) {
    for (const tool of body.tools) {
      if (tool && typeof tool === "object") {
        const record = tool as Record<string, unknown>;
        if (typeof record.name === "string") names.push(record.name);
        else if (record.function && typeof record.function === "object" && typeof (record.function as Record<string, unknown>).name === "string") {
          names.push((record.function as Record<string, unknown>).name as string);
        }
      }
    }
  }
  if (Array.isArray(body.input)) {
    for (const item of body.input) {
      if (!item || typeof item !== "object") continue;
      const record = item as Record<string, unknown>;
      if ((record.type === "additional_tools" || record.type === "tool_search_output") && Array.isArray(record.tools)) {
        for (const tool of record.tools) {
          if (tool && typeof tool === "object" && typeof (tool as Record<string, unknown>).name === "string") {
            names.push((tool as Record<string, unknown>).name as string);
          }
        }
      }
    }
  }
  return names;
}


// Helper for Codex SSE stream
function codexSSE(modelId: string, text: string) {
  const item = { type: "message", id: "msg-1", role: "assistant", status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  const events = [
    { type: "response.created", response: { id: "response-1", model: modelId, status: "in_progress", output: [] } },
    { type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response: { id: "response-1", model: modelId, status: "completed", output: [item], usage: { input_tokens: 128, output_tokens: 4, total_tokens: 132, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } },
  ];
  return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

// Bounded wait helper to prevent indefinite hanging
function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Timeout after ${timeoutMs}ms: ${message}`));
    }, timeoutMs);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    clearTimeout(timer);
  });
}

await t.test("real loader loads Larva and composes system prompt through native Responses serializer", async t => {
  const admissions: AdmissionObservation[] = [];
  const bodies: Record<string, unknown>[] = [];

  const f = await fixture({
    extensions: [larvaExtensionPath],
    flagValues: [["larva-mode", "auto"]],
    extras: [{
      name: "watch-admission",
      factory(pi) {
        pi.events.on("nunc:admission", val => admissions.push(val as AdmissionObservation));
      },
    }],
  });
  t.after(async () => {
    await f.close();
  });

  const provider = openaiProvider();
  const model = provider.getModels().find(m => m.id === "gpt-4.1");
  assert(model);

  const transport: typeof fetch = async (resource, init) => {
    const request = new Request(resource, init);
    const body = await request.json() as Record<string, unknown>;
    bodies.push(body);
    return responsesSSE(model.id, "Controlled Responses answer.", { inputTokens: 128 });
  };

  const bound = { apiKey: "offline-test-key", fetch: transport, maxRetries: 0 as const };
  const wrapped: Provider = {
    ...provider,
    stream: (m, context, options) => provider.stream(m as Model<"openai-responses">, context, { ...options, ...bound } as Parameters<typeof provider.stream>[2]),
    streamSimple: (m, context, options) => provider.streamSimple(m as Model<"openai-responses">, context, { ...options, ...bound }),
  };
  await f.credentials.modify("openai", async () => ({ type: "api_key", key: "offline-test-key" }));
  new ModelRegistry(f.modelRuntime).registerProvider(wrapped);
  await f.modelRuntime.refresh();
  await f.runtime.session.setModel(model);

  await f.runtime.session.prompt("/larva-persona synth-responses");
  await f.runtime.session.prompt("Execute task via native Responses serializer");

  assert.equal(bodies.length, 1);
  const instr = wireInstructions(bodies[0]!);
  assert(instr.includes("synth-responses"));
  assert(instr.includes("Specialized instructions active"));

  const main = admissions.filter(a => a.kind === "main").at(-1);
  assert(main);
  assert.equal(main.outcome, "delegate");
});

await t.test("stable actual Larva state leaves target instructions unchanged in native Codex serializer and establishes reusable receipt", async t => {
  const admissions: AdmissionObservation[] = [];
  const bodies: Record<string, unknown>[] = [];

  const f = await fixture({
    extensions: [larvaExtensionPath],
    flagValues: [["larva-mode", "auto"]],
    extras: [{
      name: "watch-admission",
      factory(pi) {
        pi.events.on("nunc:admission", val => admissions.push(val as AdmissionObservation));
      },
    }],
  });
  t.after(async () => {
    await f.close();
  });

  const provider = openaiCodexProvider();
  const model = provider.getModels().find(m => m.id === "gpt-6-astra");
  assert(model);

  const transport: typeof fetch = async (resource, init) => {
    const request = new Request(resource, init);
    const bytes = Buffer.from(await request.arrayBuffer());
    const decoded = request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
    const body = JSON.parse(decoded.toString("utf8")) as Record<string, unknown>;
    bodies.push(body);
    return codexSSE(model.id, "Controlled Codex answer.");
  };

  const credential = oauthFixture();
  await f.credentials.modify(model.provider, async () => credential);
  const bound = { apiKey: credential.access, fetch: transport, transport: "sse" as const, maxRetries: 0 as const };
  const nativeModel = (m: Model<any>): Model<"openai-codex-responses"> => ({ ...m, api: "openai-codex-responses" });
  const wrapped: Provider = {
    ...provider,
    stream: (m, context, options) => provider.stream(nativeModel(m), context, { ...options, ...bound } as Parameters<typeof provider.stream>[2]),
    streamSimple: (m, context, options) => provider.streamSimple(nativeModel(m), context, { ...options, ...bound }),
  };
  new ModelRegistry(f.modelRuntime).registerProvider(wrapped);
  await f.runtime.session.setModel(model);

  await f.runtime.session.prompt("/larva-persona synth-codex-primary");

  // Turn 1: establishes receipt under stable Larva persona in Pi 1.7 Codex input[] instructions
  await f.runtime.session.prompt("Turn 1 Codex prompt");
  assert.equal(bodies.length, 1);
  const instr1 = wireInstructions(bodies[0]!);
  assert(instr1.includes("synth-codex-primary"));
  assert(instr1.includes("Specialized instructions active"));

  const turn1 = admissions.filter(a => a.kind === "main").at(-1);
  assert(turn1);
  assert.equal(turn1.outcome, "delegate");
  assert.equal(turn1.estimator, "pi-heuristic");

  // Turn 2: stable state repeat must reuse receipt and keep payload instructions unchanged
  await f.runtime.session.prompt("Turn 2 Codex prompt with unchanged Larva state");
  assert.equal(bodies.length, 2);
  assert.equal(wireInstructions(bodies[1]!), instr1);

  const turn2 = admissions.filter(a => a.kind === "main").at(-1);
  assert(turn2);
  assert.equal(turn2.outcome, "delegate");
  assert.equal(turn2.estimator, "pi-usage-backed");
  assert.equal(turn2.estimateReason, "matching-receipt");
});

await t.test("temporary borrow and automatic restoration with grant/revoke/grant tool narrowing, adjacent M writes, continuation and idle callback on native Codex serializer", async t => {
  const admissions: AdmissionObservation[] = [];
  const bodies: Record<string, unknown>[] = [];
  let piRef: ExtensionAPI | undefined;
  let ctxRef: ExtensionContext;
  let surfaceRef: MemorySurface;
  let borrowedWrite = false;
  const settledResolvers: Array<() => void> = [];

  const f = await fixture({
    extensions: [larvaExtensionPath],
    flagValues: [["larva-mode", "auto"]],
    extras: [{
      name: "watch-admission",
      factory(pi) {
        piRef = pi;
        surfaceRef = memorySurface(pi)!;
        pi.on("session_start", (_event, ctx) => { ctxRef = ctx; });
        pi.on("tool_result", (event, ctx) => {
          if (event.toolName !== "larva_persona_switch") return;
          const v = surfaceRef.read(ctx);
          const result = surfaceRef.patch(ctx, { expectedRevision: v.revision, update: [{ id: "s1", text: "M2 after actual borrow" }] });
          assert.equal(result.ok, true);
          borrowedWrite = true;
        });
        pi.events.on("nunc:admission", val => admissions.push(val as AdmissionObservation));
        pi.on("agent_settled", () => {
          const r = settledResolvers.shift();
          r?.();
        });
      },
    }],
  });
  t.after(async () => {
    await f.close();
  });

  const provider = openaiCodexProvider();
  const model = provider.getModels().find(m => m.id === "gpt-6-astra");
  assert(model);

  function toolCallSSE(modelId: string, toolName: string, args: Record<string, unknown>, callId: string) {
    const item = {
      type: "function_call",
      id: "fc_borrow_1",
      call_id: callId,
      name: toolName,
      arguments: JSON.stringify(args),
    };
    const events = [
      { type: "response.created", response: { id: "r1", model: modelId, status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "r1", model: modelId, status: "completed", output: [item], usage: { input_tokens: 120, output_tokens: 25, total_tokens: 145, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } },
    ];
    return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  }

  let continuationDelivered: () => void;
  const continuationPromise = new Promise<void>(resolve => { continuationDelivered = resolve; });

  let sendCount = 0;
  const transport: typeof fetch = async (resource, init) => {
    sendCount++;
    const request = new Request(resource, init);
    const bytes = Buffer.from(await request.arrayBuffer());
    const decoded = request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
    const body = JSON.parse(decoded.toString("utf8")) as Record<string, unknown>;
    bodies.push(body);
    if (sendCount === 1) {
      // Turn 1: Return tool call to larva_persona_switch borrowing synth-codex-specialist with continue_task: true
      return toolCallSSE(model.id, "larva_persona_switch", {
        persona_id: "synth-codex-specialist",
        reason: "Route rationale: temporary borrow for specialized computation",
        continue_task: true,
      }, "call-borrow-1");
    }
    if (sendCount === 2) {
      // Turn 2: Continuation turn runs under borrowed specialist
      continuationDelivered();
      return codexSSE(model.id, "Specialist continuation completed.");
    }
    // Turn 3: Idle callback turn runs under restored primary persona
    return codexSSE(model.id, "Idle turn completed.");
  };

  const credential = oauthFixture();
  await f.credentials.modify(model.provider, async () => credential);
  const bound = { apiKey: credential.access, fetch: transport, transport: "sse" as const, maxRetries: 0 as const };
  const nativeModel = (m: Model<any>): Model<"openai-codex-responses"> => ({ ...m, api: "openai-codex-responses" });
  const wrapped: Provider = {
    ...provider,
    stream: (m, context, options) => provider.stream(nativeModel(m), context, { ...options, ...bound } as Parameters<typeof provider.stream>[2]),
    streamSimple: (m, context, options) => provider.streamSimple(nativeModel(m), context, { ...options, ...bound }),
  };
  new ModelRegistry(f.modelRuntime).registerProvider(wrapped);
  await f.runtime.session.setModel(model);

  await f.runtime.session.prompt("/larva-persona synth-codex-primary");

  assert.equal(surfaceRef!.patch(ctxRef!, { expectedRevision: surfaceRef!.read(ctxRef!).revision, add: [{ key: "initial", text: "M1 before borrow" }] }).ok, true);

  // Step 1: Start turn 1 that triggers tool call to larva_persona_switch (continue_task: true runs Turn 2 before agent_settled)
  const settled1 = withTimeout(new Promise<void>(resolve => settledResolvers.push(resolve)), 15000, "Turn 1+2 settle timeout");
  await f.runtime.session.prompt("Calculate task requiring specialized borrow");
  await withTimeout(continuationPromise, 15000, "Continuation delivery timeout");
  await settled1;

  // Turn 1 assertions: grant (can_spawn: true)
  assert(wireToolNames(bodies[0]!).includes("larva_subagent"), "primary persona must have larva_subagent granted");

  // Turn 2 assertions (Continuation): revoke + post-freeze narrowing (can_spawn: false)
  assert.equal(borrowedWrite, true);
  assert.equal(bodies.length, 2);
  assert.equal((bodies[0]!.input as unknown[]).filter(item => JSON.stringify(item).includes("M1 before borrow")).length, 1);
  assert.equal((bodies[1]!.input as unknown[]).filter(item => JSON.stringify(item).includes("M2 after actual borrow")).length, 1);
  assert(!wireToolNames(bodies[1]!).includes("larva_subagent"), "borrowed specialist (can_spawn: false) must revoke and narrow larva_subagent on the wire");
  const contInstr = wireInstructions(bodies[1]!);
  assert(contInstr.includes("synth-codex-specialist"));
  assert(contInstr.includes("persona-switch-continuation"));
  assert(contInstr.includes("Switched from synth-codex-primary to synth-codex-specialist"));

  // Check Nunc admission for continuation turn
  const contAdmission = admissions.filter(a => a.kind === "main" && a.outcome === "delegate" && a.payload)[1];
  assert(contAdmission);
  assert.equal(contAdmission.payload?.mode, "identity");

  assert.equal(surfaceRef!.patch(ctxRef!, { expectedRevision: surfaceRef!.read(ctxRef!).revision, update: [{ id: "s1", text: "M3 after automatic restoration" }] }).ok, true);
  // Step 3: Trigger idle callback, proving lease automatically restored to synth-codex-primary, continuation expired, and larva_subagent re-granted
  assert(piRef);
  const settled3 = withTimeout(new Promise<void>(resolve => settledResolvers.push(resolve)), 15000, "Idle turn settle timeout");
  piRef.sendMessage({ customType: "idle-callback", content: "Idle ping", display: true }, { triggerTurn: true, deliverAs: "steer" });
  await settled3;

  assert.equal(bodies.length, 3);
  assert(wireToolNames(bodies[2]!).includes("larva_subagent"), "restored primary persona must re-grant larva_subagent");
  const idleInstr = wireInstructions(bodies[2]!);
  assert(idleInstr.includes("synth-codex-primary"));
  assert.doesNotMatch(idleInstr, /synth-codex-specialist/);
  assert.doesNotMatch(idleInstr, /persona-switch-continuation/);

  // Wire instructions for idle turn strictly equals the Turn 1 primary wire instructions
  assert.equal(idleInstr, wireInstructions(bodies[0]!));

  // Check Nunc admission for idle callback turn: restored primary prompt composed and receipt reused
  const idleAdmission = admissions.filter(a => a.kind === "main" && a.outcome === "delegate").at(-1);
  assert(idleAdmission);
  assert.equal(idleAdmission.estimator, "pi-usage-backed");
  assert.equal(idleAdmission.estimateReason, "matching-receipt");
  assert.equal(idleAdmission.receiptBreakdown?.currentMTokens, memoryTokens(surfaceRef!.read(ctxRef!).memory.slots));
  assert.equal(idleAdmission.receiptBreakdown?.retainedOldMMargin, true);
  assert.equal(idleAdmission.receiptBreakdown?.observedU, 145);
  assert.equal((bodies[2]!.input as unknown[]).filter(item => JSON.stringify(item).includes("M3 after automatic restoration")).length, 1);
});

await t.test("native two-phase context -> context_with_system composition survives reload and keeps maintenance isolated", async t => {
  const admissions: AdmissionObservation[] = [];
  const bodies: Record<string, unknown>[] = [];
  const phases: string[] = [];

  const f = await fixture({
    extensions: [larvaExtensionPath],
    flagValues: [["larva-mode", "auto"]],
    extras: [{
      name: "two-phase-observer",
      factory(pi) {
        pi.events.on("nunc:admission", val => {
          const observation = val as AdmissionObservation;
          admissions.push(observation);
          if (observation.kind === "main") phases.push("admission");
        });
        pi.on("context", () => { phases.push("context"); });
        pi.on("context_with_system", () => { phases.push("context_with_system"); });
      },
    }],
  });
  t.after(async () => {
    await f.close();
  });

  const provider = openaiCodexProvider();
  const model = provider.getModels().find(m => m.id === "gpt-6-astra")!;
  assert(model);
  const credential = oauthFixture();
  await f.credentials.modify(model.provider, async () => credential);
  const transport: typeof fetch = async (resource, init) => {
    const request = new Request(resource, init);
    const bytes = Buffer.from(await request.arrayBuffer());
    const decoded = request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
    bodies.push(JSON.parse(decoded.toString("utf8")) as Record<string, unknown>);
    phases.push("provider");
    return codexSSE(model.id, "Two-phase composition test.");
  };
  const bound = { apiKey: credential.access, fetch: transport, transport: "sse" as const, maxRetries: 0 as const };
  const nativeModel = (m: Model<any>): Model<"openai-codex-responses"> => ({ ...m, api: "openai-codex-responses" });
  new ModelRegistry(f.modelRuntime).registerProvider({
    ...provider,
    stream: (m, context, options) => provider.stream(nativeModel(m), context, { ...options, ...bound } as Parameters<typeof provider.stream>[2]),
    streamSimple: (m, context, options) => provider.streamSimple(nativeModel(m), context, { ...options, ...bound }),
  });
  await f.runtime.session.setModel(model);
  await f.runtime.session.prompt("/larva-persona synth-codex-primary");

  // Step 1: Verify two-phase context -> context_with_system -> Admission composition
  phases.length = 0;
  await f.runtime.session.prompt("Before reload");
  assert.deepEqual(phases, ["context", "context_with_system", "admission", "provider"]);
  assert.equal(bodies.length, 1);
  assert(wireInstructions(bodies[0]!).includes("synth-codex-primary"));
  assert.equal(admissions.filter(a => a.kind === "main").at(-1)?.outcome, "delegate");

  // Step 2: Native maintenance isolation - maintenance must not carry Larva persona instructions
  f.seed();
  phases.length = 0;
  await f.runtime.session.compact();
  assert.deepEqual(phases, ["provider"]);
  assert.equal(admissions.at(-1)?.kind, "maintenance");
  assert.equal(admissions.at(-1)?.outcome, "delegate");
  assert.equal(bodies.length, 2);
  assert(!wireInstructions(bodies[1]!).includes("synth-codex-primary"), "maintenance must stay isolated from Larva persona instructions");

  // Step 3: Real resource reload preserves single two-phase composition without duplicate persona prompts
  await f.runtime.session.reload();
  phases.length = 0;
  await f.runtime.session.prompt("After reload");
  assert.deepEqual(phases, ["context", "context_with_system", "admission", "provider"]);
  assert.equal(bodies.length, 3);
  const afterReloadInstr = wireInstructions(bodies.at(-1)!);
  assert.equal(afterReloadInstr.split("You are synthetic persona synth-codex-primary.").length - 1, 1);
  assert.equal(admissions.filter(a => a.kind === "main").at(-1)?.outcome, "delegate");
});

await t.test("genuine late change at before_provider_request validates and charges growth", async t => {
  const admissions: AdmissionObservation[] = [];
  const EXTRA_TEXT = "\nLate appended instruction note.";

  const f = await fixture({
    extensions: [larvaExtensionPath],
    flagValues: [["larva-mode", "auto"]],
    extras: [{
      name: "late-hook",
      factory(pi) {
        pi.events.on("nunc:admission", val => admissions.push(val as AdmissionObservation));
        pi.on("before_provider_request", (event: any) => {
          const applied = applyLastUserTextAppend(event.payload, EXTRA_TEXT);
          return applied.changed ? applied.payload : undefined;
        });
      },
    }],
  });
  t.after(async () => {
    await f.close();
  });

  const openai = openaiProvider();
  const model = openai.getModels().find(m => m.id === "gpt-4.1")!;
  const wrapped: Provider = {
    ...openai,
    stream: (m, context, options) => openai.stream(m as Model<"openai-responses">, context, {
      ...options,
      apiKey: "offline-test-key",
      maxRetries: 0 as const,
      fetch: async () => responsesSSE(model.id, "Answer with late hook.", { inputTokens: 128 }),
    } as Parameters<typeof openai.stream>[2]),
    streamSimple: (m, context, options) => openai.streamSimple(m as Model<"openai-responses">, context, {
      ...options,
      apiKey: "offline-test-key",
      maxRetries: 0 as const,
      fetch: async () => responsesSSE(model.id, "Answer with late hook.", { inputTokens: 128 }),
    }),
  };
  await f.credentials.modify("openai", async () => ({ type: "api_key", key: "offline-test-key" }));
  new ModelRegistry(f.modelRuntime).registerProvider(wrapped);
  await f.modelRuntime.refresh();
  await f.runtime.session.setModel(model);

  await f.runtime.session.prompt("/larva-persona synth-responses");
  await f.runtime.session.prompt("Turn with late modification");

  const main = admissions.filter(a => a.kind === "main" && a.outcome === "delegate" && a.payload).at(-1);
  assert(main);
  assert.equal(main.outcome, "delegate");
  assert(main.payload);
  assert.equal(main.payload.mode, "replacement");
  assert(main.payload.categories.includes("input"));
});

await t.test("real Pi/Larva/Nunc joint loop: model-tool M mutation, native serializer wire payload verification, tail carrier, and usage-backed receipt reuse", async t => {
  const admissions: AdmissionObservation[] = [];
  const bodies: Record<string, unknown>[] = [];
  const settledResolvers: Array<() => void> = [];
  let surfaceRef: any;
  let ctxRef: any;

  const f = await fixture({
    extensions: [larvaExtensionPath],
    flagValues: [
      ["larva-mode", "auto"],
      ["nunc-memory-tools", "true"],
    ],
    extras: [{
      name: "watch-admission",
      factory(pi) {
        pi.events.on("nunc:admission", val => admissions.push(val as AdmissionObservation));
        pi.on("session_start", (_event, ctx) => { ctxRef = ctx; });
        surfaceRef = memorySurface(pi);
        pi.on("agent_settled", () => {
          const r = settledResolvers.shift();
          r?.();
        });
      },
    }],
  });
  t.after(async () => {
    await f.close();
  });

  const provider = openaiCodexProvider();
  const model = provider.getModels().find(m => m.id === "gpt-6-astra")!;
  assert(model);

  function toolCallSSE(modelId: string, toolName: string, args: Record<string, unknown>, callId: string) {
    const item = {
      type: "function_call",
      id: "fc_" + callId,
      call_id: callId,
      name: toolName,
      arguments: JSON.stringify(args),
    };
    const events = [
      { type: "response.created", response: { id: "r_" + callId, model: modelId, status: "in_progress", output: [] } },
      { type: "response.output_item.added", output_index: 0, item },
      { type: "response.output_item.done", output_index: 0, item },
      { type: "response.completed", response: { id: "r_" + callId, model: modelId, status: "completed", output: [item], usage: { input_tokens: 150, output_tokens: 30, total_tokens: 180, input_tokens_details: { cached_tokens: 0 }, output_tokens_details: { reasoning_tokens: 0 } } } },
    ];
    return new Response(events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  }

  let sendCount = 0;
  let wireReadRevision = "";
  const transport: typeof fetch = async (resource, init) => {
    sendCount++;
    const request = new Request(resource, init);
    const bytes = Buffer.from(await request.arrayBuffer());
    const decoded = request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
    const body = JSON.parse(decoded.toString("utf8")) as Record<string, unknown>;
    bodies.push(body);

    if (sendCount === 1) {
      // Prompt 1, turn 1: Call nunc_memory_read
      return toolCallSSE(model.id, "nunc_memory_read", {}, "call-read-1");
    }
    if (sendCount === 2) {
      // Prompt 1, turn 2: Parse revision directly from real wire function_call_output for call-read-1
      const inputItems = Array.isArray(body.input) ? body.input as Array<Record<string, unknown>> : [];
      const readOutput = inputItems.find(item => item.type === "function_call_output" && item.call_id === "call-read-1");
      assert(readOutput && typeof readOutput.output === "string", "wire input[] must carry nunc_memory_read output");
      const parsedRead = JSON.parse(readOutput.output) as { revision?: string };
      assert(typeof parsedRead.revision === "string" && parsedRead.revision.length > 0, "wire-parsed nunc_memory_read must expose revision");
      wireReadRevision = parsedRead.revision;
      return toolCallSSE(model.id, "nunc_memory_patch", {
        expectedRevision: wireReadRevision,
        add: [{ key: "task-goal", text: "Verified joint Larva Nunc integration note" }],
      }, "call-patch-1");
    }
    if (sendCount === 3) {
      // Prompt 1, turn 3: Verify wire-parsed nunc_memory_patch output revision advanced
      const inputItems = Array.isArray(body.input) ? body.input as Array<Record<string, unknown>> : [];
      const patchOutput = inputItems.find(item => item.type === "function_call_output" && item.call_id === "call-patch-1");
      assert(patchOutput && typeof patchOutput.output === "string", "wire input[] must carry nunc_memory_patch output");
      const parsedPatch = JSON.parse(patchOutput.output) as { ok?: boolean; revision?: string };
      assert.equal(parsedPatch.ok, true);
      assert(typeof parsedPatch.revision === "string" && parsedPatch.revision !== wireReadRevision);
      return codexSSE(model.id, "Memory updated successfully.");
    }
    // Prompt 2 (turn 2): Return completion
    return codexSSE(model.id, "Second prompt completed.");
  };

  const credential = oauthFixture();
  await f.credentials.modify(model.provider, async () => credential);
  const bound = { apiKey: credential.access, fetch: transport, transport: "sse" as const, maxRetries: 0 as const };
  const nativeModel = (m: Model<any>): Model<"openai-codex-responses"> => ({ ...m, api: "openai-codex-responses" });
  const wrapped: Provider = {
    ...provider,
    stream: (m, context, options) => provider.stream(nativeModel(m), context, { ...options, ...bound } as Parameters<typeof provider.stream>[2]),
    streamSimple: (m, context, options) => provider.streamSimple(nativeModel(m), context, { ...options, ...bound }),
  };
  new ModelRegistry(f.modelRuntime).registerProvider(wrapped);
  await f.runtime.session.setModel(model);

  // Set persona via Larva
  await f.runtime.session.prompt("/larva-persona synth-codex-primary");

  // Step 1: Prompt 1 triggers tool loop (read -> patch -> done)
  const settled1 = withTimeout(new Promise<void>(resolve => settledResolvers.push(resolve)), 15000, "Turn 1 settle timeout");
  await f.runtime.session.prompt("Execute tool-driven memory update");
  await settled1;

  assert.equal(sendCount, 3);
  // Verify M was committed into session
  const memAfterTurn1 = surfaceRef.read(ctxRef);
  assert.equal(memAfterTurn1.memory.slots.length, 1);
  assert.equal(memAfterTurn1.memory.slots[0].text, "Verified joint Larva Nunc integration note");

  // Step 2: Prompt 2 sends with committed M
  const settled2 = withTimeout(new Promise<void>(resolve => settledResolvers.push(resolve)), 15000, "Turn 2 settle timeout");
  await f.runtime.session.prompt("Second prompt following memory commit");
  await settled2;

  assert.equal(sendCount, 4);

  // Assert wire payload of Prompt 2 (bodies[3])
  const wireBody2 = bodies[3]!;
  assert(wireBody2.input && Array.isArray(wireBody2.input));
  const wireMessages = wireBody2.input as Array<Record<string, unknown>>;

  const wireCarriers = wireMessages.filter(m => JSON.stringify(m).includes("Nunc working memory (session-local, reference only)") && JSON.stringify(m).includes("Verified joint Larva Nunc integration note"));
  assert.equal(wireCarriers.length, 1);

  // First message must NOT be a compactionSummary
  assert(!JSON.stringify(wireMessages[0]).includes("The conversation history before this point was compacted"));

  // Previous tools (nunc_memory_read and nunc_memory_patch) and their results must be preserved in wire messages
  assert(wireMessages.some(m => JSON.stringify(m).includes("nunc_memory_read")));
  assert(wireMessages.some(m => JSON.stringify(m).includes("nunc_memory_patch")));

  // Instructions in Codex input[] must include Larva persona instructions
  assert(wireInstructions(wireBody2).includes("synth-codex-primary"));

  // Check Nunc admission for Prompt 2: must reuse receipt!
  const main2 = admissions.filter(a => a.kind === "main" && a.outcome === "delegate").at(-1)!;
  assert(main2);
  assert.equal(main2.estimator, "pi-usage-backed");
  assert.equal(main2.estimateReason, "matching-receipt");
  assert(main2.receiptBreakdown?.currentMTokens! > 0);
  assert.equal(main2.receiptBreakdown?.retainedOldMMargin, true);
});

await t.test("real Pi/Larva/Nunc joint loop: persona switch/restore with grant/revoke/grant and adjacent/overlapping M writes, proving F/R/M shared snapshot and receipt invalidation/re-establishment", async t => {
  const admissions: AdmissionObservation[] = [];
  const bodies: Record<string, unknown>[] = [];
  const settledResolvers: Array<() => void> = [];
  let surfaceRef: any;
  let ctxRef: any;

  const f = await fixture({
    extensions: [larvaExtensionPath],
    flagValues: [
      ["larva-mode", "auto"],
      ["nunc-memory-tools", "true"],
    ],
    extras: [{
      name: "watch-admission",
      factory(pi) {
        pi.events.on("nunc:admission", val => admissions.push(val as AdmissionObservation));
        pi.on("session_start", (_event, ctx) => { ctxRef = ctx; });
        surfaceRef = memorySurface(pi);
        pi.on("agent_settled", () => {
          const r = settledResolvers.shift();
          r?.();
        });
      },
    }],
  });
  t.after(async () => {
    await f.close();
  });

  const provider = openaiCodexProvider();
  const model = provider.getModels().find(m => m.id === "gpt-6-astra")!;
  assert(model);

  let sendCount = 0;
  const transport: typeof fetch = async (resource, init) => {
    sendCount++;
    const request = new Request(resource, init);
    const bytes = Buffer.from(await request.arrayBuffer());
    const decoded = request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
    const body = JSON.parse(decoded.toString("utf8")) as Record<string, unknown>;
    bodies.push(body);
    return codexSSE(model.id, `Response ${sendCount}`);
  };

  const credential = oauthFixture();
  await f.credentials.modify(model.provider, async () => credential);
  const bound = { apiKey: credential.access, fetch: transport, transport: "sse" as const, maxRetries: 0 as const };
  const nativeModel = (m: Model<any>): Model<"openai-codex-responses"> => ({ ...m, api: "openai-codex-responses" });
  const wrapped: Provider = {
    ...provider,
    stream: (m, context, options) => provider.stream(nativeModel(m), context, { ...options, ...bound } as Parameters<typeof provider.stream>[2]),
    streamSimple: (m, context, options) => provider.streamSimple(nativeModel(m), context, { ...options, ...bound }),
  };
  new ModelRegistry(f.modelRuntime).registerProvider(wrapped);
  await f.runtime.session.setModel(model);

  // Initial persona: synth-codex-primary (can_spawn: true)
  await f.runtime.session.prompt("/larva-persona synth-codex-primary");

  // Step 1: Write M1 under primary persona
  const v0 = surfaceRef.read(ctxRef);
  const p1 = surfaceRef.patch(ctxRef, {
    expectedRevision: v0.revision,
    add: [{ key: "note1", text: "Primary persona note M1" }],
  });
  assert(p1.ok);

  // Turn 1: Prompt 1 sends with primary persona, granted larva_subagent, and M1
  const settled1 = withTimeout(new Promise<void>(resolve => settledResolvers.push(resolve)), 15000, "Turn 1 settle timeout");
  await f.runtime.session.prompt("Prompt 1 under primary");
  await settled1;

  assert.equal(sendCount, 1);
  const wire1 = bodies[0]!;
  assert(wireInstructions(wire1).includes("synth-codex-primary"));
  assert(wireToolNames(wire1).includes("larva_subagent"), "Turn 1 must grant larva_subagent");
  assert.equal((wire1.input as unknown[]).filter(item => JSON.stringify(item).includes("Primary persona note M1")).length, 1);

  // Turn 2: Follow-up prompt under same primary persona and same M1 -> reuses receipt 1!
  const settled2 = withTimeout(new Promise<void>(resolve => settledResolvers.push(resolve)), 15000, "Turn 2 settle timeout");
  await f.runtime.session.prompt("Prompt 2 under primary (expect receipt reuse)");
  await settled2;

  assert.equal(sendCount, 2);
  const adm2 = admissions.filter(a => a.kind === "main" && a.outcome === "delegate").at(-1)!;
  assert.equal(adm2.estimator, "pi-usage-backed");
  assert.equal(adm2.estimateReason, "matching-receipt");

  // Step 2: Persona switch to specialist (can_spawn: false -> revoke) AND overlapping M update to M2
  await f.runtime.session.prompt("/larva-persona synth-codex-specialist");
  const v1 = surfaceRef.read(ctxRef);
  const p2 = surfaceRef.patch(ctxRef, {
    expectedRevision: v1.revision,
    add: [{ key: "note2", text: "Specialist persona note M2" }],
  });
  assert(p2.ok);

  // Turn 3: Prompt 3 sends under specialist persona and M2
  const settled3 = withTimeout(new Promise<void>(resolve => settledResolvers.push(resolve)), 15000, "Turn 3 settle timeout");
  await f.runtime.session.prompt("Prompt 3 under specialist");
  await settled3;

  assert.equal(sendCount, 3);
  const wire3 = bodies[2]!;
  assert(wireInstructions(wire3).includes("synth-codex-specialist"));
  assert(!wireToolNames(wire3).includes("larva_subagent"), "Turn 3 must revoke larva_subagent");
  assert.equal((wire3.input as unknown[]).filter(item => JSON.stringify(item).includes("Specialist persona note M2")).length, 1);

  // Check Nunc admission for Prompt 3: systemPrompt changed, so cannot reuse receipt 2!
  const adm3 = admissions.filter(a => a.kind === "main" && a.outcome === "delegate").at(-1)!;
  assert.equal(adm3.estimateReason, "system-mismatch");
  assert.equal(adm3.estimator, "pi-heuristic");

  // Turn 4: Follow-up prompt under specialist persona with M2 -> reuses receipt 3!
  const settled4 = withTimeout(new Promise<void>(resolve => settledResolvers.push(resolve)), 15000, "Turn 4 settle timeout");
  await f.runtime.session.prompt("Prompt 4 under specialist (expect receipt reuse)");
  await settled4;

  assert.equal(sendCount, 4);
  const adm4 = admissions.filter(a => a.kind === "main" && a.outcome === "delegate").at(-1)!;
  assert.equal(adm4.estimator, "pi-usage-backed");
  assert.equal(adm4.estimateReason, "matching-receipt");

  // Step 3: Restore persona back to primary (can_spawn: true -> re-grant)
  await f.runtime.session.prompt("/larva-persona synth-codex-primary");

  // Turn 5: Prompt 5 sends under restored primary persona
  const settled5 = withTimeout(new Promise<void>(resolve => settledResolvers.push(resolve)), 15000, "Turn 5 settle timeout");
  await f.runtime.session.prompt("Prompt 5 under restored primary");
  await settled5;

  assert.equal(sendCount, 5);
  const wire5 = bodies[4]!;
  assert(wireInstructions(wire5).includes("synth-codex-primary"));
  assert(wireToolNames(wire5).includes("larva_subagent"), "Turn 5 must re-grant larva_subagent");
  assert.equal((wire5.input as unknown[]).filter(item => JSON.stringify(item).includes("Specialist persona note M2")).length, 1);

  // Reuses the earlier compatible receipt from Turn 2 (with deltaR covering Turns 3 and 4)!
  const adm5 = admissions.filter(a => a.kind === "main" && a.outcome === "delegate").at(-1)!;
  assert.equal(adm5.estimator, "pi-usage-backed");
  assert.equal(adm5.estimateReason, "matching-receipt");
  assert(adm5.anchorTrailingMessages! >= 2);
});

await t.test("real Pi/Larva/Nunc: idle M, compact engine-to-native-terminal exclusion, then reload reconstructs M and receipts", { timeout: 30000 }, async t => {
  const admissions: AdmissionObservation[] = [];
  const bodies: Record<string, unknown>[] = [];
  const settledResolvers: Array<() => void> = [];
  let piRef: ExtensionAPI | undefined;
  let surfaceRef: MemorySurface;
  let ctxRef: ExtensionContext;
  let inMaintenance = false;
  let nativeSaved = 0;
  let engineReturned = false;
  const beforeTerminal = Promise.withResolvers<void>();
  const releaseTerminal = Promise.withResolvers<void>();
  t.after(() => releaseTerminal.resolve());

  const f = await fixture({
    extensions: [larvaExtensionPath],
    flagValues: [
      ["larva-mode", "auto"],
      ["nunc-memory-tools", "true"],
    ],
    extras: [{
      name: "watch-admission",
      factory(pi) {
        piRef = pi;
        pi.events.on("nunc:admission", val => admissions.push(val as AdmissionObservation));
        pi.on("session_start", (_event, ctx) => { ctxRef = ctx; });
        surfaceRef = memorySurface(pi)!;
        pi.events.on("nunc:maintenance", (value: any) => { engineReturned = value.result.ok; });
        // This later public hook runs after Nunc returned the candidate, while Pi
        // still has not appended its compaction or emitted the terminal event.
        pi.on("session_before_compact", async () => {
          assert.equal(engineReturned, true);
          beforeTerminal.resolve();
          await withTimeout(releaseTerminal.promise, 15000, "release native terminal");
        });
        pi.on("session_compact", (event, ctx) => {
          assert(ctx.sessionManager.getEntries().some(e => e.id === event.compactionEntry.id));
          assert.equal(surfaceRef.read(ctx).status.occupied, false);
          nativeSaved++;
        });
        pi.on("agent_settled", () => {
          const r = settledResolvers.shift();
          r?.();
        });
      },
    }],
  });
  t.after(async () => {
    await f.close();
  });

  const provider = openaiCodexProvider();
  const model = provider.getModels().find(m => m.id === "gpt-6-astra")!;
  assert(model);

  let sendCount = 0;
  const transport: typeof fetch = async (resource, init) => {
    sendCount++;
    const request = new Request(resource, init);
    const bytes = Buffer.from(await request.arrayBuffer());
    const decoded = request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
    const body = JSON.parse(decoded.toString("utf8")) as Record<string, unknown>;
    bodies.push(body);
    return codexSSE(model.id, inMaintenance
      ? JSON.stringify({ add: [], remove: [], priority: ["s1"], required: [] })
      : `Turn response ${sendCount}`);
  };

  const credential = oauthFixture();
  await f.credentials.modify(model.provider, async () => credential);
  const bound = { apiKey: credential.access, fetch: transport, transport: "sse" as const, maxRetries: 0 as const };
  const nativeModel = (m: Model<any>): Model<"openai-codex-responses"> => ({ ...m, api: "openai-codex-responses" });
  const wrapped: Provider = {
    ...provider,
    stream: (m, context, options) => provider.stream(nativeModel(m), context, { ...options, ...bound } as Parameters<typeof provider.stream>[2]),
    streamSimple: (m, context, options) => provider.streamSimple(nativeModel(m), context, { ...options, ...bound }),
  };
  new ModelRegistry(f.modelRuntime).registerProvider(wrapped);
  await f.runtime.session.setModel(model);

  await f.runtime.session.prompt("/larva-persona synth-codex-primary");

  // Step 1: Commit initial M
  const v0 = surfaceRef!.read(ctxRef!);
  assert.equal(surfaceRef!.patch(ctxRef!, {
    expectedRevision: v0.revision,
    add: [{ key: "heartbeat-note", text: "Persistent note across idle and reload" }],
  }).ok, true);

  // Prompt 1 runs and finishes
  const settled1 = withTimeout(new Promise<void>(resolve => settledResolvers.push(resolve)), 15000, "Turn 1 settle timeout");
  await f.runtime.session.prompt("Prompt 1 establishing initial receipt");
  await settled1;

  assert.equal(sendCount, 1);

  // Step 2: Trigger idle callback with active M
  assert(piRef);
  const settledIdle = withTimeout(new Promise<void>(resolve => settledResolvers.push(resolve)), 15000, "Idle settle timeout");
  piRef.sendMessage({ customType: "idle-callback", content: "Background tick", display: true }, { triggerTurn: true, deliverAs: "steer" });
  await settledIdle;

  assert.equal(sendCount, 2);
  const idleBody = bodies[1]!;
  // Wire body instructions must have restored primary persona
  assert(wireInstructions(idleBody).includes("synth-codex-primary"));
  assert.equal((idleBody.input as unknown[]).filter(item => JSON.stringify(item).includes("Persistent note across idle and reload")).length, 1);

  // Step 3: Maintenance freeze mutual exclusion THROUGH terminal
  const patchTool = (f.runtime.session as any).getToolDefinition("nunc_memory_patch");
  assert(patchTool);

  inMaintenance = true;
  const compact = f.runtime.session.compact();
  await withTimeout(beforeTerminal.promise, 15000, "engine returned before native terminal");
  assert.equal(nativeSaved, 0);
  assert.equal(f.runtime.session.sessionManager.getEntries().filter(e => e.type === "compaction").length, 0);
  const curView = surfaceRef!.read(ctxRef!);
  assert.equal(curView.status.occupied, true);
  // Attempt tool patch while maintenance is active: MUST be rejected with "occupied"
  const occupiedRes = await patchTool.execute("call-occ-1", {
    expectedRevision: curView.revision,
    add: [{ key: "during-freeze", text: "Should be blocked" }],
  }, undefined, undefined, ctxRef!);

  assert(occupiedRes.isError);
  const occupiedData = JSON.parse(occupiedRes.content[0].text);
  assert.equal(occupiedData.ok, false);
  assert.equal(occupiedData.code, "occupied");

  const manualBlocked = surfaceRef!.replace(ctxRef!, curView.revision, "s1", "blocked manual edit");
  assert.equal(manualBlocked.ok, false);
  if (!manualBlocked.ok) assert.equal(manualBlocked.code, "occupied");
  releaseTerminal.resolve();
  await withTimeout(compact, 15000, "native compaction terminal");
  inMaintenance = false;
  assert.equal(nativeSaved, 1);
  assert.equal(surfaceRef!.read(ctxRef!).status.occupied, false);
  assert.equal(sendCount, 3);
  assert(admissions.some(a => a.kind === "maintenance" && a.outcome === "delegate" && a.payload));
  assert(!JSON.stringify(bodies[2]!.input).includes(renderMemory(curView.memory.slots)), "maintenance uses extraction sources, never the main carrier");

  // Patch now succeeds against the newly saved checkpoint revision.
  const successRes = await patchTool.execute("call-succ-1", {
    expectedRevision: surfaceRef!.read(ctxRef!).revision,
    add: [{ key: "after-freeze", text: "Successfully added after maintenance unlocked" }],
  }, undefined, undefined, ctxRef!);

  assert(!successRes.isError);
  const successData = JSON.parse(successRes.content[0].text);
  assert.equal(successData.ok, true);

  // Native maintenance invalidated receipts. Rebuild a new one, then perform
  // actual resource reload with active M (no reread/replay of session storage).
  await f.runtime.session.prompt("Prompt following maintenance unlock");
  assert.equal(admissions.filter(a => a.kind === "main").at(-1)!.estimator, "pi-heuristic");
  await f.runtime.session.prompt("Establish reuse before reload");
  assert.equal(admissions.filter(a => a.kind === "main").at(-1)!.estimator, "pi-usage-backed");
  const beforeReload = surfaceRef!.read(ctxRef!).memory;
  const memoryEntries = () => f.runtime.session.sessionManager.getEntries().filter(e => e.type === "compaction" || e.type === "custom" && e.customType === "nunc.memory");
  const entriesBeforeReload = memoryEntries();
  await f.runtime.session.reload();
  assert.deepEqual(surfaceRef!.read(ctxRef!).memory, beforeReload);
  assert.deepEqual(memoryEntries(), entriesBeforeReload);
  await f.runtime.session.prompt("First rebuilt request after reload");
  assert.equal(admissions.filter(a => a.kind === "main").at(-1)!.estimator, "pi-heuristic");
  assert(JSON.stringify(bodies.at(-1)).includes(beforeReload.slots[0]!.text));
  await f.runtime.session.prompt("Reuse rebuilt request after reload");
  const last = admissions.filter(a => a.kind === "main").at(-1)!;
  assert.equal(last.estimator, "pi-usage-backed");
  assert.equal(last.receiptBreakdown?.currentMTokens, memoryTokens(beforeReload.slots));
  assert.equal(sendCount, 7);
});

await t.test("mid-conversation SystemMessage.sections updates and late post-freeze tool narrowing on Codex", async t => {
  const admissions: AdmissionObservation[] = [];
  const bodies: Record<string, unknown>[] = [];
  let activeSection = "Section alpha initial";
  let narrowLateTool = false;

  const f = await fixture({
    extensions: [larvaExtensionPath],
    flagValues: [["larva-mode", "auto"]],
    extras: [{
      name: "sections-and-narrowing",
      factory(pi) {
        pi.events.on("nunc:admission", val => admissions.push(val as AdmissionObservation));
        pi.on("context", event => {
          const sectionMsg = {
            role: "system",
            content: "",
            sections: { task_focus: activeSection },
            timestamp: Date.now(),
          };
          const firstNonSystem = event.messages.findIndex(m => m.role !== "system");
          const updated = firstNonSystem === -1
            ? [...event.messages, sectionMsg]
            : [...event.messages.slice(0, firstNonSystem), sectionMsg, ...event.messages.slice(firstNonSystem)];
          return { messages: updated as typeof event.messages };
        });
        pi.on("before_provider_request", ({ payload }) => {
          if (!narrowLateTool || !payload || typeof payload !== "object") return;
          const record = payload as Record<string, unknown>;
          const nextTools = Array.isArray(record.tools)
            ? record.tools.filter((tool: any) => tool?.name !== "read")
            : undefined;
          const nextInput = Array.isArray(record.input)
            ? record.input.map((item: any) => (
              item && typeof item === "object" && (item.type === "additional_tools" || item.type === "tool_search_output") && Array.isArray(item.tools)
                ? { ...item, tools: item.tools.filter((tool: any) => tool?.name !== "read") }
                : item
            ))
            : undefined;
          return {
            ...record,
            ...(nextTools ? { tools: nextTools } : {}),
            ...(nextInput ? { input: nextInput } : {}),
          };
        });
      },
    }],
  });
  t.after(async () => {
    await f.close();
  });

  const provider = openaiCodexProvider();
  const model = provider.getModels().find(m => m.id === "gpt-6-astra")!;
  assert(model);

  const transport: typeof fetch = async (resource, init) => {
    const request = new Request(resource, init);
    const bytes = Buffer.from(await request.arrayBuffer());
    const decoded = request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
    const body = JSON.parse(decoded.toString("utf8")) as Record<string, unknown>;
    bodies.push(body);
    return codexSSE(model.id, "Section turn complete.");
  };

  const credential = oauthFixture();
  await f.credentials.modify(model.provider, async () => credential);
  const bound = { apiKey: credential.access, fetch: transport, transport: "sse" as const, maxRetries: 0 as const };
  const nativeModel = (m: Model<any>): Model<"openai-codex-responses"> => ({ ...m, api: "openai-codex-responses" });
  const wrapped: Provider = {
    ...provider,
    stream: (m, context, options) => provider.stream(nativeModel(m), context, { ...options, ...bound } as Parameters<typeof provider.stream>[2]),
    streamSimple: (m, context, options) => provider.streamSimple(nativeModel(m), context, { ...options, ...bound }),
  };
  new ModelRegistry(f.modelRuntime).registerProvider(wrapped);
  await f.runtime.session.setModel(model);

  await f.runtime.session.prompt("/larva-persona synth-codex-primary");

  await f.runtime.session.prompt("Turn 1 with initial section");
  assert.equal(bodies.length, 1);
  assert(wireInstructions(bodies[0]!).includes("Section alpha initial"));
  assert(wireInstructions(bodies[0]!).includes("synth-codex-primary"));

  activeSection = "Section beta updated";
  narrowLateTool = true;
  await f.runtime.session.prompt("Turn 2 with updated section and late tool narrowing");
  assert.equal(bodies.length, 2);
  const instr2 = wireInstructions(bodies[1]!);
  assert(instr2.includes("Section beta updated"));
  assert(!instr2.includes("Section alpha initial"));
  assert(instr2.includes("synth-codex-primary"));
  assert(!wireToolNames(bodies[1]!).includes("read"), "late post-freeze tool narrowing must remove read on the wire");

  const main2 = admissions.filter(a => a.kind === "main").at(-1)!;
  assert.equal(main2.outcome, "delegate");
});

await t.test("actual Larva default persona cannot keep an unauthorized model after native RPC startup restore", { timeout: 90000 }, async t => {
  const { StockFixture } = await import(join(repository, "scripts/stock-driver.mjs"));
  const f = await new StockFixture().setup({ timeoutMs: 80000, compaction: { enabled: false } });
  let host: NativeHost | undefined;
  t.after(async () => { if (host) await host.close(); await f.close(); });
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  const authorized: Model<Api> = { id: "nunc-native", name: "nunc-native", provider: "groq", api: "openai-completions", baseUrl: f.endpoint, reasoning: false, input: ["text", "image"], contextWindow: 60000, maxTokens: 20000, cost };
  const other: Model<Api> = { id: "nunc-small", name: "nunc-small", provider: "groq", api: "openai-completions", baseUrl: f.endpoint, reasoning: false, input: ["text"], contextWindow: 52000, maxTokens: 12000, cost };
  const input = await liveFixture();
  input.mode = "controlled";
  input.target.stateRoot = join(f.state, "nunc-live-larva-startup-model");
  input.models = [{ provider: authorized.provider, id: authorized.id, contextWindow: authorized.contextWindow, maxTokens: authorized.maxTokens, baseUrl: authorized.baseUrl }];
  input.resolvedModels = [authorized];
  input.overrides = [];
  input.effective = {
    source: "standalone-defaults", provider: authorized.provider, model: authorized.id, thinking: "off", transport: "sse",
    compaction: { enabled: false, reserveTokens: 36000, keepRecentTokens: 1 },
    settings: {},
  };
  const childLarvaHome = join(input.target.stateRoot, "home", ".larva");
  mkdirSync(join(childLarvaHome, "personas"), { recursive: true, mode: 0o700 });
  writeFileSync(join(childLarvaHome, "config.json"), JSON.stringify({
    default_persona: "synth-other",
    switch_mode: "auto",
    subagent: { root_session_spawn: "persona" },
  }), { mode: 0o600 });
  writeFileSync(join(childLarvaHome, "personas", "synth-other.md"), [
    "---",
    "description: Isolated default persona",
    "model: groq/nunc-small",
    "thinking: off",
    "can_spawn: true",
    "---",
    "Synthetic default persona with a non-authorized model.",
    "",
  ].join("\n"), { mode: 0o600 });
  const caseRoot = join(input.target.stateRoot, "c2");
  mkdirSync(join(caseRoot, "task", ".pi"), { recursive: true, mode: 0o700 });
  writeFileSync(join(caseRoot, "task", ".pi", "settings.json"), JSON.stringify({}), { mode: 0o600 });
  const probePath = join(caseRoot, "probe-startup-model.mjs");
  writeFileSync(probePath, `import { writeFileSync } from "node:fs";
import { join } from "node:path";
export default function (pi) {
  pi.on("session_start", (_event, ctx) => {
    writeFileSync(join(process.cwd(), "../probe-startup-model.json"), JSON.stringify(ctx.model ? { provider: ctx.model.provider, id: ctx.model.id } : null));
  });
}
`);
  host = await openHost({
    repository, input, selection: input.scenarios[0]!, caseRoot, modelTargets: [authorized], deadline: Date.now() + 70000,
    signal: t.signal, group: "native", testExtensions: [larvaExtensionPath, probePath],
    controlledModels: { providers: { groq: { baseUrl: f.endpoint, apiKey: "isolated-nunc-fixture", models: [{ ...authorized, provider: undefined, cost: undefined }, { ...other, provider: undefined, cost: undefined }] } } },
  });
  const state = await host.command("get_state") as { model?: { provider?: string; id?: string } };
  const applied = JSON.parse(readFileSync(join(caseRoot, "probe-startup-model.json"), "utf8")) as { provider?: string; id?: string } | null;
  assert.equal(applied?.provider, other.provider);
  assert.equal(applied?.id, other.id);
  assert.equal(state.model?.provider, authorized.provider);
  assert.equal(state.model?.id, authorized.id);
  assert.equal(host.model?.id, authorized.id);
  await host.prompt("Confirm the restored authorized model.");
  assert.equal(f.requests.length, 1);
  assert.equal(f.requests[0]?.payload?.model, authorized.id);
  await assert.rejects(host.setModel(other), (error: unknown) => error instanceof RunnerError && error.code === "MODEL");
  writeFileSync(join(f.dir, "larva-startup-model-proof.json"), JSON.stringify({
    defaultPersona: "synth-other", sessionStart: applied, getState: { provider: state.model?.provider, id: state.model?.id }, requestModel: f.requests[0]?.payload?.model,
  }, null, 2));
});
});

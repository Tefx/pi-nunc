import { test } from "node:test";
import assert from "node:assert/strict";
import { open, unlink, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { initTheme, ModelRegistry, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS, type TUI } from "@earendil-works/pi-tui";
import { fauxAssistantMessage, fauxProvider, type Model, type Provider } from "@earendil-works/pi-ai";
import { openaiCodexProvider } from "@earendil-works/pi-ai/providers/openai-codex";
import { answer, input } from "../engine/fixtures.js";
import { maintenanceCalibrationRecord } from "../../src/engine/calibration.js";
import { requestTokens, unknownUsage } from "../../src/engine/accounting.js";
import { engineConfig, setSessionModelOverride } from "../../src/pi/config.js";
import { MAINTENANCE_CALIBRATION_TYPE } from "../../src/pi/projection.js";
import type { AdmissionObservation } from "../../src/pi/admission.js";
import { memorySurface } from "../../src/pi/manual.js";
import { bindHostSettings } from "../../src/pi/index.js";
import { MANUAL_MEMORY_TYPE, project, sealDecisions } from "../../src/pi/projection.js";
import type { NuncOverlay } from "../../src/ui/overlay.js";
import { fixture, memoryPatch, responsesSSE } from "./fixtures.js";
import { oauthFixture } from "./oauth-fixture.js";

initTheme();
test("actual UI cleanup preserves user-selected M across response and cancellation outcomes", async t => {
  let ctx: ExtensionContext | undefined, api: ExtensionAPI | undefined;
  let responseObserved = Promise.withResolvers<unknown>();
  const usageEvents: unknown[] = [];
  const reports: string[] = [];
  const admissions: AdmissionObservation[] = [];
  const f = await fixture({ diskSettings: true, globalSettings: { nunc: { memoryTools: true } },
    extras: [{ name: "capture-ui-cleanup-update", factory(pi) {
      api = pi; pi.on("session_start", (_event, current) => { ctx = current; });
      pi.on("model_select", (_event, current) => { ctx = current; });
      pi.events.on("nunc:ui-cleanup-usage", value => { usageEvents.push(value); responseObserved.resolve(value); });
      pi.events.on("nunc:diagnostic", value => reports.push((value as { message: string }).message));
      pi.events.on("nunc:admission", value => admissions.push(value as AdmissionObservation));
    } }] });
  t.after(() => f.close());
  for (const updateMode of ["nonempty", "empty", "legacy", "calibrated", "errorMessage", "endTurn", "deferred", "responseModel", "toolCall", "invalid-json", "hung-cancel", "override-changed", "hung-timeout", "policy-cancel", "policy-timeout", "wire-omitted", "wire-narrowed", "configured-route", "configured-failure", "configured-invalid", "configured-clamp-explicit", "configured-clamp-inherited"] as const) await t.test(updateMode, { timeout: 5000 }, async t => {
  await f.runtime.newSession();
  assert(api);
  bindHostSettings(api.events, f.settings, { uiCleanupTimeoutMs: updateMode.endsWith("timeout") ? 200 : 60_000 });
  responseObserved = Promise.withResolvers<unknown>();
  const callsBefore = f.calls.length;
  const wireTest = updateMode === "wire-omitted" || updateMode === "wire-narrowed";
  const routed = updateMode.startsWith("configured-");
  const clamp = updateMode === "configured-clamp-explicit" || updateMode === "configured-clamp-inherited";
  const explicitClamp = updateMode === "configured-clamp-explicit";
  const extractionId = clamp ? "gemini-2.5-flash" : "extract";
  const extraction = routed ? fauxProvider({ provider: "acme", api: clamp ? "google-generative-ai" : "openai-completions",
    models: [{ id: extractionId, contextWindow: clamp ? 24000 : 48000, maxTokens: clamp ? 32768 : 4096,
      input: ["text", "image"], reasoning: true }] }) : undefined;
  if (extraction) {
    new ModelRegistry(f.modelRuntime).registerProvider(extraction.provider);
    if (clamp) f.runtime.session.setThinkingLevel("high");
    const suffix = clamp ? explicitClamp ? ":high" : "" : updateMode === "configured-invalid" ? ":fast" : ":low";
    await writeFile(f.configFile, JSON.stringify({ ...f.config, model: `acme/${extractionId}${suffix}` }));
    t.after(() => writeFile(f.configFile, JSON.stringify(f.config)));
  }
  const wireCaps: unknown[] = [];
  let cleanupResponse: string | undefined;
  if (wireTest) {
    const provider = openaiCodexProvider();
    const selected = provider.getModels().find(model => model.id === "gpt-6-astra");
    assert(selected && selected.compat?.supportsMaxOutputTokens !== false);
    await f.credentials.modify(selected.provider, async () => oauthFixture());
    await writeFile(f.configFile, JSON.stringify({ ...f.config, extraction: { outputTokens: 8192 } }));
    t.after(() => writeFile(f.configFile, JSON.stringify(f.config)));
    const fetch: typeof globalThis.fetch = async (resource, init) => {
      const request = new Request(resource, init);
      const bytes = Buffer.from(await request.arrayBuffer());
      const json = request.headers.get("content-encoding") === "zstd" ? zstdDecompressSync(bytes) : bytes;
      const body = JSON.parse(json.toString()) as Record<string, unknown>;
      if (cleanupResponse === undefined) return responsesSSE(selected.id, "Anchor established.");
      assert(json.toString().includes("Edited by user."));
      wireCaps.push(body.max_output_tokens);
      return responsesSSE(selected.id, cleanupResponse, { outputTokens: updateMode === "wire-omitted" ? 12000 : 4097 });
    };
    const wrapped: Provider = { ...provider,
      streamSimple: (model, context, options) => provider.streamSimple(model as Model<"openai-codex-responses">, context, { ...options, fetch }),
      stream: (model, context, options) => {
        const route = model as Model<"openai-codex-responses">;
        // Pi 1.4 omitted the cap without an opt-out flag on the catalog model.
        const serializerModel = updateMode === "wire-omitted" ? { ...route, compat: { ...route.compat, supportsMaxOutputTokens: false } } : route;
        return provider.stream(serializerModel, context, { ...options, fetch,
          onPayload: body => {
            if (updateMode === "wire-omitted") return options?.onPayload?.(body, route);
            assert(body !== null && typeof body === "object" && "max_output_tokens" in body);
            assert.equal(body.max_output_tokens, 8192);
            const narrowed = { ...body, max_output_tokens: 4096 };
            return Promise.resolve(options?.onPayload?.(narrowed, route)).then(authorized => authorized ?? narrowed);
          },
        } as Parameters<typeof provider.stream>[2]);
      },
    };
    new ModelRegistry(f.modelRuntime).registerProvider(wrapped);
    await f.runtime.session.setModel(selected);
  }
  assert(ctx && api);
  const surface = memorySurface(api)!;
  const created = surface.patch(ctx, { expectedRevision: surface.read(ctx).revision,
    add: [{ key: "task", text: "User-selected task note." }] });
  assert(created.ok, JSON.stringify(created));
  const slot = created.memory.slots[0]!;
  f.respond(() => fauxAssistantMessage("Anchor established."));
  await f.runtime.session.prompt("Send memory before tool cleanup");
  const manager = f.runtime.session.sessionManager;
  const toolBodies: [string, string][] = [["eligible", "Eligible original evidence. ".repeat(50)],
    ...(routed ? [["short", "S".repeat(256)] as [string, string]] : []), ["media", "Media evidence"], ["newest", "Newest complete evidence. ".repeat(40)]];
  let shortId: string | undefined;
  for (const [id, body] of toolBodies) {
    manager.appendMessage({ ...answer({}, f.faux.getModel()), stopReason: "toolUse",
      content: [{ type: "toolCall", id, name: "read", arguments: { path: id } }] });
    const entryId = manager.appendMessage({ role: "toolResult", toolCallId: id, toolName: "read", isError: false,
      content: id === "media" ? [{ type: "text", text: body }, { type: "image", data: "aW1hZ2U=", mimeType: "image/png" }] : [{ type: "text", text: body }], timestamp: 2 });
    if (id === "short") shortId = entryId;
  }
  f.runtime.session.agent.state.messages = manager.buildSessionContext().messages;
  if (updateMode === "calibrated") {
    manager.appendMessage({ ...answer({}, f.faux.getModel()), stopReason: "toolUse",
      content: [{ type: "toolCall", id: "prior", name: "read", arguments: {} }] });
    const priorId = manager.appendMessage({ role: "toolResult", toolCallId: "prior", toolName: "read", isError: false,
      content: [{ type: "text", text: "Earlier preserved raw source. ".repeat(100) }], timestamp: 2 });
    // A confirmed native memory record can carry an earlier approved reduction.
    const raw = project(manager.buildContextEntries());
    const bodyLength = "Earlier preserved raw source. ".repeat(100).length;
    const prior = [{ entryId: priorId, messageIndex: 0, toolCallId: "prior", toolName: "read", kind: "semantic" as const,
      action: "replace" as const, text: "Prior summary", originalLength: bodyLength, cleanedLength: 13, netSavings: bodyLength - 13 }];
    api.appendEntry(MANUAL_MEMORY_TYPE, { nunc: created.memory, toolResultCleanup: sealDecisions(raw.active, prior) });
    const config = engineConfig(f.config, ctx.model!, f.settings.getCompactionSettings());
    config.toolResultCleanup = true;
    const snapshot = { ...await input(), model: ctx.model!, config, memory: created.memory, active: raw.active, priorCleanup: prior };
    const record = maintenanceCalibrationRecord(snapshot, { ok: false, code: "RESPONSE", message: "Earlier measured request",
      observations: { requests: 1, elapsedMs: 1, usage: unknownUsage(), accounting: null, omissions: [], droppedSlotIds: [],
        maintenanceCalibration: { sourceEntryIds: raw.active.map(entry => entry.entryId), estimatedInputTokens: 1, actualInputTokens: 3001, undercountTokens: 3000 } } });
    assert(record);
    api.appendEntry(MAINTENANCE_CALIBRATION_TYPE, record);
    f.runtime.session.agent.state.messages = manager.buildSessionContext().messages;
  }
  const resultEntry = project(manager.buildContextEntries()).active.find(entry => entry.messages[0]?.role === "toolResult")!;
  if (updateMode === "empty") {
    const read = f.runtime.session.getToolDefinition("nunc_memory_read");
    assert(read);
    const result = await read.execute("read-cleanup", {}, undefined, undefined, { ...ctx, tools: [], executeTool: async () => { throw new Error("Memory read must not execute a nested tool"); } });
    const view = result.details as { cleanupCandidates: { entryId: string }[] };
    assert.deepEqual(view.cleanupCandidates.map(ref => ref.entryId), [resultEntry.entryId], "read advertises only pure-text semantic candidates, excluding media and newest tool evidence");
  }
  const policyPending = updateMode === "policy-cancel" || updateMode === "policy-timeout";
  const policy = join(f.dir, `${updateMode}.fifo`);
  if (policyPending) {
    execFileSync("mkfifo", [policy]);
    await writeFile(f.configFile, JSON.stringify({ ...f.config, policyFile: policy }));
  }
  const proposalText = `${slot.text} Edited by user.`;
  const patch = JSON.stringify({ add: [], remove: [], priority: [slot.id], required: [],
    ...(updateMode === "legacy" ? {} : { update: updateMode === "nonempty" ? [{ id: slot.id, text: "Unauthorized model revision." }] : [] }),
    toolResultEdits: [{ entryId: resultEntry.entryId, messageIndex: 0, action: "omit", memoryRefs: [slot.id] },
      ...(shortId ? [{ entryId: shortId, messageIndex: 0, action: "omit", memoryRefs: [slot.id] }] : [])] });
  if (wireTest) cleanupResponse = patch;
  extraction?.setResponses([(request, options) => {
    if (clamp) {
      assert(options?.maxTokens && options.maxTokens >= 8192 && options.maxTokens < 24576);
      assert.partialDeepStrictEqual(options, { thinking: { enabled: true, budgetTokens: options.maxTokens - 1024 } });
    } else {
      assert(options && "reasoningEffort" in options);
      assert.equal(options.reasoningEffort, "low");
    }
    assert.match(JSON.stringify(request.messages), /Edited by user/);
    const advertised = request.messages.flatMap(message => message.role === "user" && Array.isArray(message.content) ? message.content : [])
      .find(block => block.type === "text" && block.text.startsWith('{"cleanupCandidates":'));
    assert(advertised?.type === "text");
    assert.deepEqual(JSON.parse(advertised.text).cleanupCandidates.map((ref: { entryId: string }) => ref.entryId), [resultEntry.entryId]);
    return updateMode === "configured-failure" ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "Extraction transport refused" }) : fauxAssistantMessage(patch);
  }]);
  const cleanupStarted = Promise.withResolvers<void>();
  const releaseCleanup = Promise.withResolvers<void>();
  t.after(() => releaseCleanup.resolve());
  f.respond(async context => {
    cleanupStarted.resolve();
    if (updateMode === "hung-cancel" || updateMode === "hung-timeout" || updateMode === "override-changed") await releaseCleanup.promise;
    assert(JSON.stringify(context.messages).includes(proposalText), "cleanup model must receive the user's proposed M");
    const response = fauxAssistantMessage(patch);
    if (updateMode === "invalid-json") response.content = [{ type: "text", text: '{"secret":"PRIVATE_RESPONSE_SNIPPET", broken' }];
    if (updateMode === "errorMessage") response.errorMessage = "Provider reported failure";
    if (updateMode === "endTurn") Object.assign(response, { endTurn: false });
    if (updateMode === "deferred") Object.assign(response, { deferred: true });
    if (updateMode === "responseModel") Object.assign(response, { responseModel: "different-model" });
    if (updateMode === "toolCall") response.content.push({ type: "toolCall", id: "unexpected", name: "read", arguments: {} });
    return response;
  });
  const ready = Promise.withResolvers<NuncOverlay>(), done = Promise.withResolvers<unknown>();
  const saveSettled = Promise.withResolvers<void>();
  let watchSave = false;
  let currentOverlay: NuncOverlay | undefined;
  t.after(() => done.resolve(null));
  const tuiCtx: ExtensionContext = { ...ctx, mode: "tui", hasUI: true, ui: { ...ctx.ui,
    custom: async (factory: any) => {
      const overlay = factory({ requestRender() {
        if (watchSave && currentOverlay?.layerName === "browse") saveSettled.resolve();
      }, terminal: { rows: 40, columns: 120 } } as TUI,
        ctx!.ui.theme, new KeybindingsManager(TUI_KEYBINDINGS), (value: unknown) => done.resolve(value)) as NuncOverlay;
      currentOverlay = overlay;
      ready.resolve(overlay);
      return await done.promise as any;
    },
  } };
  const shortcut = f.runtime.services.resourceLoader.getExtensions().extensions.map(extension => extension.shortcuts.get("f7")).find(value => value !== undefined);
  assert(shortcut);
  const opened = shortcut.handler(tuiCtx);
  const overlay = await ready.promise;
  t.after(() => overlay.dispose());
  overlay.handleInput("\r");
  overlay.handleInput(" Edited by user.");
  assert.equal(overlay.draftText(), proposalText);
  const usageBeforeSave = usageEvents.length;
  const admissionsBeforeSave = admissions.length;
  watchSave = true;
  overlay.handleInput("\r");
  if (policyPending) {
    // The writer opens only after the actual policy reader arrives. Withhold
    // bytes and EOF until cancellation/timeout has settled the save.
    const deadline = performance.now() + 1_000;
    const writer = await (async () => {
      for (;;) {
        try { return await open(policy, constants.O_WRONLY | constants.O_NONBLOCK); }
        catch (error) {
          if (!(error instanceof Error) || !("code" in error) || error.code !== "ENXIO") throw error;
          if (performance.now() >= deadline) {
            // Unlink while holding both ends so a reader racing this deadline
            // cannot leave an uninterruptible open behind after test cleanup.
            const drain = await open(policy, constants.O_RDWR | constants.O_NONBLOCK);
            try { await unlink(policy); } finally { await drain.close(); }
            assert.fail("Policy reader did not open its FIFO");
          }
          await delay(10);
        }
      }
    })();
    try {
      assert.equal(overlay.layerName, "saving");
      assert.equal(f.calls.length - callsBefore, 1, "policy reading precedes cleanup transport");
      if (updateMode === "policy-cancel") {
        overlay.handleInput("\x1b");
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(overlay.layerName, "edit");
        assert.equal(overlay.draftText(), proposalText);
        assert.equal(surface.read(ctx).memory.slots[0]?.text, slot.text);
        await writeFile(f.configFile, JSON.stringify(f.config));
        f.respond(memoryPatch);
        await f.runtime.session.prompt("/nunc compact-for nunc-pi-fixture/small");
        assert.equal(f.calls.length - callsBefore, 2, "cancellation releases uiRunning before the policy reader reaches EOF");
        assert.equal(f.events.at(-1)?.result.ok, true);
      } else {
        await saveSettled.promise;
        assert.equal(overlay.layerName, "browse");
        assert.equal(surface.read(ctx).memory.slots[0]?.text, proposalText);
        assert.match(overlay.render(120).join("\n"), /Cleanup did not complete/);
        assert.equal(f.calls.length - callsBefore, 1, "policy timeout saves M without cleanup transport");
      }
      assert.equal(project(manager.buildContextEntries()).cleanup.length, 0);
    } finally {
      await writer.close();
      await writeFile(f.configFile, JSON.stringify(f.config));
    }
    overlay.dispose(); done.resolve(null); await opened;
    return;
  }
  if (updateMode === "hung-cancel") {
    await cleanupStarted.promise;
    assert.equal(overlay.layerName, "saving");
    await f.runtime.session.prompt("/nunc model session:low");
    assert.equal(reports.at(-1), "Wait for active maintenance or cleanup to finish before switching Nunc model");
    assert.equal(overlay.layerName, "saving");
    overlay.handleInput("\x1b");
    // Settlement must precede the provider's completion: cancellation cannot
    // rely on an SDK stream honoring the abort signal.
    await responseObserved.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(overlay.layerName, "edit");
    assert.equal(surface.read(ctx).memory.slots[0]?.text, slot.text);
    assert.equal(overlay.draftText(), proposalText);
    releaseCleanup.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(surface.read(ctx).memory.slots[0]?.text, slot.text);
    overlay.dispose(); done.resolve(null); await opened;
    return;
  }
  if (updateMode === "override-changed") {
    await cleanupStarted.promise;
    const before = manager.getEntries();
    setSessionModelOverride(tuiCtx.sessionManager, tuiCtx.sessionManager.getSessionId(), "session");
    releaseCleanup.resolve();
    await responseObserved.promise;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(overlay.layerName, "edit");
    assert.equal(overlay.draftText(), proposalText);
    assert.match(overlay.render(120).join("\n"), /draft was not committed/);
    assert.deepEqual(manager.getEntries(), before);
    overlay.dispose(); done.resolve(null); await opened;
    return;
  }
  const usage = updateMode === "configured-invalid" || explicitClamp ? undefined : await responseObserved.promise;
  await saveSettled.promise;
  assert.equal(overlay.layerName, "browse");
  if (updateMode === "hung-timeout") {
    releaseCleanup.resolve();
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(surface.read(ctx).memory.slots[0]?.text, proposalText);
  const validCleanup = updateMode === "empty" || updateMode === "legacy" || updateMode === "calibrated" || updateMode === "wire-omitted" || updateMode === "configured-route" || updateMode === "configured-clamp-inherited";
  const savedCleanup = project(manager.buildContextEntries()).cleanup;
  assert.equal(savedCleanup.length, updateMode === "calibrated" ? 2 : validCleanup ? 1 : 0);
  if (routed) {
    assert.equal(f.calls.length - callsBefore, 1, "only the main anchor runs on Role A");
    assert.equal(extraction?.state.callCount, updateMode === "configured-invalid" || explicitClamp ? 0 : 1);
    if (updateMode === "configured-invalid") assert.match(overlay.render(120).join("\n"), /Cleanup skipped .*Invalid thinking level "fast"/);
    else if (explicitClamp) {
      assert.equal(usageEvents.length, usageBeforeSave, "a preflight rejection is not an attempted call with unknown usage");
      assert.equal(admissions.length, admissionsBeforeSave, "preflight rejection never reaches admission");
      const warning = overlay.render(120).join("\n");
      assert.match(warning, /CONFIG: Google thinkingBudget/);
      const cap = Number(/maxOutputTokens \((\d+)\)/.exec(warning)?.[1]);
      assert(cap >= 8192 && cap < 24576, `expected an incompatible resolved cap, got ${cap}`);
    } else {
      assert.partialDeepStrictEqual(usage, { status: "response", model: { provider: "acme", id: extractionId } });
      if (clamp) assert.partialDeepStrictEqual(usage, { outputDesiredTokens: 32768, outputLimitedBy: "window" });
    }
    if (updateMode === "configured-route") {
      assert.deepEqual(savedCleanup.map(row => row.entryId), [resultEntry.entryId], "the reply cannot omit the unadvertised short source");
      overlay.handleInput("\t");
      assert.equal(overlay.tabName, "context");
      const preview = overlay.render(120).join("\n");
      assert.match(preview, /Main session model: nunc-pi-fixture\/large/);
      assert.match(preview, /Maintenance execution model: acme\/extract/);
      assert.match(preview, /Maintenance thinking: low.*configured low/);
    }
  }
  if (updateMode === "calibrated") {
    const observation = admissions.findLast(row => row.kind === "maintenance" && row.outcome === "delegate");
    assert(observation);
    assert.equal(observation.inputTokens! - requestTokens({ messages: f.calls.at(-1)!.messages }), 3000,
      "UI cleanup matches calibration against raw source while sending already-cleaned extraction text");
    assert(!JSON.stringify(f.calls.at(-1)!.messages).includes("Earlier preserved raw source."));
  }
  if (!validCleanup && updateMode !== "configured-invalid") {
    assert.match(overlay.render(120).join("\n"), /Cleanup (?:did not complete|response changed frozen memory)/);
    assert(JSON.stringify(project(manager.buildContextEntries()).active).includes("Eligible original evidence."));
  }
  if (wireTest) {
    const narrowed = updateMode === "wire-narrowed";
    assert.deepEqual(wireCaps, [narrowed ? 4096 : undefined], "one serialized cleanup request, no retry");
    assert.partialDeepStrictEqual(usage, { status: "response", outputReserveTokens: 8192,
      outputCapTokens: narrowed ? 4096 : null, usage: { output: narrowed ? 4097 : 12000 } });
    if (narrowed) assert.match(overlay.render(120).join("\n"), /CAPACITY/);
  } else if (!routed) assert.equal(f.calls.length - callsBefore, 2, "one anchor request and one cleanup request, no retry");
  overlay.dispose(); done.resolve(null); await opened;
  });
});

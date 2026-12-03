import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { CombinedAutocompleteProvider, Editor, KeybindingsManager, TUI_KEYBINDINGS, type TUI } from "@earendil-works/pi-tui";
import { createContextSurface } from "../../src/pi/context.js";
import { engineConfig, resolveExtractionSelection } from "../../src/pi/config.js";
import { NuncOverlay } from "../../src/ui/overlay.js";
import { memoryPatch, preparedSurface } from "./fixtures.js";
import { emptyMemory, renderMemory } from "../../src/engine/memory.js";

test("short F7 Context viewport can scroll from the main model to the extraction error", async t => {
  initTheme();
  const h = await preparedSurface(t);
  const ctx = h.ctx();
  const context = createContextSurface({ pi: h.pi(), memory: h.memory(), fixed: () => ({ systemPrompt: "", tools: [] }),
    config: (_ctx, model) => engineConfig({}, model, { reserveTokens: 36000, keepRecentTokens: 1 }),
    extraction: current => resolveExtractionSelection({ model: "acme/missing" }, current) });
  const overlay = new NuncOverlay({ ctx, context, memory: h.memory(), theme: ctx.ui.theme,
    keybindings: new KeybindingsManager(TUI_KEYBINDINGS), done() {},
    tui: { terminal: { rows: 12, columns: 40 }, requestRender() {} } as TUI });
  t.after(() => overlay.dispose());
  overlay.handleInput("\t");
  let transcript = "";
  for (let page = 0; page < 12; page++) {
    transcript += overlay.render(40).join("\n").replace(/\x1b\[[0-9;]*m/g, "") + "\n";
    overlay.handleInput("\x1b[6~");
  }
  assert.match(transcript, /Warning · Current warning:/);
  assert.match(transcript, /Main session model:/);
  assert.match(transcript, /Extraction unavailable: Unknown/);
  assert.match(transcript, /acme\/missing/);
});

test("confirmed F7 edit clears a command failure without clearing active capacity advice", { timeout: 5000 }, async t => {
  initTheme();
  const { f, ctx, memory } = await preparedSurface(t, { config: { budget: { extraExtractionInputTokens: 28000 } } });
  let status: string | undefined;
  const opened = Promise.withResolvers<NuncOverlay>();
  const saved = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<unknown>();
  t.after(() => closed.resolve(null));
  const session = f.runtime.session;
  await session.bindExtensions({ mode: "tui", uiContext: { ...ctx().ui, notify() {},
    setStatus(_key, text) { status = text?.replace(/\x1b\[[0-9;]*m/g, ""); },
    custom: async factory => {
      const component = factory({ terminal: { rows: 40, columns: 100 }, requestRender() {
        if (status === "🧠 !1·cap") saved.resolve();
      } } as TUI, ctx().ui.theme, new KeybindingsManager(TUI_KEYBINDINGS) as Parameters<typeof factory>[2], closed.resolve);
      assert(component instanceof Object && "handleInput" in component);
      opened.resolve(component as NuncOverlay);
      return await closed.promise as never;
    },
  } });
  const manager = session.sessionManager;
  for (let i = 0; i < 3; i++) manager.appendMessage({ role: "user", content: `Work unit ${i} ${"x".repeat(3000)}`, timestamp: i });
  session.agent.state.messages = manager.buildSessionContext().messages;
  f.respond(memoryPatch);
  await session.compact();
  assert.equal(status, "🧠 !1·cap");
  await session.prompt("/nunc invalid");
  assert.equal(status, "🧠 !1");
  const shortcut = f.runtime.services.resourceLoader.getExtensions().extensions.map(extension => extension.shortcuts.get("f7")).find(Boolean);
  assert(shortcut);
  const opening = shortcut.handler(ctx());
  const overlay = await opened.promise;
  t.after(() => overlay.dispose());
  overlay.handleInput("\r");
  overlay.handleInput(" Edited in F7.");
  overlay.handleInput("\r");
  await saved.promise;
  assert.equal(overlay.layerName, "browse");
  assert.match(memory().read(ctx()).memory.slots[0]!.text, /Edited in F7/);
  assert.equal(status, "🧠 !1·cap");
  overlay.handleInput("\x1b");
  await opening;
  assert.equal(status, "🧠 !1·cap");
  assert.equal(f.faux.state.callCount, 1, "this edit has no eligible tool cleanup request");
});

test("F7 shows Unavailable on a corrupt checkpoint refresh and recovers on a valid checkpoint", { timeout: 5000 }, async t => {
  initTheme();
  const { f, ctx } = await preparedSurface(t);
  const session = f.runtime.session;
  const manager = session.sessionManager;
  const opened = Promise.withResolvers<NuncOverlay>();
  const closed = Promise.withResolvers<null>();
  t.after(() => closed.resolve(null));
  const plain = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");
  let footer: string | undefined;
  await session.bindExtensions({ mode: "tui", uiContext: { ...ctx().ui, notify() {},
    setStatus(_key, text) { footer = text === undefined ? undefined : plain(text); },
    custom: async factory => {
      const overlay = factory({ terminal: { rows: 12, columns: 90 }, requestRender() {} } as TUI,
        ctx().ui.theme, new KeybindingsManager(TUI_KEYBINDINGS) as Parameters<typeof factory>[2], () => closed.resolve(null));
      assert("handleInput" in overlay);
      opened.resolve(overlay as NuncOverlay);
      return await closed.promise as never;
    },
  } });
  const shortcut = f.runtime.services.resourceLoader.getExtensions().extensions.map(extension => extension.shortcuts.get("f7")).find(Boolean);
  assert(shortcut);
  const opening = shortcut.handler(ctx());
  try {
    const overlay = await opened.promise;
    const frame = () => plain(overlay.render(81).join("\n"));
    assert.match(frame(), /Ready · Current warning: none/);
    const { kept } = f.seed("corrupt checkpoint");
    manager.appendCompaction(renderMemory([]), kept, 1000, { nunc: { ...emptyMemory(), version: 99 } });
    await session.setModel(f.faux.getModel("small")!);
    assert.equal(footer, "🧠 ×");
    assert.match(frame(), /Unavailable · Current warning: none/);
    assert.match(frame(), /Invalid memory snapshot/);
    manager.appendCompaction(renderMemory([]), kept, 1000, { nunc: emptyMemory() });
    await session.setModel(f.faux.getModel("large")!);
    assert.equal(footer, "🧠 0");
    assert.match(frame(), /Ready · Current warning: none/);
    assert.doesNotMatch(frame(), /Invalid memory snapshot/);
  } finally { closed.resolve(null); await opening; }
});

test("Pi 1.7 editor shows the below-trigger cue at 64 columns and Tab accepts it", { timeout: 5000 }, async t => {
  const selector = "nunc-pi-fixture/small";
  const { f, ctx } = await preparedSurface(t, { config: { models: [selector], budget: { extraExtractionInputTokens: 15000 } } });
  const command = f.runtime.services.resourceLoader.getExtensions().extensions.map(extension => extension.commands.get("nunc")).find(Boolean);
  assert(command?.getArgumentCompletions);
  const menu = Promise.withResolvers<void>();
  const plain = (text: string) => text;
  const editor = new Editor({ terminal: { rows: 24, columns: 64 }, requestRender() {
    if (editor.isShowingAutocomplete()) menu.resolve();
  } } as TUI, { borderColor: plain, selectList: { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain } });
  editor.onSubmit = () => assert.fail("Tab must not submit the command");
  editor.setAutocompleteProvider(new CombinedAutocompleteProvider([{ name: "nunc", getArgumentCompletions: command.getArgumentCompletions }], ctx().cwd));
  for (const key of "/nunc model ") editor.handleInput(key);
  await menu.promise;
  assert.match(editor.render(64).join("\n"), /below trigger · /);
  editor.handleInput("\t");
  assert.equal(editor.getText().trimEnd(), `/nunc model ${selector}`);
  assert.equal(editor.isShowingAutocomplete(), false);
});

test("stock TUI: F7 overlay, /nunc details, diagnostics, editing, and in-flight requests", { timeout: 120000 }, () => {
  const root = fileURLToPath(new URL("../../../", import.meta.url));
  const result = spawnSync(process.execPath, ["scripts/observe-ui.mjs"], {
    cwd: root, encoding: "utf8", timeout: 110000, maxBuffer: 8_000_000,
    env: { PATH: "/usr/bin:/bin:/opt/homebrew/bin", PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1", PI_TELEMETRY: "0" },
  });
  assert.equal(result.status, 0, result.stdout + result.stderr + String(result.error ?? ""));
  const report = JSON.parse(result.stdout);
  assert.equal(report.cleanup, "removed");
  assert.equal(Object.hasOwn(report, "evidence"), false);
  assert.equal(Object.hasOwn(report, "dir"), false);
  const stock = join(root, ".scratch/stock");
  assert.deepEqual(existsSync(stock) ? readdirSync(stock).filter(name => name.startsWith(`nunc-stock-${result.pid}-`)) : [], []);
  assert.equal(report.status, "PASS");
  assert.equal(report.footer, true);
  assert.equal(report.overlay, true);
  assert.deepEqual(report.commands, ["model override", "model inspection while busy", "details", "status-unknown", "unknown"]);
  assert.equal(report.contextShowsOverride, true);
  assert.equal(report.diagnosticsNav, true);
  assert.equal(report.savedManual, true);
  assert.equal(report.inflightPreserved, true);
  assert.equal(report.projectionResponsive, true);
  assert(report.projectionMessages >= 700);
  assert(report.projectionMs < 1000);
  assert(report.keyboardMs < 1500);
  console.log(JSON.stringify({ observed: report.status, cleanup: report.cleanup, projectionMs: report.projectionMs, keyboardMs: report.keyboardMs, keyboardSentDuringProjection: report.keyboardSentDuringProjection, unproven: report.unproven }));
});

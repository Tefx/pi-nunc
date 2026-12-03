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
import { commandCompletions } from "../../src/ui/status.js";
import { preparedSurface } from "./fixtures.js";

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

test("Pi 1.7 editor shows the below-trigger cue at 64 columns and Tab accepts it", { timeout: 5000 }, async t => {
  const { f, ctx } = await preparedSurface(t);
  const small = f.faux.getModel("small");
  assert(small);
  const candidate = { ...small, name: "Model with a long display name that the selector cannot show in full" };
  const selector = `${candidate.provider}/${candidate.id}`;
  const menu = Promise.withResolvers<void>();
  const plain = (text: string) => text;
  const editor = new Editor({ terminal: { rows: 24, columns: 64 }, requestRender() {
    if (editor.isShowingAutocomplete()) menu.resolve();
  } } as TUI, { borderColor: plain, selectList: { selectedPrefix: plain, selectedText: plain, description: plain, scrollInfo: plain, noMatch: plain } });
  editor.onSubmit = () => assert.fail("Tab must not submit the command");
  editor.setAutocompleteProvider(new CombinedAutocompleteProvider([{ name: "nunc", getArgumentCompletions: prefix =>
    commandCompletions(prefix, [candidate], { ctx: ctx(), config: { models: [selector] }, staticTriggerBaseline: 55000 }),
  }], ctx().cwd));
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

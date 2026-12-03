import type { ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import {
  CURSOR_MARKER,
  Editor,
  Input,
  Key,
  KeybindingsManager,
  Markdown,
  SelectList,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type Focusable,
  type Keybinding,
  type MarkdownTheme,
  type SelectItem,
  type SelectListTheme,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { ContextHealth, ContextSurface, ContextView } from "../pi/context.js";
import { unknownBudget } from "../pi/context.js";
import type { MemorySurface, MemoryView } from "../pi/manual.js";
import type { Memory, ToolResultRef } from "../engine/index.js";
import { memoryTokens } from "../engine/accounting.js";
import { revisionApplies } from "../pi/projection.js";
import { formatSlotProvenance, buildContextNodes, CONTEXT_ROOT_IDS, type CtxNode } from "./context-tree.js";
import { UNLOAD_LIMIT, firstLine, thousands, type DiagnosticNote } from "./status.js";

export type OverlayTab = "slots" | "context";
type EditSession = { editor: Editor; basis: { revision: string; slotId: string }; cleanText: string; currentUntrimmed: string; previousUntrimmed: string };
type RestingModal = { kind: "browse" } | { kind: "edit"; edit: EditSession };
type Modal = RestingModal
  | { kind: "confirm-delete"; revision: string; slotId: string }
  | { kind: "confirm-discard"; edit: EditSession }
  | { kind: "saving"; controller: AbortController; source: RestingModal };
type Layer = Modal["kind"];

interface PreparedSave {
  edits?: unknown;
  semanticCandidateScope?: ToolResultRef[];
  warning?: string;
  stale?: boolean;
}

export interface OverlayHost {
  tui: TUI;
  theme: Theme;
  keybindings: KeybindingsManager;
  ctx: ExtensionContext;
  memory: MemorySurface;
  context: ContextSurface;
  diagnostics?: () => { notes: readonly DiagnosticNote[]; warning?: string };
  done: () => void;
  onFailure?: (message: string) => void;
  onSuccess?: (view: MemoryView) => void;
  onWarning?: (message: string, view: MemoryView) => void;
  prepareSave?: (ctx: ExtensionContext, proposal: Memory, signal: AbortSignal) => Promise<PreparedSave>;
}

const ANSI_RESET = "\x1b[0m";
const ANSI_SGR_RE = /\x1b\[([0-9;:]*)m/g;
// Preserve styling and line layout, but never let source text control the terminal.
function previewText(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").replace(/\x1b\[[0-9;:]*m|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, control =>
    control.length > 1 ? control : control === "\x1b" ? "␛" : "�");
}

function windowEditorLines(lines: string[], budget: number): string[] {
  if (lines.length <= budget) return lines;
  const cursorIndex = lines.findIndex(line => line.includes(CURSOR_MARKER));
  const target = cursorIndex >= 0 ? cursorIndex : lines.length - 1;
  let start = Math.max(0, target - Math.floor(budget / 2));
  if (start + budget > lines.length) {
    start = Math.max(0, lines.length - budget);
  }
  return lines.slice(start, start + budget);
}

function makeMarkdownTheme(t: Theme): MarkdownTheme {
  return {
    heading: text => t.fg("mdHeading", text),
    link: text => t.fg("mdLink", text),
    linkUrl: text => t.fg("mdLinkUrl", text),
    code: text => t.fg("mdCode", text),
    codeBlock: text => t.fg("mdCodeBlock", text),
    codeBlockBorder: text => t.fg("mdCodeBlockBorder", text),
    quote: text => t.fg("mdQuote", text),
    quoteBorder: text => t.fg("mdQuoteBorder", text),
    hr: text => t.fg("mdHr", text),
    listBullet: text => t.fg("mdListBullet", text),
    bold: text => t.bold(text),
    italic: text => t.italic(text),
    underline: text => t.underline(text),
    strikethrough: text => t.strikethrough(text),
  };
}

export class NuncOverlay implements Focusable {
  private readonly host: OverlayHost;
  private readonly search: Input;
  private readonly editorTui: TUI;
  private readonly mdTheme: MarkdownTheme;
  private memoryView: MemoryView;
  private contextView: ContextView;
  private health: ContextHealth | undefined;
  private tab: OverlayTab = "slots";
  private modal: Modal = { kind: "browse" };
  private list: SelectList;
  private get layer(): Layer { return this.modal.kind; }
  private get edit(): EditSession | undefined {
    const modal = this.modal.kind === "saving" ? this.modal.source : this.modal;
    return "edit" in modal ? modal.edit : undefined;
  }
  private get editor(): Editor | undefined { return this.edit?.editor; }
  private get editBasis(): EditSession["basis"] | undefined { return this.edit?.basis; }
  private transition(modal: Modal): void {
    if (this.editor) this.editor.focused = false;
    this.modal = modal;
    this.focused = this._focused;
    if (modal.kind === "browse") this.rebuildList();
  }
  private editorRows = 6;
  private preferredSlot: string | undefined;
  private preferredContextId: string | undefined;
  private contextPath: string[] = [];
  private previewOffset = 0;
  private previewViewport = 1;
  private previewTotal = 0;
  private previewWidth = 80;
  private error: string | undefined;
  private closed = false;
  private done: (() => void) | undefined;
  private _focused = true;
  private listHeight = 4;
  private nodes = new Map<string, CtxNode>();

  constructor(host: OverlayHost) {
    this.host = host;
    this.done = host.done;
    this.mdTheme = makeMarkdownTheme(host.theme);
    this.search = new Input({ prompt: "", placeholder: "Search…", placeholderStyle: text => this.host.theme.fg("muted", text) });
    this.search.focused = true;
    this.memoryView = host.memory.read(host.ctx);
    try {
      this.contextView = this.readContextView();
    } catch (error) {
      this.contextView = { current: { scope: "current", sessionId: this.memoryView.revision, leafId: null, model: null, revision: this.memoryView.revision, occupied: this.memoryView.status.occupied, unconfirmed: this.memoryView.status.unconfirmed, contextLayout: this.memoryView.contextLayout, layout: { system: { text: "", tokens: 0 }, tools: { count: 0, names: [], tokens: 0, unknown: false, definitions: [] }, messages: [], messageCount: 0, blockCount: 0, packagingTokens: 0, extraInputTokens: 0, heuristic: { tokens: 0, unknown: true }, associations: [] }, budget: { ...unknownBudget(this.memoryView.budget.tokens, this.memoryView.budget.unknown), memoryLimit: this.memoryView.budget.limit } } };
      this.error = error instanceof Error ? error.message : "Inspector read failed";
    }
    const overlay = this;
    this.editorTui = {
      requestRender: () => overlay.host.tui.requestRender(),
      get terminal() {
        const terminal = overlay.host.tui.terminal;
        return new Proxy(terminal, { get(target, prop, receiver) {
          if (prop === "rows") return overlay.editorRows;
          return Reflect.get(target, prop, receiver);
        } });
      },
    } as TUI;
    this.list = this.makeList([]);
    this.rebuildList();
  }

  get focused(): boolean { return this._focused; }
  set focused(value: boolean) {
    this._focused = value;
    const editing = this.layer === "edit" && this.editor !== undefined;
    this.search.focused = value && this.layer === "browse";
    if (this.editor) this.editor.focused = value && editing;
  }

  get tabName(): OverlayTab { return this.tab; }
  get layerName(): Layer { return this.layer; }
  selectedSlotId(): string | undefined { return this.tab === "slots" ? this.list.getSelectedItem()?.value : undefined; }
  draftText(): string | undefined { return this.editor?.getExpandedText() ?? this.editor?.getText(); }
  editRevision(): string | undefined { return this.editBasis?.revision; }

  private readContextView(): ContextView {
    this.health = undefined;
    const { context, ctx } = this.host;
    const view = context.read(ctx, this.memoryView);
    try { this.health = context.readHealth?.(ctx, this.memoryView); } catch { /* Health is advisory. */ }
    return view;
  }

  sync(snapshot?: MemoryView | { error: string }): void {
    if (this.closed) return;
    try {
      if (snapshot && "error" in snapshot) throw new Error(snapshot.error);
      this.memoryView = snapshot ?? this.host.memory.read(this.host.ctx);
      this.contextView = this.readContextView();
      if (this.layer === "browse") this.rebuildList();
      else if (this.modal.kind === "confirm-delete" && !this.revisionApplies(this.modal.revision)) {
        this.error = "Saved memory changed before delete confirmation; cancel and review before deleting.";
      } else if (this.editBasis && !this.revisionApplies(this.editBasis.revision)) {
        this.error = "Saved memory changed while editing; review before saving. Draft keeps the original revision.";
      }
    } catch (error) {
      this.health = undefined;
      this.error = error instanceof Error ? error.message : "Inspector read failed";
    }
    try { this.host.tui.requestRender(); } catch { /* Paint only. */ }
  }

  dispose(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.modal.kind === "saving") this.modal.controller.abort();
    this.search.focused = false;
    if (this.editor) this.editor.focused = false;
    this.modal = { kind: "browse" };
  }

  invalidate(): void {
    this.search.invalidate();
    this.list.invalidate();
    this.editor?.invalidate();
  }

  handleInput(data: string): void {
    if (this.closed) return;
    const sgr = /^\x1b\[<(\d+);\d+;\d+[Mm]$/.exec(data);
    const x10 = /^\x1b\[M[\s\S]{3}$/.test(data);
    if (sgr || x10) {
      const button = sgr ? Number(sgr[1]) : data.charCodeAt(3) - 32;
      if ((button & 64) !== 0 && (button & 3) <= 1) {
        this.scrollPreview(((button & 1) === 0 ? -1 : 1) * ((button & 8) !== 0 ? this.previewViewport : 3));
      }
      return;
    }
    if (this.modal.kind === "saving") {
      if (this.hit(data, "tui.select.cancel")) {
        this.modal.controller.abort();
        this.transition(this.modal.source);
        this.error = "Save cancelled; no memory or cleanup was committed";
        this.host.tui.requestRender();
      }
      return;
    }
    if (this.layer === "confirm-delete") return this.handleConfirm(data, () => { void this.deleteSelected(); });
    if (this.layer === "confirm-discard") return this.handleConfirm(data, () => this.leaveEdit(true));
    if (this.layer === "edit") return this.handleEdit(data);
    this.handleBrowse(data);
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (this.closed || this.layer !== "browse" || event.type !== "wheel") return;
    const delta = Number.isFinite(event.wheelDelta) ? Math.trunc(event.wheelDelta!) : 0;
    this.scrollPreview(event.alt ? Math.sign(delta) * this.previewViewport : delta);
    return { handled: true, render: true };
  }

  private scrollPreview(delta: number): void {
    if (this.layer !== "browse") return;
    const total = this.getPreviewLines(this.previewWidth).length;
    this.previewOffset = Math.max(0, Math.min(this.previewOffset + delta, Math.max(0, total - this.previewViewport)));
    this.host.tui.requestRender();
  }

  render(width: number): string[] {
    const renderWidth = Math.max(1, Math.floor(width));
    const rows = Number.isFinite(this.host.tui.terminal?.rows) ? this.host.tui.terminal.rows : 24;
    const maxAllowed = Math.min(Math.floor(rows * 0.9), rows - 2);
    if ((this.layer === "browse" && maxAllowed < 5) || renderWidth < 8) {
      const item = this.layer === "browse" ? this.list.getSelectedItem() : undefined;
      return [truncateToWidth(item ? `→ ${item.label}` : "Nunc", renderWidth, "")];
    }
    const withShadow = renderWidth >= 10 && maxAllowed >= 11;
    const boxWidth = withShadow ? renderWidth - 1 : renderWidth;
    const contentWidth = Math.max(1, boxWidth - 4);
    const outerChrome = 2 + (withShadow ? 1 : 0);
    const innerBudget = Math.max(3, maxAllowed - outerChrome);
    const title = this.host.theme.fg("accent", this.host.theme.bold("Nunc"));
    const topTitle = truncateToWidth(`─ ${title} `, boxWidth - 2);
    const topMiddle = `${topTitle}${"─".repeat(Math.max(0, boxWidth - 2 - visibleWidth(topTitle)))}`;
    const inner = this.layer === "edit" || this.modal.kind === "saving" && this.modal.source.kind === "edit" ? this.renderEditor(contentWidth, innerBudget)
      : this.layer === "confirm-delete" || this.layer === "confirm-discard" ? this.renderConfirm(contentWidth, innerBudget)
      : this.renderBrowse(contentWidth, innerBudget);
    const lines = [
      this.borderRow("╭", topMiddle, "╮", boxWidth, withShadow),
      ...inner.map(line => this.boxRow(line, contentWidth, withShadow)),
      this.borderRow("╰", "─".repeat(Math.max(0, boxWidth - 2)), "╯", boxWidth, withShadow),
    ];
    return withShadow ? [...lines, this.shadowLine(boxWidth)] : lines;
  }

  private handleBrowse(data: string): void {
    if (this.hit(data, "tui.select.cancel")) {
      if (this.tab === "context" && this.contextPath.length > 0) {
        this.search.setValue("");
        const popped = this.contextPath.pop();
        this.preferredContextId = popped;
        this.previewOffset = 0;
        this.rebuildList();
        this.host.tui.requestRender();
        return;
      }
      this.close();
      return;
    }
    if (this.hit(data, "tui.input.tab")) {
      this.tab = this.tab === "slots" ? "context" : "slots";
      this.search.setValue("");
      this.contextPath = [];
      this.previewOffset = 0;
      this.error = undefined;
      this.rebuildList();
      this.host.tui.requestRender();
      return;
    }
    if (matchesKey(data, Key.ctrl("d"))) {
      if (this.tab === "slots" && this.list.getSelectedItem()) {
        this.transition({ kind: "confirm-delete", revision: this.memoryView.revision, slotId: this.list.getSelectedItem()!.value });
        this.host.tui.requestRender();
      }
      return;
    }
    if (this.hit(data, "tui.select.confirm")) {
      this.activate();
      return;
    }
    if (this.hit(data, "tui.select.pageUp") || this.hit(data, "tui.editor.pageUp")) {
      this.scrollPreview(-this.previewViewport);
      return;
    }
    if (this.hit(data, "tui.select.pageDown") || this.hit(data, "tui.editor.pageDown")) {
      this.scrollPreview(this.previewViewport);
      return;
    }
    if (this.hit(data, "tui.select.up") || this.hit(data, "tui.select.down")) {
      this.list.handleInput(data);
      this.previewOffset = 0;
      const selected = this.list.getSelectedItem()?.value;
      if (this.tab === "slots" && selected !== undefined) this.preferredSlot = selected;
      this.host.tui.requestRender();
      return;
    }
    const before = this.search.getValue();
    this.search.handleInput(data);
    if (this.search.getValue() !== before) {
      this.previewOffset = 0;
      this.rebuildList();
      this.host.tui.requestRender();
    } else if ((["tui.editor.cursorLeft", "tui.editor.cursorRight", "tui.editor.cursorLineStart", "tui.editor.cursorLineEnd", "tui.editor.cursorWordLeft", "tui.editor.cursorWordRight"] as const).some(id => this.hit(data, id))) {
      this.host.tui.requestRender();
    }
  }

  private handleEdit(data: string): void {
    const editor = this.editor;
    if (!editor) return;
    if (this.hit(data, "tui.select.cancel")) {
      if (editor.isShowingAutocomplete()) {
        editor.handleInput(data);
        this.host.tui.requestRender();
        return;
      }
      if (editor.getExpandedText() !== this.edit?.cleanText) {
        this.transition({ kind: "confirm-discard", edit: this.edit! });
        this.host.tui.requestRender();
        return;
      }
      this.leaveEdit(true);
      return;
    }
    editor.handleInput(data);
    this.host.tui.requestRender();
  }

  private handleConfirm(data: string, confirm: () => void): void {
    if (this.hit(data, "tui.select.cancel")) {
      if (this.layer === "confirm-discard") {
        this.transition({ kind: "edit", edit: this.edit! });
      } else {
        this.transition({ kind: "browse" });
      }
      this.host.tui.requestRender();
      return;
    }
    if (this.hit(data, "tui.select.confirm")) confirm();
  }

  private activate(): void {
    if (this.tab === "slots") {
      const id = this.list.getSelectedItem()?.value;
      if (!id) return;
      this.enterEdit(id);
      return;
    }
    const id = this.list.getSelectedItem()?.value;
    if (!id) return;
    const node = this.nodes.get(id);
    if (!node) return;
    if (node.jumpSlot) {
      this.tab = "slots";
      this.preferredSlot = node.jumpSlot;
      this.previewOffset = 0;
      this.search.setValue("");
      this.contextPath = [];
      this.rebuildList();
      this.host.tui.requestRender();
      return;
    }
    if (node.children.length > 0) {
      this.contextPath = [...this.contextPath, node.id];
      this.search.setValue("");
      this.previewOffset = 0;
      this.rebuildList();
      this.host.tui.requestRender();
    }
  }

  private enterEdit(slotId: string): void {
    const slot = this.memoryView.memory.slots.find(item => item.id === slotId);
    if (!slot) return;
    this.preferredSlot = slotId;
    this.error = undefined;
    const editor = new Editor(this.editorTui, {
      borderColor: text => this.host.theme.fg("border", text),
      selectList: this.selectTheme(),
    }, { paddingX: 0 });
    const edit: EditSession = { editor, basis: { revision: this.memoryView.revision, slotId }, cleanText: "", currentUntrimmed: slot.text, previousUntrimmed: "" };
    editor.onChange = () => {
      edit.previousUntrimmed = edit.currentUntrimmed;
      edit.currentUntrimmed = editor.getExpandedText();
    };
    editor.setText(slot.text);
    edit.cleanText = editor.getExpandedText();
    editor.focused = this._focused;
    editor.onSubmit = text => { void this.save(slotId, text); };
    this.transition({ kind: "edit", edit });
    this.host.tui.requestRender();
  }

  private leaveEdit(clearError: boolean): void {
    this.transition({ kind: "browse" });
    if (clearError) this.error = undefined;
    this.host.tui.requestRender();
  }

  private save(slotId: string, text: string): void {
    const basis = this.editBasis;
    if (!basis || basis.slotId !== slotId) return;
    const untrimmed = (this.edit?.previousUntrimmed && this.edit.previousUntrimmed.trim() === text)
      ? this.edit.previousUntrimmed
      : text;
    // Editor normalizes tabs/line endings and trims submits; unchanged drafts never write.
    if (untrimmed === this.edit?.cleanText) {
      this.leaveEdit(true);
      return;
    }
    if (untrimmed.trim().length === 0) {
      this.fail("Empty text is not a valid slot", untrimmed);
      return;
    }
    try {
      this.memoryView = this.host.memory.read(this.host.ctx);
      const blocked = this.writeBlock();
      if (blocked) {
        this.fail(`${blocked}; draft was not saved.`, untrimmed);
        return;
      }
      if (!this.revisionApplies(basis.revision)) {
        this.fail("Saved memory changed while editing; review before saving.", untrimmed);
        return;
      }
      if (!this.memoryView.memory.slots.some(slot => slot.id === slotId)) {
        this.fail("Slot no longer exists; draft was not saved.", untrimmed);
        return;
      }
      const nextTokens = memoryTokens(this.memoryView.memory.slots.map(slot => slot.id === slotId ? { ...slot, text: untrimmed } : slot));
      const { tokens, limit, unknown } = this.memoryView.budget;
      if (nextTokens > tokens && (unknown || limit !== null && nextTokens > limit)) {
        this.fail(`Memory budget: ${thousands(nextTokens)} candidate tokens / ${limit === null ? "unknown" : thousands(limit)} limit; draft was not saved.`, untrimmed);
        return;
      }
      if (!this.host.prepareSave) {
        this.finishCommit(this.host.memory.replace(this.host.ctx, basis.revision, slotId, untrimmed), slotId, untrimmed);
        return;
      }
      void this.savePrepared(slotId, untrimmed, basis);
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error), untrimmed);
    }
  }

  private async savePrepared(slotId: string, untrimmed: string, basis: EditSession["basis"]): Promise<void> {
    const proposal: Memory = { ...this.memoryView.memory, slots: this.memoryView.memory.slots.map(slot =>
      slot.id === slotId ? { ...slot, text: untrimmed } : slot) };
    await this.commitPrepared("edit", proposal,
      () => ({ expectedRevision: basis.revision, update: [{ id: slotId, text: untrimmed }] }), slotId, untrimmed);
  }

  private async commitPrepared(
    fromLayer: "edit" | "browse",
    proposal: Memory,
    patchParams: () => Parameters<MemorySurface["patch"]>[1],
    nextSlotId: string | undefined,
    draftOnFail?: string,
  ): Promise<void> {
    const controller = new AbortController();
    const source: RestingModal = fromLayer === "edit" ? { kind: "edit", edit: this.edit! } : { kind: "browse" };
    this.transition({ kind: "saving", controller, source });
    // Pi clears submitted editor text; keep the draft through cancellation or failure.
    if (draftOnFail !== undefined) this.editor?.setText(draftOnFail);
    this.host.tui.requestRender();
    let prepared: PreparedSave = {};
    try { prepared = await this.host.prepareSave?.(this.host.ctx, proposal, controller.signal) ?? {}; }
    catch (error) { prepared = { warning: `Cleanup failed: ${error instanceof Error ? error.message : String(error)}` }; }
    if (this.closed || controller.signal.aborted || this.modal.kind !== "saving" || this.modal.controller !== controller) return;
    this.transition(source);
    if (prepared.stale) {
      this.fail(`Session/model/configuration changed while saving; ${fromLayer === "edit" ? "draft" : "delete"} was not committed`, draftOnFail);
      return;
    }
    try {
      const result = this.host.memory.patch(this.host.ctx, { ...patchParams(),
        ...(prepared.edits === undefined ? {} : { toolResultEdits: prepared.edits }),
        ...(prepared.semanticCandidateScope === undefined ? {} : { semanticCandidateScope: prepared.semanticCandidateScope }),
        ...(prepared.warning ? { suppressCleanup: true } : {}) }, controller.signal);
      this.finishCommit(result, nextSlotId, draftOnFail, prepared.warning);
    } catch (error) {
      this.fail(error instanceof Error ? error.message : String(error), draftOnFail);
    }
  }

  private finishCommit(result: ReturnType<MemorySurface["replace"]> | ReturnType<MemorySurface["patch"]>, nextSlotId: string | undefined, draftOnFail?: string, warning?: string): void {
    if (!result.ok) {
      if (draftOnFail === undefined) this.transition({ kind: "browse" });
      this.fail(result.message, draftOnFail);
      return;
    }
    this.preferredSlot = nextSlotId;
    this.error = warning;
    this.memoryView = { ...this.memoryView, revision: result.revision, memory: result.memory };
    try {
      this.memoryView = this.host.memory.read(this.host.ctx);
    } catch (error) {
      warning = [warning, error instanceof Error && error.message ? error.message : "Memory inspector read failed"].filter(Boolean).join("; ");
      // Retain the acknowledged view from result.
    }
    try {
      this.contextView = this.readContextView();
    } catch (error) {
      warning = [warning, error instanceof Error && error.message ? error.message : "Inspector read failed"].filter(Boolean).join("; ");
    }
    this.transition({ kind: "browse" });
    if (warning) this.host.onWarning?.(warning, this.memoryView);
    else this.host.onSuccess?.(this.memoryView);
    this.error = warning;
    try {
      this.host.tui.requestRender();
    } catch { /* Paint only. */ }
  }

  private fail(message: string, draftToRestore?: string): void {
    this.error = message;
    if (draftToRestore !== undefined && this.editor) {
      this.editor.setText(draftToRestore);
    }
    this.host.onFailure?.(message);
    try {
      this.host.tui.requestRender();
    } catch { /* Paint only. */ }
  }

  private deleteSelected(): void {
    if (this.modal.kind !== "confirm-delete") return;
    const { slotId: id, revision } = this.modal;
    try {
      this.memoryView = this.host.memory.read(this.host.ctx);
    } catch (error) {
      this.transition({ kind: "browse" });
      this.fail(error instanceof Error ? error.message : String(error));
      return;
    }
    if (!this.revisionApplies(revision)) {
      this.fail("Saved memory changed before delete confirmation; cancel and review before deleting.");
      return;
    }
    const blocked = this.writeBlock();
    if (blocked) {
      this.fail(`${blocked}; delete was not started.`);
      return;
    }
    const slots = this.memoryView.memory.slots;
    const index = slots.findIndex(slot => slot.id === id);
    if (index < 0) {
      this.fail("Slot no longer exists; delete was not started.");
      return;
    }
    const neighbor = slots[index + 1]?.id ?? slots[index - 1]?.id;
    if (!this.host.prepareSave) {
      try {
        this.finishCommit(this.host.memory.delete(this.host.ctx, revision, id), neighbor);
      } catch (error) {
        this.transition({ kind: "browse" });
        this.fail(error instanceof Error ? error.message : String(error));
      }
      return;
    }
    void this.deletePrepared(id, neighbor, revision);
  }

  private async deletePrepared(id: string, neighbor: string | undefined, revision: string): Promise<void> {
    const proposal: Memory = { ...this.memoryView.memory, slots: this.memoryView.memory.slots.filter(slot => slot.id !== id) };
    await this.commitPrepared("browse", proposal,
      () => ({ expectedRevision: revision, remove: [id] }), neighbor);
  }

  private revisionApplies(revision: string): boolean {
    const manager = this.host.ctx.sessionManager;
    return revisionApplies(revision, manager.getSessionId(), manager.getLeafId(), manager.buildContextEntries(), manager.getBranch());
  }

  private writeBlock(): string | undefined {
    const { occupied, unconfirmed } = this.memoryView.status;
    if (unconfirmed) return "Save unconfirmed: resume or switch to this session file before writing";
    if (occupied) return "Maintenance has not finished native commit";
  }

  close(): void {
    // Pi can dispose a hidden/reset overlay before settling its custom promise.
    const done = this.done;
    this.done = undefined;
    this.dispose();
    done?.();
  }

  private hit(data: string, id: Keybinding): boolean {
    return this.host.keybindings.matches(data, id);
  }

  private rebuildList(): void {
    const items = this.tab === "slots" ? this.slotItems() : this.contextItems();
    const previous = this.list.getSelectedItem()?.value;
    const selected = this.tab === "slots"
      ? (this.preferredSlot ?? previous)
      : (this.preferredContextId ?? previous);
    this.preferredContextId = undefined;
    this.list = this.makeList(items);
    const index = items.findIndex(item => item.value === selected);
    if (index >= 0) this.list.setSelectedIndex(index);
    else if (this.tab === "slots" && items.length > 0) this.preferredSlot = items[0]!.value;
  }

  private slotItems(): SelectItem[] {
    const query = this.search.getValue().trim().toLowerCase();
    return this.memoryView.memory.slots
      .filter(slot => !query || slot.id.toLowerCase().includes(query) || slot.text.toLowerCase().includes(query))
      .map(slot => {
        const badge = formatSlotProvenance(slot.id, this.memoryView.slotProvenance, true);
        const body = slot.text.replace(/\s+/g, " ").trim();
        return { value: slot.id, label: slot.id, description: badge ? `[${badge}] ${body}` : body };
      });
  }

  private contextItems(): SelectItem[] {
    this.nodes = buildContextNodes(this.contextView, this.host.diagnostics?.().notes ?? []);
    while (this.contextPath.length && !this.nodes.has(this.contextPath.at(-1)!)) this.contextPath.pop();
    const parent = this.contextPath.at(-1);
    const ids = parent ? this.nodes.get(parent)!.children : CONTEXT_ROOT_IDS;
    const query = this.search.getValue().trim().toLowerCase();
    return ids.map(id => this.nodes.get(id)).filter((node): node is CtxNode => {
      if (!node) return false;
      if (!query) return true;
      return node.label.toLowerCase().includes(query) || node.id.toLowerCase().includes(query) || node.preview.toLowerCase().includes(query);
    }).map(node => ({ value: node.id, label: node.label, ...(node.description ? { description: node.description } : {}) }));
  }

  private currentNode(): CtxNode | undefined {
    const id = this.list.getSelectedItem()?.value;
    return id ? this.nodes.get(id) : undefined;
  }

  private makeList(items: SelectItem[]): SelectList {
    const list = new SelectList(items.map(item => ({ ...item, label: previewText(item.label),
      ...(item.description ? { description: previewText(item.description) } : {}) })), this.listHeight,
    this.selectTheme(), { minPrimaryColumnWidth: 6, maxPrimaryColumnWidth: 28 });
    list.onSelectionChange = item => {
      if (this.tab === "slots") this.preferredSlot = item.value;
      this.previewOffset = 0;
    };
    return list;
  }

  private selectTheme(): SelectListTheme {
    const theme = this.host.theme;
    const word = this.tab === "slots" ? "slots" : "items";
    return {
      selectedPrefix: text => theme.fg("accent", text),
      selectedText: text => theme.fg("accent", text),
      description: text => theme.fg("muted", text),
      scrollInfo: text => theme.fg("dim", text),
      noMatch: text => theme.fg("warning", text.replace("commands", word)),
    };
  }

  private renderBrowse(contentWidth: number, innerBudget: number): string[] {
    const theme = this.host.theme;
    const hint = theme.fg("dim", this.hintLine());
    const header = [this.tabLine()];
    if (innerBudget >= 4) header.push(this.statusLine());
    if (innerBudget >= (this.error ? 7 : 5)) {
      const filterPrefix = "Search ";
      const inputWidth = Math.max(1, contentWidth - visibleWidth(filterPrefix));
      header.push(`${filterPrefix}${this.search.render(inputWidth)[0] ?? ""}`);
    }
    const room = innerBudget - header.length - 1; // Keep the hint and at least one item row.
    const error = this.errorLines(contentWidth, Math.max(0, Math.min(2, room - 1)));
    const dividerHeight = room - error.length >= 5 ? 1 : 0;
    const listHeight = Math.max(1, Math.min(8, Math.floor(innerBudget / 3), room - error.length - dividerHeight - 1));
    if (this.listHeight !== listHeight) {
      this.listHeight = listHeight;
      this.rebuildList();
    }
    const empty = this.emptyLine();
    const list = empty ? [theme.fg("warning", empty)] : this.list.render(contentWidth).slice(0, listHeight);
    while (list.length < listHeight) list.push("");
    const previewRows = room - list.length - dividerHeight - error.length;
    this.previewViewport = Math.max(1, previewRows);
    const preview = previewRows > 0 ? this.previewLines(contentWidth, previewRows) : [];
    const position = this.previewTotal > this.previewViewport
      ? truncateToWidth(` ${this.previewOffset + 1}–${Math.min(this.previewTotal, this.previewOffset + this.previewViewport)} / ${this.previewTotal} ─`, contentWidth, "") : "";
    const divider = dividerHeight ? [theme.fg("border", "─".repeat(Math.max(0, contentWidth - visibleWidth(position))) + position)] : [];
    return this.fit([...header, ...list, ...divider, ...preview, ...error, hint], innerBudget);
  }

  private errorLines(width: number, limit: number): string[] {
    return this.error && limit > 0 ? wrapTextWithAnsi(this.host.theme.fg("error", previewText(this.error)), width).slice(0, limit) : [];
  }

  private renderEditor(contentWidth: number, innerBudget: number): string[] {
    const theme = this.host.theme;
    const hint = theme.fg("dim", this.layer === "saving" ? `Saving… · ${this.keyLabel("tui.select.cancel")} cancel entire save` :
      `${this.keyLabel("tui.input.submit")} save · ${this.keyLabel("tui.select.cancel")} cancel · ${this.keyLabel("tui.input.newLine")} newline`);
    const error = this.errorLines(contentWidth, Math.max(0, innerBudget - 3));
    const notice = wrapTextWithAnsi(theme.fg("muted", UNLOAD_LIMIT), contentWidth).slice(0, Math.max(0, innerBudget - error.length - 4));
    const reserved = notice.length + error.length + 1;
    const editorBudget = Math.max(2, innerBudget - reserved);
    this.editorRows = editorBudget;
    const editorLines = this.editor ? this.editor.render(contentWidth) : [];
    const windowed = windowEditorLines(editorLines, editorBudget);
    return this.fit([...notice, ...windowed, ...error, hint], innerBudget);
  }

  private renderConfirm(contentWidth: number, innerBudget: number): string[] {
    const theme = this.host.theme;
    const id = this.modal.kind === "confirm-delete" ? this.modal.slotId : this.preferredSlot ?? this.list.getSelectedItem()?.value ?? "";
    const slot = this.memoryView.memory.slots.find(item => item.id === id);
    const title = this.layer === "confirm-delete" ? `Delete ${id}?` : "Discard unsaved edits?";
    const summary = this.layer === "confirm-delete" ? previewText(slot?.text ?? "").replace(/\s+/g, " ").trim() : "Edited text is kept until you confirm discard.";
    const hint = theme.fg("dim", `${this.keyLabel("tui.select.confirm")} confirm · ${this.keyLabel("tui.select.cancel")} back`);
    const error = this.errorLines(contentWidth, Math.min(2, innerBudget - 3));
    return this.fit([
      this.tabLine(),
      theme.fg("warning", title),
      ...wrapTextWithAnsi(summary, contentWidth).slice(0, Math.max(0, Math.min(4, innerBudget - error.length - 3))),
      ...error,
      hint,
    ], innerBudget);
  }

  private fit(lines: string[], budget: number): string[] {
    const content = lines.slice(0, -1).slice(0, Math.max(0, budget - 1));
    while (content.length < budget - 1) content.push("");
    return [...content, lines[lines.length - 1] ?? ""];
  }

  private tabLine(): string {
    const theme = this.host.theme;
    const slots = this.tab === "slots" ? theme.fg("accent", theme.bold("[Slots]")) : theme.fg("muted", " Slots ");
    const context = this.tab === "context" ? theme.fg("accent", theme.bold("[Context]")) : theme.fg("muted", " Context ");
    return `${slots}   ${context}`;
  }

  private statusLine(): string {
    const { theme, diagnostics } = this.host;
    const view = this.memoryView;
    const transientWarning = diagnostics?.().warning;
    const warning = transientWarning ?? this.health?.activeWarningSummary;
    const state = this.layer === "saving" ? "Saving…"
      : view.status.occupied ? "Maintenance in progress"
      : view.mechanicalFallback ? "Mechanical fallback"
      : view.status.unconfirmed ? "Save unconfirmed"
      : transientWarning !== undefined || this.health?.routeFault !== undefined ? "Warning"
      : this.health?.capacityAdvisory ? "Capacity advisory" : "Ready";
    const m = view.budget.unknown || view.budget.limit === null
      ? `M unknown (${thousands(view.budget.tokens)})`
      : view.budget.limit === 0
        ? `M ${thousands(view.budget.tokens)} / 0`
        : `M ≈${thousands(view.budget.tokens)} / ${thousands(view.budget.limit)}`;
    return theme.fg("dim", [
      state,
      `Current warning: ${previewText(firstLine(warning ?? "none"))}`,
      `${view.memory.slots.length} slots`, m,
      ...(view.cleanup ? [`cleanup ${view.cleanup.enabled ? "on" : "off"} · ${view.cleanup.saved} saved / ${view.cleanup.applied} applied`] : []),
      ...(view.cleanup?.unavailable.length ? [`${view.cleanup.unavailable.length} cleanup decisions unavailable`] : []),
    ].join(" · "));
  }

  private emptyLine(): string | undefined {
    if (this.tab === "slots") {
      if (this.memoryView.memory.slots.length === 0) return "Empty memory";
      if (!this.list.getSelectedItem()) return "No matching slots";
      return undefined;
    }
    if (!this.list.getSelectedItem()) return this.search.getValue().trim() ? "No matches" : "No records";
    return undefined;
  }

  private getPreviewLines(contentWidth: number): string[] {
    const theme = this.host.theme;
    if (this.tab === "slots") {
      const id = this.list.getSelectedItem()?.value;
      const slot = this.memoryView.memory.slots.find(item => item.id === id);
      if (!slot) return [theme.fg("muted", " ")];
      const header = this.slotHeader(slot.id, this.memoryView.slotProvenance, contentWidth);
      const md = new Markdown(previewText(slot.text), 0, 0, this.mdTheme);
      return [header, ...md.render(contentWidth)];
    }
    const node = this.currentNode();
    if (!node || !node.preview) return [theme.fg("muted", " ")];
    if (node.jumpSlot) {
      const header = this.slotHeader(node.jumpSlot, this.contextView.current.layout.memory?.slotProvenance, contentWidth);
      const md = new Markdown(previewText(node.preview), 0, 0, this.mdTheme);
      return [header, ...md.render(contentWidth)];
    }
    return previewText(node.preview).split("\n").flatMap(line => wrapTextWithAnsi(line, contentWidth));
  }

  private slotHeader(id: string, provenance: MemoryView["slotProvenance"], width: number): string {
    const theme = this.host.theme;
    const badge = formatSlotProvenance(id, provenance, true);
    return truncateToWidth(`${theme.fg("accent", theme.bold(id))}${badge ? `  ${theme.fg("dim", badge)}` : ""}`, width);
  }

  private previewLines(contentWidth: number, budget: number): string[] {
    this.previewWidth = contentWidth;
    const lines = this.getPreviewLines(contentWidth);
    this.previewTotal = lines.length;
    const view = Math.max(1, budget);
    const maxOffset = Math.max(0, lines.length - view);
    this.previewOffset = Math.min(Math.max(0, this.previewOffset), maxOffset);
    const slice = lines.slice(this.previewOffset, this.previewOffset + view);
    while (slice.length < view) slice.push("");
    return slice;
  }

  private hintLine(): string {
    if (this.modal.kind === "saving") return `Saving… · ${this.keyLabel("tui.select.cancel")} cancel entire save`;
    const preview = `${this.keyLabel("tui.select.pageUp")}/${this.keyLabel("tui.select.pageDown")} preview`;
    const cancel = this.keyLabel("tui.select.cancel");
    if (this.tab === "slots") {
      return `${cancel} close · ${this.keyLabel("tui.select.up")}/${this.keyLabel("tui.select.down")} select · ${this.keyLabel("tui.select.confirm")} edit · Ctrl+D delete · ${preview}`;
    }
    return `${cancel} back/close · ${this.keyLabel("tui.select.up")}/${this.keyLabel("tui.select.down")} select · ${this.keyLabel("tui.select.confirm")} open · ${preview}`;
  }

  private keyLabel(id: Keybinding): string {
    return this.host.keybindings.getKeys(id)[0] ?? id;
  }

  private boxRow(line: string, contentWidth: number, withShadow: boolean): string {
    const row = `${this.border("│")} ${pad(line, contentWidth)} ${this.border("│")}`;
    return `${this.surface(row)}${withShadow ? this.shadow("█") : ""}`;
  }

  private borderRow(left: string, middle: string, right: string, boxWidth: number, withShadow: boolean): string {
    const row = `${this.border(left)}${truncateToWidth(this.border(middle), Math.max(0, boxWidth - 2), "")}${this.border(right)}`;
    return `${this.surface(row)}${withShadow ? this.shadow("█") : ""}`;
  }

  private shadowLine(boxWidth: number): string {
    return this.shadow(`${" ".repeat(boxWidth > 0 ? 1 : 0)}${"▀".repeat(Math.max(0, boxWidth))}`);
  }

  private border(text: string): string { return this.host.theme.fg("borderAccent", text); }
  private shadow(text: string): string { return this.host.theme.fg("dim", text); }
  private surface(line: string): string {
    const bg = this.host.theme.getBgAnsi?.("customMessageBg") ?? this.host.theme.bg("customMessageBg", " ").split(" ")[0]!;
    if (!bg.includes("\x1b[")) return line;
    return `${bg}${line.replace(ANSI_SGR_RE, (sgr, params: string) => {
      const codes = params.split(";");
      let resetsBackground = false;
      for (let i = 0; i < codes.length; i++) {
        const code = Number(codes[i]);
        if (code === 0 || code === 49) resetsBackground = true;
        // Extended-color components are data, not independent SGR commands.
        if (code === 38 || code === 48 || code === 58) {
          const mode = Number(codes[i + 1]);
          if (mode === 2) i += 4;
          else if (mode === 5) i += 2;
        }
      }
      return resetsBackground ? `${sgr}${bg}` : sgr;
    })}${ANSI_RESET}`;
  }
}

function pad(line: string, width: number): string {
  const clipped = truncateToWidth(line, width);
  const gap = width - visibleWidth(clipped);
  return gap > 0 ? `${clipped}${" ".repeat(gap)}` : clipped;
}

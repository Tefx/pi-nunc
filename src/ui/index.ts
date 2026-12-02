import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ContextSurface } from "../pi/context.js";
import type { MemoryFreeze, MemoryView } from "../pi/manual.js";
import type { Memory } from "../engine/index.js";
import { NuncOverlay } from "./overlay.js";
import { compactFooter, DIAGNOSTIC_LIMIT, type DiagnosticNote } from "./status.js";

export { COMMAND_USAGE, commandCompletions, detailsLines } from "./status.js";

export class NuncUi {
  private warning: string | undefined;
  private unavailable: string | undefined;
  private diagnostics: DiagnosticNote[] = [];
  private lastCtx: ExtensionContext | undefined;
  private opening: { ctx: ExtensionContext; overlay?: NuncOverlay } | undefined;

  constructor(private readonly options: {
    memory: MemoryFreeze;
    context: ContextSurface;
    supported: (ctx: ExtensionContext) => void;
    prepareSave?: (ctx: ExtensionContext, proposal: Memory, signal: AbortSignal) => Promise<{ edits?: unknown; warning?: string; stale?: boolean }>;
  }) {}

  recentDiagnostics(): DiagnosticNote[] { return this.diagnostics.slice(); }
  currentWarning(): string | undefined { return this.warning; }

  noteDiagnostic(level: DiagnosticNote["level"], message: string): void {
    if (level === "info") return;
    this.diagnostics.push({ level, message });
    if (this.diagnostics.length > DIAGNOSTIC_LIMIT) this.diagnostics = this.diagnostics.slice(-DIAGNOSTIC_LIMIT);
    this.warning = message;
  }

  recover(): void {
    this.warning = undefined;
    this.unavailable = undefined;
  }

  resetSession(): void {
    this.diagnostics = [];
    this.recover();
  }

  attach(ctx: ExtensionContext): void {
    this.lastCtx = ctx;
    try {
      this.options.supported(ctx);
      this.recover();
    } catch (error) {
      this.unavailable = error instanceof Error ? error.message : "Unavailable";
    }
    this.refresh(ctx);
  }

  shutdown(ctx: ExtensionContext): void {
    this.resetSession();
    const opening = this.opening;
    this.opening = undefined;
    this.lastCtx = undefined;
    try { opening?.overlay?.close(); }
    finally { if (ctx.hasUI) ctx.ui.setStatus("nunc", undefined); }
  }

  refresh(ctx = this.lastCtx): void {
    if (!ctx?.hasUI) return;
    let view: MemoryView | undefined;
    try {
      this.options.supported(ctx);
      view = this.options.memory.read(ctx);
      if (this.unavailable) this.unavailable = undefined;
    } catch (error) {
      this.unavailable = error instanceof Error ? error.message : "Unavailable";
    }
    const opening = this.opening;
    if (opening?.ctx.sessionManager === ctx.sessionManager) {
      opening.overlay?.sync(view ?? { error: this.unavailable ?? "Inspector read failed" });
    }
    this.paintFooter(ctx, view);
  }

  private paintFooter(ctx: ExtensionContext, view?: MemoryView): void {
    const footer = compactFooter({
      unavailable: Boolean(this.unavailable),
      occupied: view?.status.occupied ?? false,
      unconfirmed: view?.status.unconfirmed ?? false,
      warning: Boolean(this.warning),
      fallback: view?.mechanicalFallback !== undefined,
      slotCount: view?.memory.slots.length ?? 0,
      budget: view?.budget ?? { tokens: 0, limit: null, unknown: true },
    });
    try { ctx.ui.setStatus("nunc", ctx.ui.theme.fg(footer.tone, footer.text)); } catch { /* Footer paint only. */ }
  }

  async openOverlay(ctx: ExtensionContext): Promise<void> {
    if (ctx.mode !== "tui" || this.opening) return;
    const opening: NonNullable<NuncUi["opening"]> = { ctx };
    this.opening = opening;
    try {
      await ctx.ui.custom((tui, theme, keybindings, done) => {
        if (this.opening !== opening) { done(null); return { render: () => [], invalidate() {} }; }
        const overlay = new NuncOverlay({
          tui, theme, keybindings, ctx,
          memory: this.options.memory,
          context: this.options.context,
          ...(this.options.prepareSave ? { prepareSave: this.options.prepareSave } : {}),
          diagnostics: () => ({ notes: this.diagnostics.slice(), ...(this.warning ? { warning: this.warning } : {}) }),
          done: () => done(null),
          onFailure: message => { this.noteDiagnostic("warning", message); this.refresh(ctx); },
          onWarning: (message, view) => { this.noteDiagnostic("warning", message); this.paintFooter(ctx, view); },
          onSuccess: view => { this.recover(); this.paintFooter(ctx, view); },
        });
        opening.overlay = overlay;
        return overlay;
      }, { overlay: true, overlayOptions: { width: "90%", maxHeight: "90%", anchor: "center", margin: 1 } });
    } finally {
      opening.overlay?.dispose();
      if (this.opening === opening) {
        this.opening = undefined;
        if (this.lastCtx === ctx) this.refresh(ctx);
      }
    }
  }
}

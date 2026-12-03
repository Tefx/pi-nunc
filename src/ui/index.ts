import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ContextHealth, ContextHealthMemory, ContextSurface } from "../pi/context.js";
import { sessionUnconfirmed, type MemoryFreeze, type MemoryView } from "../pi/manual.js";
import { NuncOverlay, type OverlayHost } from "./overlay.js";
import { compactFooter, DIAGNOSTIC_LIMIT, type DiagnosticNote } from "./status.js";

export { COMMAND_USAGE, commandCompletions, detailsLines, EXTRACTION_SOURCE_LABELS, modelLabel } from "./status.js";

export class NuncUi {
  private transientWarning: string | undefined;
  // Ordinary messages advance R, not the saved memory, budget or checkpoint.
  private footerSnapshot: { manager: ExtensionContext["sessionManager"]; sessionId: string; leaf: string | null; health: ContextHealthMemory;
    occupied: boolean; fallback: boolean } | undefined;
  private projectionAdvisory: string | undefined;
  private diagnostics: DiagnosticNote[] = [];
  private lastCtx: ExtensionContext | undefined;
  private opening: { ctx: ExtensionContext; overlay?: NuncOverlay } | undefined;

  constructor(private readonly options: {
    memory: MemoryFreeze;
    context: ContextSurface;
    supported: (ctx: ExtensionContext) => void;
    prepareSave?: NonNullable<OverlayHost["prepareSave"]>;
    onWriteHealth?: (ctx: ExtensionContext, health: ContextHealth | undefined) => void;
  }) {}

  recentDiagnostics(): DiagnosticNote[] { return this.diagnostics.slice(); }
  currentWarning(health?: ContextHealth): string | undefined {
    return this.transientWarning ?? health?.activeWarningSummary ?? this.projectionAdvisory;
  }

  setTransientWarning(message: string): void {
    this.transientWarning = message;
    this.noteDiagnostic("warning", message);
  }

  noteDiagnostic(level: DiagnosticNote["level"], message: string): void {
    if (level === "info") return;
    this.diagnostics.push({ level, message });
    if (this.diagnostics.length > DIAGNOSTIC_LIMIT) this.diagnostics = this.diagnostics.slice(-DIAGNOSTIC_LIMIT);
  }

  recover(): void { this.transientWarning = undefined; }

  resetSession(): void {
    this.diagnostics = [];
    this.footerSnapshot = undefined;
    this.projectionAdvisory = undefined;
    this.recover();
  }

  setProjectionAdvisory(message?: string): boolean {
    const activated = message !== undefined && this.projectionAdvisory === undefined;
    this.projectionAdvisory = message;
    return activated;
  }

  attach(ctx: ExtensionContext): ContextHealth | undefined {
    this.lastCtx = ctx;
    return this.refresh(ctx);
  }

  shutdown(ctx: ExtensionContext): void {
    this.resetSession();
    const opening = this.opening;
    this.opening = undefined;
    this.lastCtx = undefined;
    try { opening?.overlay?.close(); }
    finally { if (ctx.hasUI) ctx.ui.setStatus("nunc", undefined); }
  }

  refresh(ctx = this.lastCtx): ContextHealth | undefined {
    if (!ctx) return;
    let view: MemoryView | undefined;
    let errorMessage = "Inspector read failed";
    try {
      this.options.supported(ctx);
      view = this.options.memory.read(ctx);
    } catch (error) {
      if (error instanceof Error) errorMessage = error.message;
    }
    const opening = this.opening;
    if (opening?.ctx.sessionManager === ctx.sessionManager) opening.overlay?.sync(view ?? { error: errorMessage });
    return this.refreshFooter(ctx, view);
  }

  private refreshFooter(ctx: ExtensionContext, view?: MemoryView): ContextHealth | undefined {
    const manager = ctx.sessionManager;
    this.footerSnapshot = view && { manager, sessionId: manager.getSessionId(), leaf: manager.getLeafId(),
      health: { budget: view.budget, contextLayout: view.contextLayout },
      occupied: view.status.occupied, fallback: view.mechanicalFallback !== undefined };
    return this.paintFooter(ctx, view?.status.unconfirmed);
  }

  paintFooter(ctx: ExtensionContext, unconfirmed?: boolean): ContextHealth | undefined {
    const previous = this.footerSnapshot;
    const manager = ctx.sessionManager;
    const snapshot = previous?.manager === manager && previous.sessionId === manager.getSessionId() ? previous : undefined;
    let memory = snapshot?.health;
    if (memory?.contextLayout.activeEntries === 0 && snapshot?.leaf !== manager.getLeafId()) {
      // A new leaf can add media after the last empty snapshot. Do not take the empty-history shortcut.
      memory = { ...memory, contextLayout: { ...memory.contextLayout, activeEntries: 1 } };
    }
    let health: ContextHealth | undefined;
    try { health = this.options.context.readHealth?.(ctx, memory); } catch { /* Health is advisory. */ }
    if (!ctx.hasUI) return health;
    const footer = compactFooter({
      unavailable: !snapshot,
      occupied: snapshot?.occupied ?? false,
      unconfirmed: unconfirmed ?? sessionUnconfirmed(manager),
      warning: Boolean(this.transientWarning || health?.routeFault),
      capacityAdvisory: this.projectionAdvisory !== undefined || health?.capacityAdvisory === true,
      fallback: snapshot?.fallback ?? false,
      slotCount: memory?.contextLayout.slotCount ?? 0,
      budget: memory?.budget ?? { tokens: 0, limit: null, unknown: true },
    });
    try { ctx.ui.setStatus("nunc", ctx.ui.theme.fg(footer.tone, footer.text)); } catch { /* Footer paint only. */ }
    return health;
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
          diagnostics: () => ({ notes: this.recentDiagnostics(),
            ...(this.transientWarning === undefined ? {} : { warning: this.transientWarning }),
            ...(this.projectionAdvisory === undefined ? {} : { projectionAdvisory: this.projectionAdvisory }) }),
          done: () => done(null),
          onFailure: message => {
            this.setTransientWarning(message);
            const health = this.refresh(ctx);
            this.options.onWriteHealth?.(ctx, health);
          },
          onWarning: (message, view) => {
            this.setTransientWarning(message);
            const health = this.refreshFooter(ctx, view);
            this.options.onWriteHealth?.(ctx, health);
          },
          onSuccess: view => {
            this.recover();
            const health = this.refreshFooter(ctx, view);
            this.options.onWriteHealth?.(ctx, health);
          },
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

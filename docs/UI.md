# Nunc status and memory management UI

**Implemented:** Compact footer, Slots/Context overlay, and complete text report. The UI presents effective M, revisions, budgets, and single-slot `replace`/`delete`, alongside read-only current, main-request, and maintenance views. The delivered UI received manual IME candidate-window, resize, and theme confirmation; PTY injection of composed text is not equivalent evidence.

This contract follows the session, source, original-body, capacity, and Pi ownership boundaries in [DESIGN.md](DESIGN.md). Manual saves extend the original checkpoint-only contract as described in §5. [PI.md](PI.md) and [ENGINE.md](ENGINE.md) govern budget and provider composition. Example copy, initial dimensions, internal formats, and module layout can change without changing user behavior or ownership.

[Active memory tools](ACTIVE-MEMORY.md) (`--nunc-memory-tools`) share the commit path with manual edits. [Stable placement](STABLE-MEMORY.md) keeps unchanged M anchored; the Context tab reports the actual position or unknown, never an assumed tail. F/R/M are accounting categories, not send order. Current, Last main, and Last maintenance stay distinct. D is undelivered queued input, not everything after M.

### Pi 1.7 overlay and reporting

- The footer and open overlay share one saved-memory snapshot per refresh. F7 preserves supported source SGR styling but renders other source terminal controls inert; this does not change stored text. Short viewports reserve a selectable row even when an error is visible. Context message and block focus follow stable `entryId:messageIndex` source coordinates as history changes.
- Shutdown closes the overlay and settles its Pi `custom()` call, including when a save is still preparing. An occupied maintenance commit and an unconfirmed write require different recovery actions; budget rejection shows the candidate and limit token counts without discarding the draft.
- `contextSurface(pi, ctx)` selects the owner on a shared bus. Without a context, an unambiguous bus reply is required. Current `memoryIndex` is a zero-based insertion point in projected R; Last main uses a zero-based index in the normalized request transcript, including system messages. F shows the effective system prompt and active tools, with a separate system/tool transcript adjustment to reconcile the heuristic. A stream failure after Context delegation does not establish a local refusal or HTTP delivery.
- Last maintenance separates the organizing target, planning limit, and native save. Its cleanup report distinguishes persisted, applied, and unavailable decisions by reason and labels unconfirmed candidates separately from the saved checkpoint.

## 1. User Capabilities and Commands

The overlay has two tabs, Slots and Context. Browsing, searching, and read-only reports do not call a model. A confirmed edit or deletion can use one cleanup decision using the effective extraction selection under §5.4; it does not trigger compaction or send a user message. `/nunc status` and the old short report are retired, not aliases.

| Command | Behavior |
| --- | --- |
| `/nunc` | Open the TUI overlay on Slots. Outside TUI, print the same complete report as `/nunc details`. |
| `/nunc details` | In any mode, print slots, M occupancy, occupied/unconfirmed, current warning, full budgets including maintenance input, recent maintenance, and bounded diagnostics. |
| `/nunc model` | Report the effective maintenance model, thinking, selection source, and any extraction error. Works while busy and does not change session state. |
| `/nunc model <selector>` | Set a session-scoped maintenance and eligible UI cleanup override using `provider/model-id[:thinking]` or `session[:thinking]`. Invalid selections leave the previous override unchanged. |
| `/nunc model default` | Clear the session override and return to the configured selector or session default. |
| `/nunc compact-for <provider/model-id>` | Compact for a target model's capacity without switching the main model; see [targeted compaction](PI.md#targeted-compaction-before-switching-models). |
| `/nunc flush [<instructions>]` | Close a completed topic, consolidate M, and retain none of the delivered conversation. |
| `F7` | Open the TUI overlay without submitting the main editor draft. |

The `/nunc` description includes flushing a completed topic. Native completion offers `details`, `model`, `compact-for`, and `flush`; after `flush ` it leaves optional instructions free-form. In stock Pi 1.7.0, typing `/nunc model ` (including the trailing space) opens the `SelectList`; `Tab` accepts the highlighted item without submitting the command. The list offers ordered `nunc.models` presets, the configured selector if not already listed, `session`, and `default`; with no presets it also offers eligible registry models. When a candidate's maintenance input limit is below the estimated static demand at the main trigger, its description starts with `below trigger · ` so that the cue survives description truncation. This advisory does not change the item text or ordering, block selection, or apply to the `default` reset action. Unknown budgets have no annotation. For filtering, ordering, and other annotations, see [model command completion](PI.md#maintenance-model-command-and-completion). `/nunc compact-for ` completes fully qualified target identities from the current registry. Unknown arguments including `status` print `COMMAND_USAGE` without opening the overlay or sending a model request:

```text
Usage: /nunc [details | model [<provider/model-id[:thinking]> | session[:thinking] | default] | compact-for <provider/model-id> | flush [<instructions>]]
```

Flush sends frozen F/M, the entire delivered active window as B (subject to configured tool-result reduction and native image support), and optional instructions to the effective Role B route. It requires `ctx.isIdle() && !ctx.hasPendingMessages()`, no active maintenance or save, and a materialized persistent conversation. Pi may reject before entering the hook: the native message and prior record survive, with an optional effective `keepRecentTokens: 1` suggestion for the small-session case. Once entered, the hook's own diagnostic takes precedence over generic cancellation. See [Pi's flush command contract](PI.md#topic-boundary-flush) for the setting trade-off.

`CancelledBeforeHandoff` is distinct from `ConfirmedSaved` and from `PersistenceOrOwnershipUnconfirmed`. Pi's append is not atomic with Nunc's handoff; a later handler or writer can interfere after Nunc's hook returns, so an unconfirmed write may already have retired history. After native settlement the TUI presents the saved summary or reasserts the unconfirmed warning, avoiding erasure by normal chat clearing. An observer error after confirmation gives a separate warning, not a demotion of the saved checkpoint; an earlier throwing observer can still interrupt chat clearing.

Changing or clearing a model override is blocked during active maintenance or cleanup. It neither switches the main model nor writes settings, config, or session records. Read-only commands do not append session records. The explicit memory-write surfaces outside maintenance are manual overlay saves and enabled model tools. Only `ctx.mode === "tui"` supports the overlay; RPC `hasUI` does not imply a terminal overlay. There is no non-TUI manual write command.

Scope includes status, slot browsing/search/edit/delete, the Context tree, root Diagnostics, and recent observations. It excludes batch edits, undelete, permanent pins, AI auto-revision, cross-session memory, a settings editor, and maintenance scheduling.

## 2. Compact Footer

Use `ctx.ui.setStatus("nunc", …)` without replacing Pi's footer, adding a permanent widget, or changing another extension's status. The `🧠` prefix denotes working memory in a small space.

| Example | Meaning |
| --- | --- |
| `🧠 8·42%` | Eight saved slots use about 42% of the current M planning budget |
| `🧠 0` | No saved slots |
| `🧠 ↻8` | Maintenance in progress, including waiting for Pi to commit |
| `🧠 !8` | Diagnostic or unconfirmed save needs attention |
| `🧠 !8·roll` | Mechanical Window Roll saved unchanged M after extraction failed; retired history may need explicit reconciliation |
| `🧠 !8·cap` | Capacity advisory (`🧠 !N·cap` for N slots): insufficient extraction headroom, narrow post-compaction runway, or a main projection over its input limit; empty M shows `🧠 !0·cap` |
| `🧠 ×` | Current configuration or state is unavailable |

The footer shows only the highest-priority state: (1) unavailable (`error`), (2) occupied (`accent`), (3) mechanical fallback (`warning`), (4) unconfirmed save or operational warning (`warning`), (5) capacity advisory (`warning`), then (6) normal occupancy (`dim`). Symbols distinguish states independently of color. In the normal tier, an unknown ratio is `🧠 8·?`, not zero or the prior model's ratio. Empty M shows `🧠 0`; a zero budget shows `🧠 8` without division. Do not clamp overshoot to 100% (for example, `🧠 8·142%`).

The percentage is M occupancy, not Pi's overall context usage. H, model, detailed budgets, and diagnostics belong in the overlay or complete report. Refresh on session, model, maintenance, save, and observation events without polling, extra model calls, or animation. Drafts do not change saved counts. Recovery clears the current warning, not the diagnostic history. Overlay status includes slots, occupancy, occupied/unconfirmed, and the current warning summary.

The mechanical-roll indicator comes from the selected checkpoint projection, including `🧠 !0·roll` for empty M. It takes precedence over normal dim states and survives `ui.recover()`, native `session_compact`, and subsequent main delegation. Normal compaction or manual memory reconciliation clears it. The saved summary and visible carrier include the same notice for headless sessions.

`/nunc details` and F7 show `Mechanical fallback: active (RESPONSE: ...)`. Extraction remains `engine: fail` with its original stop reason. A successful mechanical save shows `native: saved` and preserved M/K in the after layout. The warning does not claim retired history was recorded in M; use `nunc_memory_read` / `nunc_memory_patch` to reconcile relevant retired history. Google maintenance uses constrained JSON-schema decoding without changing native thinking. Capacity/provider failures still cancel and identical calibration evidence is not appended again.

Pi's default footer combines and truncates status items. A custom footer must consume `getExtensionStatuses()` to display them; Nunc does not seize the footer to force visibility.

## 3. Overlay and Slots

### 3.1 Shared Layout

The design uses a centered dialog with rounded border, one-column padding, light shadow, search and list above, and details below. Suggested dimensions are 90% width, at most 90% height, and margin 1. Within the same terminal size, keep the panel height, divider, and bottom hints stable as selection, tab, search, or edit/confirmation changes. Pad unused list and preview rows. Long previews show current and total line counts at the divider. On short terminals, remove the frame when fewer than five overlay rows fit. Keep the current state and selected item visible in browse, and the title and exit hint visible in edit and confirmation. At 90 columns by 8 or 9 rows, reserve a preview row for paging to the end of a slot or Context item instead of showing the search field. Pending edits and deletions show `Saving…` and the key that cancels the entire save.

Use the current Pi theme and native `Input`, `SelectList`, `Editor`, and Markdown components. Respect display width, ANSI-safe cropping, wrapping, and invalidation so theme changes do not leave stale colors. Forward focus to inputs and support IME, paste, and native cursor operations. Cropping affects only the preview, not memory or real context.

```text
╭─ Nunc ──────────────────────────────────────╮
│ [Slots]   Context                           │
│ Ready · Current warning: none · 8 slots     │
│ Search…                                     │
│                                             │
│ › s12  Keep Node 22 compatibility            │
│   s15  Do not retry a successful upload      │
│   s19  Windows path handling is unverified   │
│ ─────────────────────────────────────────── │
│ s12                                         │
│ Keep Node 22 compatibility. A passing Node   │
│ 26 check is not proof of Node 22 support.    │
│                                             │
│ ↑↓ select · Enter edit · Ctrl+D delete       │
│ Tab switch · Esc close                      │
╰─────────────────────────────────────────────╯
```

Values and contents are illustrative. The browse header puts the concise state cue and `Current warning:` before optional slot, memory, and cleanup counts, so narrow or short views keep the status visible. The overlay and `/nunc details` use the same warning priority: transient operational warning, extraction route fault, headroom advisory, runway advisory, main-projection advisory, then `none`. The main projection compares an estimate with the selected model's input limit; it does not describe the next provider payload or latch an operational warning. The Diagnostics node shows history only; a historical entry does not become a current warning. If the inspector cannot refresh, the overlay shows `Unavailable` and the read error rather than marking retained data `Ready`. A successful refresh restores the live state.

### 3.2 Interactions

- `/nunc` defaults to Slots. Tab switches tabs in browse mode and is left to the native editor while editing (for example, for completion). Navigation, confirmation, and cancellation use injected bindings and matching hints.
- Search slot ID and text. Selection previews the full body with themed native Markdown (lists, emphasis, code fences). Rendering never reformats saved or editable text. In Slots and Context, PageUp/PageDown and wheel scroll to the last line; Alt+wheel scrolls by page. Normalized wheel events use host logical line counts; raw SGR/X10 defaults to three lines. Mouse click/motion sequences do not enter the search input. Slots have only `id`/`text`; do not invent provenance, confidence, creation dates, or expiration.
- Enter opens multiline editing. Use the native Pi Enter save, Shift+Enter newline, and Esc cancel defaults or configured equivalents.
- Ctrl+D deletes the selected slot only in the list, after confirmation showing ID and excerpt. Editor deletion still deletes text. Empty text is invalid; deleting a slot requires the explicit command.
- Failed saves keep drafts; on success, return to a sensible neighboring selection. Distinguish no search matches, no slots, no observations, and invalid configuration.
- Escape cancels the innermost edit or confirmation first, then returns to the list or closes the overlay. A changed draft requires explicit discard; resize or tab change cannot silently drop it.
- Opening/closing or nesting UI preserves the main draft. Closing the overlay does not abort the background agent; normal Pi cancellation is available afterward. Dispose subscriptions and temporary state on close or session teardown; do not reuse destroyed components.

## 4. Context: Current Layout and Recent Observations

### 4.1 Granularity

Slots and Context share a versioned view. The default Current projection displays F/R/M with size estimates, numbers, and unknown markers. M entries can jump to the relevant slot. The built-in Legend defines:

- **F (Fixed):** Effective system prompt and available tool definitions; this can change with model or configuration.
- **M (Memory):** Effective structured working-memory slots and budget; main requests carry current memory needed beyond the recent window, independent of message count.
- **R (Raw history):** Delivered original history still active, with `R = B | K` when frozen for maintenance. Saved cleanup may change projected tool bodies without changing originals.
- **B (Retiring):** Earlier prefix selected by the actual maintenance cut, not a forecast.
- **K (Kept):** Recent retained suffix of real history; empty for a flush. Later main requests continue with effective M, any K, and new deliveries.
- **D (Queued):** Undelivered inputs under native Pi scheduling; not R or maintenance source before delivery.

| Level | Display |
| --- | --- |
| F | Effective system prompt and tools, expandable with counts and estimates |
| M | Effective memory, slot count, and budget usage |
| R | Delivered active history |
| Message | Order, role, estimated size, and short preview |
| Content block | Expand actual text, readable thinking, tool calls, tool results, images, and other parts on demand |

Count messages and blocks separately (for example, `26 messages / 41 blocks`), without treating slots or tools as message blocks. Pair actual tool calls and results without moving, copying, or hiding request elements. Long bodies remain available without opening retired history or external log attachments.

Images use the same planning estimate as the request: explicit `budget.imageTokens` or Pi's heuristic (1,372 per image on the 1.7.0 baseline), plus framing. A missing override is not unknown; the estimate is neither exact usage nor an upper bound. Unknown block types remain unknown.

### 4.2 Three Observation Scopes

1. **Current projection:** Delivered state and effective F/R/M on the selected path, without claims about later context/system/payload hooks.
2. **Last main:** The request as observed by Nunc, with model, time, and scope. A local refusal is not sent or completed. Show only lifecycle evidence actually observed.
3. **Last maintenance:** Frozen B/K split, before/after layouts, and outcome. A candidate is not a save. Native events determine whether Pi saved it. Cancelled or unsaved failures show no committed after layout. A saved mechanical fallback reports preserved M/K separately from failed extraction.

Do not predict a future B/K split or count undelivered D. Last main F/R/M describes the observed Context. Later serialized changes are reported under Payload as mode, categories, and charged growth, not appended bodies, message blocks, maintenance source, or persisted M.

Keep recent observations in memory for the current session/path; old observations retain their model label after a model switch. If none applies after switching path/session or reloading, say so instead of borrowing another branch's record. Collect before-layout evidence at freeze, not by rereading retired history. Do not add persistent payload logs or emit full bodies, headers, credentials, or private environment in events or notifications.

The root Diagnostics node and text report share a bounded diagnostic buffer that does not include the report itself. Recovery clears the current warning, not historical diagnostics.

### 4.3 Estimates and Budgets

Follow [ENGINE.md](ENGINE.md) for accounting:

- Component estimates are `pi-heuristic`: Pi's text estimate (UTF-16 length / 3.5), existing framing, and image estimates. This is not a tokenizer, hard bound, or `utf8-upper-estimate-v1`.
- M and maintenance candidates use actual carrier estimates. Main estimates can be `pi-usage-backed` under compatible model/F/tools/history. A memory-only save retains compatible U with old M already included; charge only the positive growth or full carrier if the prior request had none, not a second full M.
- Show fresh breakdown and usage-backed total separately when they disagree. Do not distribute measured totals among blocks artificially. Report request/framing and unallocated overhead separately and count F/M envelopes once.
- Mark unavailable image estimates `unknown` and totals incomplete when necessary. Unknown browsing data does not bypass media or capacity checks at send time.
- Provider usage belongs to the matched request. Cached tokens count toward occupancy; missing/unreported is not zero. Usage is not a billing receipt.
- Distinguish model window, input plan, H, M budget, output planning reserve, and actual cap. Preserve `nativeOutputReserve` and Pi output/thinking. A Nunc estimate and native clamped cap jointly promise no exact fit.
- Automatic capped extraction uses a `min(8192, model.maxTokens)` initial planning floor, subject to the effective output capability. An uncapped native route has no wire cap, even when there is a planning reserve; authorization still covers the full native capability.
- `Current budgets` shows a static trigger-budget comparison only when the estimated token demand at the main trigger exceeds the current maintenance input limit. No comparison is shown when that condition is absent or cannot be evaluated; omission is not a claim that headroom is sufficient. The measured `Normal-trigger headroom`, `Candidate post-compaction runway` forecast, and input/output plan overruns remain under `Last maintenance`. Flush omits rolling headroom and `reserveTokens` advice, including measured health advice, while still showing actual full-to-selected input and the independent F + M runway forecast. Static rolling advice remains independent. `normalExtractionAtTrigger` is advisory, not a veto of fitting manual/overflow maintenance. If `suggestedReserveTokens` is `undefined`, show insufficient headroom without a numeric reserve recommendation; a workable reserve may not exist for this model pair. The UI does not change H or settings.

`/nunc details` and the F7 `Context` tab use the same `ContextSurface` fields and keep model roles distinct in `CurrentContext` and `LastMaintenanceContext`:

- **Role A — main session:** `model`, model window, Pi trigger H, main admission, ordinary M/K planning and post-compaction runway. These belong to the main session, not the extraction provider. For a confirmed ordinary rolling save, `First post-compaction main request` separately shows provider-reported context input, the actual route's effective trigger and the signed margin, or marks them unknown. It does not replace the `Candidate post-compaction runway` forecast or measure live headroom or F. A usable first completion updates the existing runway advisory; it does not create a second warning episode.
- **Role B — extraction:** Report the effective `extractionModel` and `extractionThinking`, selection source (`session override`, `configured`, or `session default`), and extraction input limit, output reserve/cap, and status. Current reports the live selection; Last maintenance preserves the source and effective selection from the attempt. Attribute measured usage and extraction errors to this role. An `extractionError` makes the affected Role B budget/status unavailable; it must not hide valid Role A metrics, M occupancy, or the current projection.
- **Role C — optional target:** `target` in a targeted maintenance observation describes the destination model and projected fit. It is neither a dispatched request nor a change to the current model. The frozen record retains the identities from the attempt; the Current view describes current settings.

Unknown, no model, uncapped (`none`), and known zero are distinct. Last maintenance shows observed `stopReason` or unknown, separately from engine and native save. `LastMaintenanceContext.accounting` shows organizing target/reserve/explicit hard max, output plan/wire cap, full-to-selected input, frozen `extractionInputLimit`, trigger advice, and input/output plan overruns. Reported output includes reasoning and JSON framing. Preserve model/time/scope and distinguish a candidate from a native `saved`, `pending`, or `failed` outcome. Reports never record themselves as diagnostics.

## 5. Manual Memory Commits and Compatibility

### 5.1 Ownership

Pi alone persists sessions. Save the full revised M and only the version/provenance needed for recovery through public `pi.appendEntry()` as a native CustomEntry. Do not store another K, rewrite JSONL, or add a database, dual-write ledger, or hash/CAS protocol. Private formats can change without changing behavior.

The Pi projection alone resolves effective M from the latest selected-path checkpoint plus applicable later manual revisions. UI, main context, and maintenance read the same M. Manual entries are neither R nor extra outbound messages. Main projection updates the single carrier without changing K or original bodies. Keep existing checkpoint summary/details consistency checks; do not pose a new save as an in-place edit of an old entry.

The next maintenance freezes and absorbs M into a native CompactionEntry. Earlier absorbed revisions cannot override that checkpoint. Resume/reload/tree/fork/clone follow the selected path; new starts empty. Selecting a point before an edit restores its old state; normal resume after the edit must not revive deleted slots. Untouched slots and their relative order remain unchanged, and an edit retains its slot ID and existing counter semantics.

Deletion changes current M, not old JSONL. It does not ban future extraction from valid evidence, and edits are not permanent pins.

### 5.2 Visibility, Concurrency, and Errors

A successful save affects the first subsequently constructed request. Already constructed or sent requests are not aborted, replayed, or stripped of valid receipt eligibility. New requests use compatible R-prefix usage and the current M growth calculation.

Manual saves and maintenance exclude each other from freeze through native success/failure. Drafts can still change locally. Never unlock when an engine candidate returns while Pi's commit is pending. Ordinary agent runs do not lock editing throughout; commit only occupies validation and append, with no background save queue.

Bind the revision to the read session, selected path, and effective memory state. Detect relevant changes without hashing, disk CAS, or rejecting unrelated extension entries. Revalidate against current budgets if model, tools, or config changed.

| Result | User and state behavior |
| --- | --- |
| Saved | Refresh tabs/footer from the saved view; §5.4 is the only eligible pre-save model call |
| Saved with warning | Keep the acknowledged save, show its warning once in the browse frame, and retain it in Diagnostics; a failed inspector refresh does not turn a committed save back into a draft |
| Cancel / invalid | No append or M change; failed save keeps draft and reason |
| Revision conflict | Keep draft and require reconciliation rather than overwrite |
| Maintenance occupied | Keep draft; wait for maintenance without aborting it |
| Over budget | Show limit and candidate estimate; do not truncate or evict other slots |
| Pi write error | Show save unconfirmed. Do not auto-retry or claim in-memory state stayed unchanged; reconcile native state first |

Shortening and deletion may reduce already over-limit M incrementally without first fitting the entire main request or H. No manual change moves K. Keep diagnostics and normal actual admission if still oversized. Growth must fit a known current limit. Validate whole slots under the existing contract, without arbitrary character or count caps.

### 5.3 Migration and Unload Limits

Existing sessions need no rewrite; legacy third-party summaries still use the legacy slot reader. **Manual changes not yet absorbed by the next native compaction require current Nunc to take effect. Stock Pi or older Nunc reads the last native summary.** Loading current Nunc again on the same path restores applicable manual revisions. State this limit where manual saves are documented and offered.

This is the trade-off for immediate saves without requiring a model. Historically, Pi 0.85.1 `compact()` aborted first and could reject short or already-compacted history before the hook. Compaction is not a reliable per-edit save operation. Do not patch Pi core, replace its launcher, rewrite JSONL, or force compaction to eliminate this limitation.

### 5.4 Tool-result Cleanup on Save

Pi `nunc.toolResultCleanup` defaults on, independent of `memoryTools`. Turning it off restores active original bodies, which may increase the next request beyond capacity. Context and details distinguish the setting, saved decisions, effective projection, candidates, and reasons decisions cannot apply. `nunc_memory_read` can recover active originals by `originals` reference without running the tool again.

After confirming an edit/deletion, eligible semantic candidates can trigger one decision on the effective extraction model with the saving indicator. The F7 `prepareSave` result forwards the exact advertised `semanticCandidateScope` with the model edits to the save path so validation cannot grant edits outside that scope. Escape cancels the whole save and keeps the draft. The cleanup-only response must have empty add/update/remove: even a nonempty update with identical text is invalid. An extraction configuration, authentication, execution or timeout failure still saves valid user-selected M, skipping model-dependent cleanup and showing a warning; an out-of-scope edit is not applied. Session, path, model, settings, or revision changes refuse a stale commit and require review of the draft. Do not replay an unconfirmed native write. Pi keeps original results; after unloading Nunc, the larger raw request may not fit.

## 6. Implementation Boundaries

| Owner | Responsibility |
| --- | --- |
| UI | Read-only view, selection, search, draft, and single-slot edit/delete intent; no independent effective M |
| Pi adapter/projection | Effective M, revision, native saves, maintenance coordination, and shared views |
| Main/maintenance observations | Scoped data from existing observation points, without changing classification, delegation, payload, or return |
| Engine/accounting | Memory validation, rendering, estimates and budgets; no TUI dependency or session writes |

`memorySurface(pi)` and `contextSurface(pi)` are `pi-nunc/pi` consumers on the public loader bus, not a new host or write command. `memorySurface.read(ctx)` returns `{revision, memory, status, budget, contextLayout}`. The revision binds session, applicable checkpoint/manual head, and read leaf; unrelated forward appends on the same path can still apply, but switching to a sibling path conflicts even with the same checkpoint. `status.occupied` spans freeze through native settlement. `status.unconfirmed` means a native append advanced memory without confirmed persistence; a read or resource `/reload` does not reconcile disk. Use `switchSession`/resume of the same file before another write. `budget` uses current model/F/tools/config with explicit unknown status; `contextLayout` gives slots, active entries, and latest checkpoint ID. `replace(ctx, revision, slotId, text)` and `delete(ctx, revision, slotId)` append private `nunc.memory` through public `pi.appendEntry()` and return success or `invalid`, `conflict`, `occupied`, `overbudget`, `unknown-budget`, or `unconfirmed`.

`contextSurface.read(ctx)` returns a detached `{current, lastMain?, lastMaintenance?}` using the same memory revision, slots, budget, and status. Editing a returned view does not mutate observation state; later events do not mutate old views. `current` includes effective F (system and readable tool definitions), M/R, counts, associations, framing, and estimates, not subsequent hooks. Present model window, H, M plan, main limit, maintenance input, output reserves, and cap separately. An uncapped extraction cap is `null`; an unknown main cap is not an observed absence of a cap.

`lastMain` records the current `delegate`/`reject`, model and time before layout details. A failed layout is `layout.unavailable` with unknown fields, not the prior successful observation masquerading as current. `payload` reports mode/categories; positive `chargedGrowthTokens` are also `unallocatedOverheadTokens`, one charge not two. `initialMetadataTokens` is separate. Refused is not sent, and delegated is not HTTP success.

`lastMaintenance` freezes F and delivered R; B/K comes from actual extraction observations, including pending/RESPONSE failure where a cut exists, not another split. Like the public `MaintenanceEvent` observations, `LastMaintenanceContext` records `retention` even on applicable failures. Cut/candidate `firstKeptEntryId` values are `string | null`: both details and F7 show an observed flush as `B <N> · K 0 · firstKept none`, but an unobserved cut remains unknown. `engine` success is a candidate, invalid handoff is `invalidated`, and `native: saved` alone supplies `after`. Failure, cancellation, and an unconfirmed write have no `after`. Apply the session/path/model-label rules in §4.2. `read` never writes, makes model calls, or triggers compaction. Observation errors do not affect dispatch. `nunc:admission`, `nunc:maintenance`, and diagnostics contain no bodies, headers, or credentials. Footer, tabs, and reports share the surfaces and diagnostics rather than saving a separate `lastAccounting` or rereading configuration independently.

Read-only observation cannot block a legal request; label unknowns. Keep cooperative provider chaining, independent passthrough, one-shot maintenance binding, native payload composition, cancellation, and media/output protections. Do not restore old main-request tickets, a blanket main mutation ban, or an extension allowlist.

## 7. Verification and Evidence Boundaries

Verify:

- Stock TUI footer coexistence, tabs, search/preview/edit/confirmation, sensible selection after save, short/narrow windows, long bodies, international text/IME, paste, theme, resize, nested focus, and Escape. PTY input does not prove IME candidate placement; supplement with manual observations rather than a text assertion.
- Current vs Last main vs Last maintenance; F/R/M, counts, tool links, wrapping, fresh vs usage-backed, unknown media, no record, local refusal, extension additions, and undelivered D. Main observations never populate extraction sources.
- Native completion of `details`, `model`, `compact-for`, `flush`, model presets and fallback candidates, and fully qualified target registry IDs; `status` remains unknown. Verify selection inspection, rejected updates preserving the override, clearing to configuration or the session default, and session scope across reload and session changes. Non-TUI bare `/nunc` and `/nunc details` give the same report with no read-only model/compaction/write effects. Manual saves produce only the expected record. TUI covers commands, Diagnostics navigation, and short layout.
- A first new request after save has the only effective M; K, queues, main draft, and in-flight requests do not change. Cover reload, restart, new, branch/resume, and later compaction without resurrection of prior revisions.
- Freeze-to-native-commit races, revisions, changing model and budget, shrinking over-limit M, invalid empty text, cancellation, append errors, and retained drafts. Candidate observation is not a save receipt.
- Role A/B/C attribution in Current and Last maintenance, extraction errors that leave valid main metrics visible, absent reserve advice, exact save-candidate scope and save-with-warning. Also check affected native provider, append, usage attribution, media, tools, capacity, and cancellation regressions, plus the applicable integrated test inventory. Historical test counts are not targets.

Use actual stock Pi, synthetic sessions, and controlled services to prove mechanical behavior. Component/RPC checks do not replace stock TUI. Tracked source/tests/runners must not depend on other projects' absolute paths. Reuse relevant evidence; UI and doc edits do not by themselves warrant paid live reruns.

## 8. Reference Points

- `src/index.ts`: commands and maintenance lifecycle. `src/pi/projection.ts`: active path and M. `src/pi/admission.ts` and `src/pi/payload.ts`: native composition observations. `src/engine/{types,memory,accounting}.ts`: memory and budgets.
- Supported baseline: public Extension API and TUI in Pi `^1.7.0`, developed against 1.7.0, including `appendEntry()`, `context`, `context_with_system`, and native compaction events. Use the selected public types and source if installed documentation differs.
- The layout draws on native selector, Markdown preview, and reader patterns; no external extension is a build dependency or compatibility requirement.

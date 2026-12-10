# Stable memory placement and rolling history retention

**Status: Stable layout and observation support are implemented.** The default `rolling.keepRecentFraction: 0.5` is set in `src/pi/config.ts`. Main requests use a process-local anchor for unchanged memory: `F | R_before | M | R_after`. Actual model cache and task-quality observations use the downstream `verify-live` m1–m4 entry points.

This layout supersedes placing M at the tail of every request. CRUD, CAS, persistence, budgets, and Pi ownership are unchanged. For live model tests, prefer Gemini, use GPT Luna only within explicit bounds, and do not call Astra on main, maintenance, or observer paths. Historical Astra evidence remains usable within its original scope.

## 1. Goals and Rationale

Keep rolling context, persisted memory, and normal memory patches while:

1. Avoiding cache loss caused by moving unchanged memory on every request.
2. Freeing more room per compaction to reduce retained context size and compaction frequency.
3. Preserving real history, tool associations, CAS protection, capacity checks, and native Pi scheduling.

The `0.5` ratio is an engineering trade-off, not a proven optimum. `src/pi/projection.ts::withEffectiveMemory()` reuses a process-local anchor when rendered content is unchanged and the path and boundary are still valid. Appending ordinary history does not move M; the first projection or a content change establishes an anchor at the current request's last legal boundary.

| Historical observation | Result and scope |
| --- | --- |
| Astra session with normal injection | Input 236,686; cache 20,992; observed history cache was zero |
| Same session with only the final M temporarily omitted | First turn remained cold; next two hit rates were 99.71% and 99.76%; no real history or persisted memory was removed |
| Large moving M compared with the same fixed M | Moving layout had zero cached tokens for three turns; fixing the position restored high hits |
| Astra/xhigh/SSE, roughly 17k input, fixed M | Cache `0 -> 17,024 -> 17,024` |
| Luna/SSE, roughly 146k input, M updated and moved on turn 4 | Cache `0 -> 146,176 -> 146,176 -> 0 -> 146,176 -> 146,176` |
| Per-turn changing marker after moving M | No cache improvement |
| Marker-only requests to Luna and Astra through Codex | Both rejected `prompt_cache_breakpoint` |

These observations do not establish the backend lookup algorithm, promise only one cold turn after a patch or sustained hits after restoring injection, or demonstrate task quality with the full extension set. Historical model names identify evidence, not authorization for new Astra calls.

## 2. Request Layout

### 2.1 Keep unchanged effective memory in place

Former moving layout:

```text
Turn 1: F | R1 | M
Turn 2: F | R1 | new history 1 | M
Turn 3: F | R1 | new history 1 | new history 2 | M
```

Stable layout:

```text
Turn 1: F | R1 | M1
Turn 2: F | R1 | M1 | new history 1
Turn 3: F | R1 | M1 | new history 1 | new history 2
```

In general, `F | R_before | M | R_after`, where `R = R_before + R_after`. The two sides describe delivered history, not a second history store. D still denotes undelivered queued input; once delivered it belongs to R.

- Use exactly one carrier for nonempty M. Empty M alone adds no carrier; the mechanical-roll notice can still require one.
- Keep the sent content and relative boundary stable without requiring permanent JavaScript object identity.
- Keep the user role and reference-only semantics; do not elevate the carrier to system/developer instructions or pose it as a new task.
- Do not append the carrier to the session, add an agent turn, or embed timestamps, randomness, or the CAS revision.

### 2.2 Replace and relocate after a content change

If new history 3 includes a memory patch call and its complete tool result:

```text
Before: F | R1 | M1 | new history 1 | new history 2
After:  F | R1 | new history 1 | new history 2 | new history 3 | M2
Later:  F | R1 | new history 1 | new history 2 | new history 3 | M2 | new history 4
```

The first request using new content establishes the anchor at its last legal boundary. Later requests do not choose a new tail boundary on every turn. Replace only the old request carrier; do not delete or rewrite real history or persisted memory. In-flight requests keep their own sent snapshot and position. UI reads cannot establish or advance an anchor.

## 3. Separate Revision, Content, and Position

The CAS revision includes `sessionId + checkpointId + manualMemoryHead + leafId`. Ordinary history growth changes `leafId`; the full revision is neither a content version nor an anchor invalidation key.

| Decision | Evidence | Purpose |
| --- | --- | --- |
| Content change | Rendered `renderMemory(slots)` as sent | Whether to replace M |
| Placement validity | Selected path, visible history, surviving anchor, legal message boundary | Whether to relocate |
| Write conflict | Existing `memoryRevision()` and `revisionApplies()` | Whether to allow a commit |

Compare the actual sent content, including slot IDs, order, and bodies, not semantic similarity. `nextId`, the manual head, and the full revision can change without changing sent memory. A checkpoint change requires position revalidation, not automatic relocation or a content-change assumption.

Even a no-op patch must pass CAS. Existing compatible same-path ancestor leaf revisions remain valid; stale memory heads, branch conflicts, and other existing conflicts still reject. Invalid, conflicted, cancelled, and content-neutral updates do not relocate M.

## 4. Anchor Ownership and Lifecycle

### 4.1 Ownership

The Pi projection adapter alone owns the process-local anchor, scoped to `(sessionManager, sessionId)`. Two managers do not share an anchor just because their session IDs match. The native checkpoint and applicable manual records on the selected path remain the authority for persisted memory. Admission consumes a constructed snapshot, UI reads content and position, and Engine owns no session anchor. No new persistent store, migration entry, or cross-session memory registry is needed.

### 4.2 Branch Changes, Compaction, and Resume

Check whether the anchor belongs to the current session and path, whether its real history is still visible, whether the insertion boundary remains legal, and whether rendered memory changed. Keep a valid anchor; otherwise establish a new legal one, including after resume if none is available. Ordinary appends do not invalidate it. Rebuilding can require cache warmup; no warm-cache guarantee spans a restart.

Pi's `buildContextEntries()` places the latest compaction first, so its raw array index is not chronology. Validate against native selected-path semantics; do not reconstruct current requests from retired bodies or external logs.

A [retain-none flush](RETAIN-NONE-FLUSH.md) invalidates the old history anchor because no prior R remains active. Native `session_compact` invalidates main usage receipts as for rolling maintenance. On the next ordinary turn with a single new user prompt `U_1`, the post-hook conversation is `[U_1, carrier(M)]` anchored at `U_1` when M is nonempty, or `[U_1]` otherwise; no old summary or retired message is carried forward. Cooperating hooks and independent admission retain their existing contracts.

### 4.3 Mapping Actual Hook Input and Handling Failure

Pi's `emitContext()` first uses `structuredClone(messages)`, so session-to-hook object identity cannot locate anchors across requests. Validate correspondence with the actual hook input, preserve messages and transformations from other extensions, and do not reconstruct the whole request from session entries or guess a boundary from duplicate text.

Reuse only a uniquely matched boundary of a complete native message unit on the selected path. Unmapped, partially mapped, or ambiguous boundaries rebuild at the last legal boundary of the actual input while preserving extension messages. An empty set of source IDs does not prove path validity. If compaction retires an earlier prefix without destroying the mapped boundary, M can keep that boundary at a lower absolute index. UI reports unknown when source correspondence is missing.

When legal tool association cannot be confirmed, follow the existing error path rather than dropping M, real history, or results to continue. Missing receipt provenance alone does not make messages illegal: estimate the actual complete Context afresh. Recovery, capacity refusal, and cancellation keep their existing owners.

## 5. Tool-Call Boundaries

Never place M between an assistant tool call and its matching result. Calling `legalCuts()` only after insertion is not sufficient; final association validation may accept this sequence:

```text
assistant(toolCall) | user(M) | toolResult
```

Pi's `transform-messages.js` can interpret the intervening user message as an interruption and synthesize `No result provided`. First find a boundary in real history with no pending calls, then insert M. For parallel groups wait for every result, not just the patch's result. A patch's persisted entry is not an insertion point; its result may not have arrived.

Verify actual serialization: one-to-one calls and results, full preservation, and no synthesized missing result due to M. An internal association table alone is not enough.

## 6. Shared Layout Consumers

Projection supplies a single request-local snapshot: actual message sequence, effective M, explicit nullable carrier position in the converted messages, and all real history excluding the carrier. Recognize the carrier by source association, not by finding Nunc in the text. Compare the independent content snapshot too, so a later hook mutating the same object cannot pass unnoticed.

| Consumer | Responsibility |
| --- | --- |
| `src/pi/projection.ts` | Anchor, rendered content comparison, carrier replacement, legal placement, and path validation |
| `src/index.ts` | Same snapshot for projection, binding, and delegation, plus patch tool guidance |
| `src/pi/admission.ts` | No tail assumptions such as `.at(-1)` or `slice(0,-1)`; retain source, model, signal, one-shot, and content checks |
| `src/pi/context.ts` | Account for all R, not the first `rCount` messages |
| `src/ui/context-tree.ts` and other UI consumers | Show actual position and separate Current, Last main, and Last maintenance |
| `src/engine/accounting.ts` | Count all R and one M; use effective position when order matters |

F/R/M categories are not send order. Current describes the current projection, not later hooks. Last main uses that request's own M and position rather than rereading M on completion. Report unknown position rather than assuming the tail.

## 7. Budgets and Usage Receipts

### 7.1 Count all real history

`R = R_before + R_after`. Moving M changes relative placement, not real input or the history budget. `requestTokens()` sums message contributions; position by itself does not change that estimate. Request construction, budgeting, and UI count the same effective content once, without the old carrier or any missing history before M. Engine does not need session lifecycle state for this.

For retention and maintenance forecasts, a compatible native encrypted-reasoning reply uses the existing wrapper cost plus `max(visible content estimate, applicable original output)`. Charge once per reply, not by signature length or reasoning-item count. If original output is missing, normalized to zero, invalid, or inapplicable, use visible estimation and mark it incomplete. Signatures not replayed across models do not add proxy cost. Do not infer the server turn from the last user in R; M position does not change this planning sum.

Generated output is not an exact measure of future replay. An unknown rendering mode yields a partial planning value. UI separates visible contribution, planning proxy, admission, and provider usage. This does not alter fresh/trailing admission, receipt accounting below, hard capacity, retention fraction, or scheduling. Actual post-compaction input/cache, runway, and continuity require authorized observation. Maintenance uses its existing M/B/K extraction protocol, not the main carrier layout.

### 7.2 Single-count working memory in usage receipts

```text
usage-backed input
= measured U from the matched request and response
+ estimated real history after its response anchor
+ additional M occupancy
+ configured extras and metadata
```

U includes old input/cache and output, including reasoning. Receipts bind sent `mContent` and `mTokens`. With unchanged rendered M, additional M is zero. Changed content charges only `max(0, currentMTokens - sentMTokens)`; a receipt sent without M adds the full current carrier. Empty M contributes zero. Shrinking or removing M never subtracts estimated old occupancy from U. Do not add F or the response anchor again, or recursively use a Nunc estimate as U.

Keep model, effective F/tools, real-history prefix, successful response, and payload binding checks. Missing association requires fresh whole-Context accounting. Completion records the sent M snapshot without rereading current M. M-only edits preserve compatible receipts; lifecycle and configuration invalidation remain unchanged.

Placement and revision alone do not change rendered-content comparison. Provider cache reuse and local receipt reuse are separate claims. Estimates are not tokenizer upper bounds. Pi's `previous_response_id` consistency checks, native output sizing, maintenance admission, and cancellation protections remain unchanged. See [main admission authority](CAPACITY.md).

## 8. Rolling Window Retention Ratio

`rolling.keepRecentFraction` defaults to `0.5`. Planning uses actual history size, a soft target where applicable, and feasible growth room:

```text
retained-history target
= min(fractional target combined with host minimum, rolling.targetTokens soft target, feasible kept history after reserving growth)
fractional target = floor(keepRecentFraction * min(current history occupancy, max(0, available - memoryReserve)))
memoryReserve = max(memoryLimit, estimated saved M)
memoryLimit = min(advisory reserve, memory.targetTokens ?? 8192)
```

| Available | Memory reserve | Fraction | Kept target |
| ---: | ---: | ---: | ---: |
| 220,000 | 22,000 | 0.67 | 132,660 |
| 220,000 | 22,000 | 0.5 | 99,000 |

This assumes history fills the available budget and no soft target tightens the result. With neither rolling setting explicit, the soft target follows host `keepRecentTokens` when greater than one; synthetic floors of one or less use `min(32768, max(1, floor(triggerTokens * 0.15)))`. An explicit fraction alone has no such soft target, and positive `rolling.targetTokens` supplies an override. The target guarantees neither cross-model fit nor semantic quality.

Low-water maintenance uses the actual history base so a manual `/compact` need not keep almost everything just because a large window is not full. Host minimums, whole legal message units, and frozen cut rules still apply. The result is not necessarily half; when nothing legal fits under the target, the existing smallest feasible above-target suffix rule applies.

The example 22,000 is a planning reserve, such as saved M occupancy. The default organizing target is 8192. Required items may exceed the target and reduce K room next time, without moving this cut or retiring extra source after extraction. Explicit `memory.hardMaxTokens` still binds and can block maintenance. Necessity is reassessed against each turn's objective and completion evidence, not permanently pinned.

The illustrated target drops by about 25.4%; that percentage does not carry over when history or the soft target binds. Different fractions can produce the same legal cut. Pi's trigger, scheduling, and explicit overrides are unchanged; Nunc does not rewrite settings.

Five historical post-compaction first requests measured 156,501, 160,877, 177,544, 209,539, and 220,187 input tokens on different inputs and occasions, not a controlled fraction comparison. Use provider usage to verify outcomes, and distinguish estimates and logged `tokensBefore` from measured input. With the same trigger, context can still grow back to the old high-water mark.

## 9. Memory Patch Tool Guidance

In addition to content, authority, CAS, and recovery guidance:

> Update memory only when information that needs to persist materially changes. Batch settled changes that can be committed together. Avoid redundant writes, cosmetic rewrites, and updates that merely log each step. A memory change can require subsequent requests to warm their cache again; do not delay necessary saves, corrections, or removals for this reason. Nunc manages placement, so do not delete and reinsert memory to move it.

There is no fixed call frequency, cooldown, or turn quota. In one 100-request sample only three requests followed an effective memory change; it does not justify imposing a lower patch frequency. This guidance neither promises caching gains nor grants notes instruction authority.

## 10. Compatibility and Non-Goals

- Keep `Memory`/`Slot` persistence, slot IDs, order, `nextId`, and CAS.
- No JSONL rewrite or migration entry for placement; normalize old checkpoint summary carriers idempotently on each request.
- Do not remove old memory reads, patches, or results from real history.
- No explicit cache marker or production dual-layout switch; moving M is a comparison baseline only.
- Pi still owns authentication, transport, tool execution, queues, compaction triggers, and retries.
- Keep README, [PI.md](PI.md), [UI.md](UI.md), and [ACTIVE-MEMORY.md](ACTIVE-MEMORY.md) in sync, separating implemented behavior from proposed changes and evidence.

## 11. Acceptance and Model Testing Boundaries

### 11.1 Layout, Revision, and State

Verify at least:

- Appending history changes the full revision but not the sent content or relative memory boundary.
- No-op, invalid, conflicted, or cancelled patches do not relocate; no-op patches still honor CAS. Compatible ancestor leaves still work and stale heads and cross-branch writes still fail.
- Changed content replaces the old carrier once and then remains stable; empty-to-nonempty and nonempty-to-empty work.
- Branch changes, compaction, and resume preserve valid anchors and establish legal positions when an anchor is missing or invalid.
- In-flight old and subsequent new snapshots stay separate. Clones, transformations, and other hooks do not cause misidentification, invalid receipt reuse, or real-history loss.
- Parallel tool groups stay intact, with no synthetic missing results. Admission, receipts, budgets, and UI handle mid-history M. Real user messages resembling M remain R.
- From the real loader/context hook through native serialization, verify unique M, actual placement, real history, and tool association; do not loosen `previous_response_id` checks.

Replace obsolete tail assertions with stable-position and actual serialization checks, not new expected output that masks content or state errors. The scorer removes the uniquely bound M from actual Context, independently verifies calls/results and no pending calls at the insertion point, and excludes positions immediately after a `toolResult`. Moving controls verify the last legal boundary each time; fixed runs verify stability within a content epoch and the last legal boundary at the start of a new epoch. Neither requires the physical end of the messages. Unverifiable evidence does not pass; the 17,000-input floor and warmup counts for both arms remain. Use the applicable offline, full-inventory, and actual Larva composition checks in [DEVELOPMENT.md](DEVELOPMENT.md).

### 11.2 Cache and Memory Use

Compare moving and fixed M with actual input/cache usage, model, effort, transport, effective settings, and phase. Check unique M, its content, and its position in serialized requests. Report warm cache, post-patch rebuilds, compaction, idle intervals, and config changes separately; do not promise unconditional hits.

Use tasks for which only M supplies a needed fact. Inspect actual actions or artifacts after an update, correction, or deletion without giving the model the answer. Prior ACK experiments show caching only, not memory quality. An isolated projection import cannot replace full extension composition.

Prefer registered `openrouter/google/gemini-3.8-flash`. If current Codex-specific cache/update evidence is needed, bounded `openai-codex/gpt-5.6-luna` may be used. Verify selection through the native runtime, not a reconstructed catalog. No new Astra calls on main, maintenance, or observer paths, including fallback. Gemini evidence is not Codex evidence; historical Astra evidence is not a pass for the new build. `maxCostUsd: null` does not mean free. Luna needs independent finite call/token/time bounds fixed in the task and no-call preparation. Do not rerun to chase better results.

Isolate calls, cwd, sessions, files, and artifacts. Explicitly load the candidate and actual Larva if needed; do not enable them in daily settings or modify daily sessions. Pi owns credential lookup, refresh, and persistence; do not copy profiles, export credentials, or record credential locations.

### 11.3 Rolling Window

With fixed layout, compare explicit `0.67` and `0.5`: effective settings, cuts and targets, actual input after compaction, released runway and compaction intervals, omissions/rereads/rework, and combined main plus maintenance costs. Do not run retention calibration that changes those fractions. State differences in input, models, triggers, and other settings. Evaluate layout and retention independently.

Lower tokens or higher cache hit rate alone is not success. Judge semantics by evidence and materiality, not exact words, slot count, or one random outcome. Mark missing evidence unproven. Material omissions, wrong actions, and CAS/tool/persistence/permission/capacity failures block acceptance; unrun or indeterminate required behavior cannot pass.

## 12. Current Status and Evidence

Stable placement and the default `0.5` fraction are implemented. Live cache, task quality, and compaction intervals still require the downstream m1–m4 observations using `examples/stable-memory-selection.json` and `scripts/verify-live.mjs`. Controlled fixtures do not prove live semantics. Historical evidence above does not replace checks of the current candidate.

If actual Larva changes the startup model during initialization, the test host uses current `get_state` and restores an authorized CLI model through public `set_model`; observer `ready` is not model authority. It neither forges `LARVA_PI_LAUNCHED` nor changes persona registration. See [LIVE.md](LIVE.md#native-startup-model).

The default dual-compaction setup is unsupported: Larva can summarize again and overwrite Nunc's summary/cut. On the `stable-memory-larva` override, explicit `compactionOwner: "nunc"` selects a task-local `{enabled:false}` Larva compaction config through its public environment setting, retaining the actual extension, native prompt handling, and persona fixture. No daily config, external repository, or production default changes. The report records effective settings and verifies each Nunc candidate against the persisted summary/cut/M. Evidence from this isolated single-owner setup does not prove the default dual-hook setup works. See [LIVE.md](LIVE.md#single-compaction-owner-prerequisite).

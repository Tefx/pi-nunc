# Active memory CRUD, stable placement, and usage receipts

Nunc delivers optional model read/add/update/remove for one effective M, atomic commits, a single request-local carrier, R/M-separated usage receipts, and automatic normalization of legacy layouts. [Stable memory placement](STABLE-MEMORY.md) supersedes both the original front placement and the earlier per-request tail layout: unchanged memory stays at a legal anchor (`F | R_before | M | R_after`). Historical tail-layout tests are not evidence of cache gains from stable placement.

## 1. Scope and Trade-offs

The tools, atomic save, single carrier, conservative receipt reuse, and legacy normalization form one contract. There is no production front/tail switch or fallback, and no guarantee that an older Nunc can run against newer state. Initial conversion and fresh estimation can cost tokens; capacity checks still apply.

Nunc owns the single effective M, slot IDs, revisions, and selected-path projection. Pi owns native appends and checkpoints, model selection, authentication, serialization, transport, tools, queues, and compaction scheduling. Ordinary compaction does not require the main agent to make notes first. There is no secondary notes store, cross-session memory, permanent pinning, background save queue, additional summarizer, or required tool cadence.

Enable model tools with `--nunc-memory-tools` or Pi's `settings.json` (`{"nunc": {"memoryTools": true}}` in `~/.pi/agent/settings.json` or a trusted project's `.pi/settings.json`). Precedence is explicit flag, trusted project boolean, global boolean, then `false`. Untrusted project settings do not apply and non-boolean values fail with `CONFIG` rather than being coerced. The switch controls tool exposure, not projection, manual editing, or compaction. Existing host tool permissions remain authoritative; no live toggle service is required.

## 2. Model Tool Contract

The tool descriptions use concise operational guidance; tool names, argument schemas, budgets, authority, and result contracts are unchanged. Patching retains the full shared writing and language guidance, and neither tool requires a call on routine turns.

### nunc_memory_read

Returns a detached snapshot of the effective M (core fields shown):

```typescript
{
  revision: string;
  slots: Array<{ id: string; text: string }>;
  budget: { usedTokens: number; limitTokens: number | null };
  writable: boolean;
}
```

`writable` means no current commit blocker such as frozen maintenance or an unconfirmed save, not that a particular patch is valid or fits. If a limit is unknown, `null` is neither zero nor infinity; deletion or shortening may still be possible. Read a revision before writing; do not inject the revision or leaf into every carrier. Reads append no entry, call no model, and trigger no compaction. With tools enabled, `query` and `entryIds` read bounded text from the selected branch and `originals` retrieves eligible pure-text tool results under the [L2 read contract](ENGINE.md#selected-branch-history-reads). A [retain-none checkpoint](RETAIN-NONE-FLUSH.md) moves the delivered window into retired history without enabling tools or changing lookup rules. Empty K leaves no active cleanup candidates at the checkpoint. See [Tool-result cleanup](TOOL-RESULT-CLEANUP.md) for cleanup fields and eligibility.

### nunc_memory_patch

```typescript
{
  expectedRevision: string;
  add: Array<{ key: string; text: string }>;
  update: Array<{ id: string; text: string }>;
  remove: string[];
}
```

- Add keys are unique and local to the batch, distinct from existing slot IDs. The system assigns IDs using `nextId`; failed saves do not consume IDs.
- Update and remove target existing IDs; update preserves position and ID. Each existing slot may be targeted once. Unknown IDs, duplicate or conflicting operations, invalid fields/types, and empty text fail the memory batch.
- Untouched slots preserve text and relative order, and additions append in order. No unconditional replacement, similarity matching, or unspecified eviction. An explicit removal of every ID is allowed; there is no revision-free clear-all.
- Success returns the new revision, added-key mappings, and a budget summary, not a duplicate of all M. Failures use stable categories (`invalid`, `conflict`, `occupied`, `overbudget`, `unknown-budget`, `unconfirmed`) and bounded recovery information, not parsing of prose.

Notes are session working data. Preserve all active objectives, constraints, decisive completion conditions, and unfinished obligations when replacing or merging mixed notes. Build success, generated files, and partial checks update only their own progress. Once a task is finished or explicitly cancelled, retire information that no longer affects other work; if uncertain, keep that uncertainty or recover the known source with ordinary tools. Editing notes does not change the user's requirements; the tool cannot detect semantic information loss. Routine turns need no read or patch. On conflict, reread and reconcile; never automatically replay an unconfirmed save.

See [working-memory guidance](MEMORY-GUIDANCE.md#0-current-correction-complete-task-retention) and [complete-task scenarios](POLICY.md#complete-task-scenario-handoff). Prior guidance and Gemini observations keep their original scope; a semantic fixture or offline loader pass alone does not establish continuation quality.

## 3. Shared Commits, Concurrency, and Persistence

Manual `replace`/`delete` and model patches use one `MemorySurface` commit boundary, reusing the native M-only CustomEntry and effective projection. The UI remains a single-slot editor, not a batch editor.

Construct a complete candidate and validate/append it once. A deletion cannot take effect when an addition in the same batch fails. Budget the whole candidate, including combinations of deletion, shortening, and addition. Growth needs a known fitting memory budget; decreases can recover an over-limit M without first bringing the complete main request below H. A no-op writes no entry, does not change the memory head, and does not invalidate a receipt. Unrelated same-path appends do not conflict, but branch changes or intervening M updates do.

Maintenance excludes saves from freeze through native commit success or failure, not merely until the engine returns a candidate. No save queue or whole-agent-run lock. Cancellation before commit writes nothing; after a confirmed commit, do not report it as unwritten or roll it back. A native save error is unconfirmed, not permission to retry. Reconcile native state by reopening/resuming the session file; resource reload alone does not reread it. A save affects newly constructed requests only, never aborts or replays in-flight requests.

Original JSONL remains intact. Deleting a slot changes only current M and does not prohibit later extraction of a similar fact from valid evidence. The next native compaction freezes effective M/B/K and absorbs revisions; earlier manual or model records do not override the new checkpoint. Resume/tree/fork follow the selected path; new starts empty.

## 4. Single Request-local Carrier

Pi supplies effective system instructions and tools (F) and the already-delivered conversation (R). Nunc uses the ordinary public `context` hook to remove legacy summary carriers and inject at most one current M carrier; empty M alone adds none. Existing mechanical-roll notices can still require a carrier. The first projection or changed content uses the last legal boundary; unchanged content stays where anchored as real history grows. M-only save entries do not enter R. Real memory tool calls/results, other tool associations, media, user/custom messages, and history order remain intact.

Use Pi's public message conversion and native user-role support; do not invent a provider-private role or reuse the old compaction history wrapper as the new carrier. The carrier is reference material, not a new user request, persisted entry, or agent turn. Identical M renders identically; no timestamps, random values, or revisions are embedded.

Use one request snapshot for F/R/M partition, accounting, receipts, and delegation, with host-owned tools. Do not check one version of M and send another. Current projection, Last main, Slots, and details have distinct observation scopes. Reading them does not write memory or run prompt hooks. Independent provider calls get no main carrier; maintenance uses the M/B/K extraction protocol.

## 5. Usage Receipts and Conservative Estimation

### 5.1 Matching Content

A successful receipt binds effective model, F/tools, R snapshot, rendered sent M and its estimate, matching successful response, generation, and payload association. Identify R and M by provenance, not by searching for Nunc text or assuming the last message is M.

Reuse requires the same model/effective F/tools, unchanged old R as a prefix of new R, and its corresponding successful assistant immediately afterward in real history with matching identity, content, and usage. Generation and binding must still apply. Do not use a count that included the prior M carrier to locate the response. Without unique R/M association, do not guess or borrow unrelated usage.

### 5.2 Single-count Receipt Formula

Let U be the matched response's input + cacheRead + cacheWrite + output (including reasoning); `deltaR` is real history after that response. `T(M)` estimates the current full carrier including framing; empty M has zero memory carrier cost.

```text
usage-backed input = U + estimate(deltaR) + additionalM + configured extras/metadata
```

| Sent M | Current M | additionalM |
| --- | --- | --- |
| Empty | Empty | 0 |
| Empty | Nonempty | T(current M) |
| Nonempty | Identical rendered content | 0 |
| Nonempty | Changed content | max(0, T(current M) - sent mTokens) |
| Nonempty | Empty | 0 |

MainSnapshot and MainReceipt bind sent `mContent` and `mTokens`; completion uses that immutable snapshot even after an in-flight patch. U already includes the sent M. Never subtract estimated old M on shrink/removal, add F/tools or the response anchor again, or reuse an earlier Nunc estimate as U. An earlier compatible receipt includes all real history after its own anchor.

Without a compatible receipt estimate actual whole Context. Diagnostics distinguish `observedU`, `deltaRTokens`, full `currentMTokens`, charged `additionalMTokens`, and retained old-M estimate. These are heuristic observations. Defaults do not authorize local capacity refusal based only on estimated input; explicit limits and native output-room checks for payload growth still bind. See [capacity ownership](CAPACITY.md).

### 5.3 Invalidation and Concurrency

M-only commits do not clear all receipts or disqualify a still-valid in-flight request sent with old M. Completion must not reread M. The association belongs to that request, not authority to change a shared cache. Compaction, model, path, and session changes invalidate as applicable; changed R, changed assistant responses, and different tool definitions break matching. Unknown, failed, aborted, and unsent responses do not create receipts.

Non-output payload changes lose Context receipt binding. The same dispatch provenance and completion checks also support the separate, in-process first-main-request input observation after a confirmed ordinary rolling save. That observation excludes output, never falls forward to a later completion, and is not `observedU` or a persisted receipt. Cooperative main payload changes still undergo growth, image, model, stream, and output checks. Preserve exact request-local layout/Context, model, signal, and call mode when delegating through wrappers: a first transparent delegate must not repeat injection or admission, and repeated or independent calls do not inherit someone else's budget.

## 6. Budgets and Shared State

Count complete slot IDs, bodies, and real carrier framing; do not charge a fictitious empty M carrier. `memory.fraction` influences advisory maintenance reserve, and `memory.maxTokens` can bound advisory organization. Neither independently caps manual saves or required extraction items. The active growth limit is the smaller of `memory.targetTokens` (default 8192) and explicit `memory.hardMaxTokens`, if present. Maintenance may keep all required items together above the organizing target unless an explicit hard cap prevents it. A stale or oversized historical F can drive reserve planning to zero; that is not a deletion instruction.

Existing over-limit M remains readable and can be reduced without an automatic rewrite. Manual non-growing changes can commit; growth over the current limit and required maintenance candidates that cannot fit an explicit hard cap fail. If the public ToolInfo lacks `constrainedSampling` before the first persisted system declaration, mark F partial/unknown; the independent memory growth limit remains available. If that budget is itself unknown, growth is not allowed and no model request or credential refresh is used to discover it. Final main admission measures actual effective `Context`, not the write budget or Current projection.

## 7. Automatic Conversion Without a Legacy Runtime Mode

Read the latest known checkpoint and applicable revisions on the selected path to recover one M, preserving text, ID, `nextId`, and order. Reuse the existing format without rewriting JSONL or appending a migration-only entry. Normalize known complete legacy summaries by source; unknown versions, conflicting provenance, or indistinguishable damaged data fail explicitly rather than guessing what to delete.

Receipt state for another layout is not migrated. The initial estimate is fresh; later requests use current R/M receipts. Conversion does not send an extra request, compact, or change an in-flight call. Each request still normalizes the carriers Pi rebuilds from old checkpoints; a `migrationDone` flag cannot bypass this. This repeated normalization must not itself clear current receipts on every request. Compaction and resume keep the same single-carrier contract.

No front/tail configuration or production legacy fallback. Preserving history does not promise runtime downgrade compatibility, and Nunc never rewrites a user's session to fabricate a rollback. On Pi `^1.7.0`, the native `context` then `context_with_system` pipeline composes conversation and system state before admission. Nunc consumes the resulting Context; it does not call `larva:resolve-system-prompt:v1` or emulate the retired bridge's reply protocol. Native ownership and final payload checks still apply.

## 8. Evidence, Verification, and Acceptance

Historical read-only analysis covered 72 hours, five opted-in sessions, 1,476 successful requests, 213,525 median input tokens, 1,480 median estimated M tokens, and a 0.67% median share. Overall cache read was 90.19%, rising to 96.2% across short stable intervals. There were 25 compactions and no independent M writes. Of 1,420 stable projections, the old match conditions matched all with front placement and none with moving-tail placement. Under fixed-F and cache assumptions the moving-tail break-even point was around 1% independent update frequency. This is not measured billing, cache performance for the current layout, or model quality.

Verify the following with tracked offline checks:

- Tool opt-in/out, real host registration/execution/cancellation, CRUD, ID/order, atomic failure, same-path progression, branch conflicts, and no-op writes.
- Budget growth/unknown/recovery, empty M, manual/model interleaving, freeze through native terminal, and unconfirmed recovery without replay.
- Actual Pi Context and serializer: one stable M carrier, no obsolete history wrapper, intact R/tools/media and objects, empty-to-present-to-changed-to-empty transitions, checkpoints/revisions/resume/reload/tree/fork/new, invalid old data rejection, and fresh accounting only when needed.
- R and assistant anchors, empty/nonempty and unchanged M cases, no cumulative overcharge, older compatible receipts, rewritten responses, in-flight patching, and lifecycle invalidation.
- Wrapped, prepare-captured, nested, and independent calls; maintenance isolation; native overflow, cancellation, zero-send refusals, and permitted wire diffs; no private content in diagnostics.
- Consistent Slots/Current/Last main/details budgets, receipt scope, and actual layout without adding a batch UI or changing editor geometry.

The default `scripts/check.mjs all` does not require an actual external Larva checkout. The opt-in `tests/pi/larva.integration.ts` path uses actual read-only Larva and the native loader. Controlled Pi sessions and providers verify real tools, changed M in later requests, receipt binding, persona switch/restore, idle callbacks, reload, and maintenance mutual exclusion. A protocol double or a scripted model result does not establish real composition or memory quality. See [DEVELOPMENT.md](DEVELOPMENT.md) for commands and prerequisites; reuse applicable observations, not deleted worktree paths.

Offline checks can establish structure, role mapping, tool and native state behavior, and accounting. Independent contract/source review checks reference-only semantics. Free-running model use of memory, long-horizon continuation, real caching, and billing need separately authorized live evidence; no paid check is implied. Passing CRUD does not resolve unrelated historical capacity failures.

## 9. Implementation and Observation Ownership

The delivered active-memory scope includes CRUD, legacy normalization, receipts and budgets, tests, and docs. Later working-memory guidance refines tool descriptions and extraction policy, with tracked observation scenarios for actual continuation. See [working-memory guidance](MEMORY-GUIDANCE.md) and [live observations](LIVE.md) for their evidence boundaries. The opt-in observation input is isolated; no global install, daily settings or credential export, history replay, unrelated peers, or unapproved model calls are required.

Integration must preserve native prompt ownership, maintenance and manual-memory invariants, reporting, and applicable composition evidence. Keep known failures distinct from unproven required behavior. Do not recover by reverting to a legacy layout, deleting history, replaying unconfirmed writes, or changing another project. If an external Larva input required by an observation is unavailable, report the evidence gap rather than substituting a different implementation.

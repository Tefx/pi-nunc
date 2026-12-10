# Tool-result cleanup when M changes

## 1. Status, Goals, and Scope

**Implemented:** Mechanical and semantic cleanup, maintenance/model-patch/UI integration, native sidecar persistence, effective projection, configuration, selected-branch original-result reads, and observations. Cleanup is enabled by default and can be disabled. Deterministic checks and historical records do not establish live continuation quality, cost savings, or acceptance of an unintegrated candidate. See [CONSTITUTION.md §4](CONSTITUTION.md#4-cleanup-dependencies-and-original-reading).

Cleanup uses a suffix already rebuilt by an actual M change or native compaction. Preserve task requirements, evidence, and applicable access to originals. Native compaction also permits lossless mechanical cleanup with unchanged M; semantic edits still require an M change. The same dependency checks, persistence, recovery, switch, and observations apply across supported save paths.

No ordinary-turn scan, unchanged-patch cleanup, new compaction trigger, external cleanup service, scheduler, database, task entity, or general dependency graph. Nunc can include cleanup in its existing maintenance request without taking ownership of Pi's triggers, queues, or transport. This is a limited refinement of [DESIGN.md](DESIGN.md): permitted transformations affect only the tool-body projection, not original storage, other messages, or task-retention obligations.

Historical analysis of 4,238 tool results across 11 sessions found about 2.36% character reduction from deterministic deduplication and 4.59% with lossless formatting. A size-weighted sample of 40 suggested a further 37.5% semantic reduction potential. These are characters, not tokens, and do not establish where M changes in practice, continuation quality, or production savings.

## 2. Configuration and Disable Behavior

Use a boolean in Pi settings, not another file or CLI flag:

```json
{
  "nunc": {
    "toolResultCleanup": false
  }
}
```

- Defaults to `true`; trusted project settings override global settings. Untrusted project settings do not apply; non-boolean values fail with `CONFIG`.
- Independent of `memoryTools`; cleanup does not enable otherwise disabled memory tools.
- Disabling stops new candidates, mechanical and semantic cleanup, and UI cleanup requests. Other M operations remain available.
- Existing decisions on the active path stop applying and subsequent requests use the original active tool bodies. Neither originals nor decisions are deleted; history retired from the active window does not return.
- Restoring bodies can increase input and change the cache prefix. Re-estimate the restored view and use the usual capacity error where applicable; do not silently keep cleanup enabled to fit a request.
- Re-enabling reapplies still-valid saved decisions without replaying missed opportunities or issuing additional model calls.
- Use the normal settings lifecycle. Apply invalidation to old usage and anchor state across a setting change, and cancel or discard pending cleanup based on stale configuration. No new hot-reload service is required.
- UI distinguishes the setting, saved decisions, and their effective application.

## 3. Eligible Placement and Stability

Ordinary reads, model patches, and UI saves use the old M position from the most recent actual main request when that position can be established:

```text
Old request: history prefix | old M | history suffix
New request: history prefix | cleaned history suffix | new M
```

Prefix/suffix here describe cache placement, not compaction's B/K split.

- Preserve earlier messages and order; deduplication and formatting cannot move the point where the prefix changes earlier.
- Only completed, delivered tool results in the suffix still active in the next request are candidates. Do not count retired history as cleanup savings.
- Outside compaction, skip an initial M-only append, an unreliable old M/source mapping, or a candidate-free request. Do not move the anchor or expand scope to manufacture candidates.
- Exclude unfinished call groups, the group containing the patch, and the most recent completed business-tool group. Do not process undelivered input.
- Use existing source references, without inline numbering or tags in source bodies. Put new guidance and candidate lists at the new request tail or in a new tool result.
- Do not dynamically rewrite system instructions, tool descriptions, or history every turn. Extraction has a separate transcript and need not share caching with main requests; do not redesign transport for cleanup.
- Reuse saved projection until an effective new decision or settings change. Do not repeatedly restore or summarize the same old body or make cleaned results routine candidates again.

`session_before_compact` derives a separate candidate scope from the cut. Compaction already retires B and rebuilds `K | new M`, so no in-memory main anchor is required. The first compaction with empty M and the first compaction after `SessionManager.open` can clean eligible completed results in K. Exclude the newest completed business-tool group, unfinished groups, and saved decisions; intersect candidate scope with final K. B is neither a target nor a retained dependency. [Retain-none flush](RETAIN-NONE-FLUSH.md) has empty K: no active cleanup scope, advertised candidates, or persisted/applied cleanup decisions. This does not prevent Role B tool-body reduction or alter stored originals. With unchanged M, compaction opts into lossless rules. Semantic edits receive `m_unchanged` before scope filtering; disabled cleanup takes precedence with `not_in_candidate_scope`.

`src/pi/projection.ts` owns placement and provenance. Nunc's own cleanup must not make the anchor drift each turn; match the actual request, source, and effective projection without guessing how other extensions changed source. Prefix stability is verifiable locally; provider cache and charges require actual usage evidence.

## 4. Decision Opportunities and Cost

| Entry point | Contract |
| --- | --- |
| Native Nunc maintenance | Reuse the frozen sources and the resolved extraction route (current model by default). Unchanged M permits lossless mechanical rules only. |
| Model `nunc_memory_patch` | Reuse enabled memory tools. `nunc_memory_read` returns candidate references and locating information, not duplicate bodies. The model proposes edits with the same patch. |
| User UI edit or deletion | After confirmation and before commit, freeze the candidate M and sources. With eligible semantic candidates, use the current model at most once. Show saving state; cancelling the save prevents the commit. No candidates means no call. |

UI timeout, missing model or credentials, or failed cleanup response still saves a valid user-selected M, with original tool bodies and a clear warning. A cleanup failure is not a memory-save failure. Native save errors follow normal recovery. Session, model, path, or revision changes reject stale work without replay.

Enabling cleanup permits that additional UI call; disabling it removes the cost. Reuse current model, budget, cancellation, and usage facilities without a selector, fallback model, or repair loop. No retry just because cleanup did not save space. If the model lacks a complete candidate body, keep it or explicitly obtain the needed original; do not reread the whole history for every cleanup.

## 5. Content Rules

Keep unlisted results by default. Preserve call arguments, associations, tool names, success/failure status, and message order; change only authorized bodies. Ordinary projection applies existing decisions but never starts cleanup. An unchanged manual patch is a no-op, not a cleanup-only commit. Compaction works only on the explicit candidate scope intersected with final retained entries, never B. Mechanical `deduplicate`, `compact_json`, and `clean_terminal` operate on complete eligible K bodies, not on the extraction excerpts or the semantic shortlist. They remain available when `includeCleanupCandidates === false`, including for K bodies shortened in the request. This does not change the original `candidate.kept` or remove complete eligible K bodies from the later direct `nunc_memory_patch` path.

### 5.1 Mechanical Transforms

There are three universal mechanical transforms for eligible bodies:

- `deduplicate` keeps one complete copy of identical text with the same tool-call provenance. A keeper outside the target scope must still be retained in the next request and cannot be removed by a semantic edit in the same batch.
- `losslessCompactJson` removes whitespace outside strings in valid JSON objects and arrays; it preserves ordering, duplicate keys, number lexemes, and string content. The persisted action is `compact_json`.
- `cleanTerminalText` removes supported ANSI SGR styling and normalizes CRLF to LF. Leave unsupported terminal controls untouched. It does not truncate lines or remove diagnostics. The persisted action is `clean_terminal`.

Preserve unknown formats. Do not delete output solely by tool name, age, apparent success, or size. These rules do not claim to detect every lossless opportunity. The retired `compact_toc` and `strip_boilerplate` actions are backward-load compatibility only (see §8).

### 5.2 Semantic Judgment by the Current Model

| Content | When omission or summarization can be appropriate | Preserve |
| --- | --- | --- |
| Source or diff | The consumer is finished or an identified version supersedes it | Exact content needed for edits/comparisons, version, key changes, and recovery location |
| Search, directory, or symbol list | The search found the needed location | Selected entry points, uninspected scope, and search limits |
| Build, test, or check output | Complete results and remaining problems can be represented | Command/target, failures, important warnings, counts, and coverage limits |
| Errors or diagnostics | Resolved or remaining diagnostic facts can be preserved fully | Unique evidence, reproduction conditions, unresolved issues, and incomplete checks |
| Structured results | Currently relevant fields/records can be identified | Applicable subset, query conditions, truncation/missing data, and units |
| Requirements, constraints, or acceptance criteria | All current requirements remain fully represented | Quantities, negations, scope, interactions, and completion conditions; a path alone is insufficient |

Use `omit` when final M or retained sources already cover needed information, or when the information is no longer relevant. Use `replace` for a short, accurate continuation record in place. Do not report hypotheses as facts, partial success as completion, or a rerunnable command as recovery of a historical observation.

Unresolved errors can be summarized only if decisive evidence remains visible. An irreplaceable observation is not automatically disposable just because it was logged; the task determines whether it must stay visible. Preserve images, mixed non-text and unknown blocks; no visual extraction. Bodies not fully delivered to the model, including candidates with `omissions`, cannot be semantically edited based on their missing content.

## 6. Public Interfaces and Validation

Maintenance responses and `nunc_memory_patch` accept optional `toolResultEdits`. Maintenance keeps `add`/`remove`/`priority`/`required` and optional `update`; manual `add`/`update`/`remove` retains CAS and growth limits. Omission of `toolResultEdits` requests no semantic cleanup.

```ts
type ToolResultRef = { entryId: string; messageIndex: number };
type SourceRef = { entryId: string; messageIndex: number };
type ToolResultEdit = ToolResultRef & {
  action: "omit" | "replace";
  text?: string;          // Required and nonempty for replace; absent for omit.
  memoryRefs?: string[]; // Existing slot ID or same-batch add key.
  sourceRefs?: SourceRef[];
};
```

These are boundary shapes, not a new registry. `messageIndex` is zero-based within the entry's message projection. Existing transcript headers already supply entry IDs, messages, and tool-call IDs. Freeze references to the selected path and revision. A `toolCallId` checks association, not global identity.

`memoryRefs` name final M relied on at approval time. Later edits, deletions, or budget eviction in M do not individually revoke already committed cleanup; the refs are not permanent foreign keys or pins. `sourceRefs` identify complete retained sources subject to identity, path, and tool checks. With no dependencies, a replacement must stand on its own; an omission is justified only by irrelevance. Declaring dependencies does not establish semantic correctness.

- Resolve final M under budget and priority rules before checking dependencies. An updated slot retains its ID and has its new body; a deleted or evicted update cannot satisfy a reference. Skip invalid cleanup independently of other valid items and M.
- `sourceRefs` must point to fully retained messages. Mutually dependent edits that both remove their source do not apply; use the final retained set, not a general graph.
- Check references, scope, completion, config, duplicates, action shape, and projected net savings. Keep originals when edits save no space or conflict within a batch; do not select an arbitrary winner.
- Report item-level applied/skipped outcomes and reasons without blocking legal M on optional cleanup errors. Unparseable responses and invalid M still use their existing failure contract.
- Use the existing patch add-key-to-slot-ID mapping; no second identity scheme.

The shared `eligibleSemanticCandidates` filter accepts scoped, text-only tool results with no recorded omission and a UTF-16 `textLength` strictly greater than `Math.max(formatOmitMarker(ref).length, 256)`. Compaction takes the largest 24 by descending length, breaks size ties by branch order, and emits the shortlist in chronological branch order. F7 and `nunc_memory_read` apply the same eligibility criteria without the 24-item cap. The extraction request's `semanticCandidateScope` authorizes only the advertised references; it is `[]` when the optional `cleanupCandidates` tail is dropped. This is independent of the full-K mechanical scope and the candidate scope evaluated by direct `nunc_memory_patch`.

Optional `nunc_memory_read.originals: ToolResultRef[]` returns eligible pure-text tool results from active or retired entries on the selected branch, or explicit missing/error details, when memory tools are enabled. It respects native context replacements and omissions. Without the field, normal memory reads still work. On-disk existence guarantees neither tool exposure nor eligibility. A self-retaining flush checkpoint changes the active/retired boundary, not this [read contract](ENGINE.md#selected-branch-history-reads), and does not enable tools or widen cleanup scope. Candidate lists carry exact refs, tool names, locations and sizes, not repeated bodies. The read revision binds candidates; stale candidates cannot commit on another branch.

## 7. State, Provenance, and Consistency

Original session records stay unchanged. Cleanup is request projection, not log deletion. Commit valid decisions together with M, never exposing removal ahead of the save. Cancellation, CAS conflict, and unconfirmed writes do not authorize new decisions; existing recovery rules apply.

Persist sidecar fields on existing memory records or checkpoint details, not inside slot bodies. Field names, private version encoding, and internal types are replaceable; atomicity, path-scoped recovery, compatibility, and original storage are not.

- `src/pi/manual.ts` owns manual changes, revision, freeze, and commit.
- `src/engine` validates candidates/responses and budgets without reading session files or mutating saved state.
- `src/pi/projection.ts` applies decisions on the selected path under the active setting and owns layout and source identity. The Pi adapter supplies original reads.
- `src/pi/context.ts`, admission/accounting, and UI share the effective projection and distinguish original bodies, projected replacements, and evidence of sending.

Later extraction uses the effective history with markers and recovery references, not automatic reinflation of originals. Explicitly read originals when needed. New decisions must rely on what was actually visible. After compaction, keep only cleanup data applicable to active history; no background collection service is needed.

Code supplies summary/omission markers identifying the Nunc projection and stored source. `original stored` is not a promise that this model can read it. Do not rewrite old markers or fabricate original results. Explicit reads produce new tool results at the tail; they do not expand old positions. Subsequent M edits do not automatically restore or add compensating text. Stay on the selected session path and do not rerun a tool as a substitute for its historical result.

## 8. Compatibility and Failure

- Older sessions without cleanup still load; disabling restores the original projection without writing a reverse migration.
- Valid persisted `"compact_toc"` or `"strip_boilerplate"` decisions load and replay stored replacements only after normal source and dependency checks. No new decision emits either action.
- Unload/older versions can restore active originals, without a promise that those requests still fit. The manual-M unload limitations are unchanged.
- Valid saved decisions survive restart. Skip new cleanup when the previous main anchor is unknown; do not guess the cache boundary.
- If a saved decision no longer matches the original entry or provenance, skip and disclose it. Report missing originals rather than inventing them. New records bind `sourceRefs` using digests of bodies, roles, and applicable tool associations. Legacy records without dependency digests still load; a native `context_edit` to a dependency disables the associated cleanup and restores the target original.
- Unrelated appends may preserve a manual revision. Native `context_edit` changes to a target or dependency disqualify the affected cleanup item with a reason, not an otherwise valid M save.
- UI accepts only a full `stop`, no tool calls or error/delay/incomplete indicators, and a matching model identity. On failure, warn and save only the user's valid M. Invalid optional persisted cleanup or dependencies are skipped locally with diagnostics. UI errors, invalid optional edits, and zero savings never trigger another model call. Capacity failure still uses admission.
- Cleanup does not change task scope, drop active requirements, or weaken M fidelity checks.

## 9. Acceptance and Implementation Boundaries

Verify the following across code, documentation, and tests:

1. Default on, explicit off, trusted-project/global precedence, invalid values, restored originals, re-enable, independent `memoryTools`, and no candidates/changes/extra calls while disabled.
2. Unchanged earlier main bytes/structure; candidate and recovery data appear only at the new tail. Stable anchoring across Nunc's own transformations. Separate request observations from provider usage.
3. Mechanical preservation of values, dynamic handles, and complete copies, with no false duplicate spanning retired history.
4. `omit`/`replace`, complete source visibility, task obligations and error facts, final slot/source dependencies, and local rejection of invalid, duplicate, or mutually dependent items.
5. Maintenance, model patch, and UI save; no-op, cancellation, timeout, missing credentials, stale revision, config change, and unconfirmed writes without accidental loss or replay.
6. Original reads, resume/branches, legacy records, disable/unload, budget/UI/actual-request consistency, and bounded state as history leaves the window.
7. Real M-update continuation comparison with cleanup on/off: task quality, omissions, original reads, actual input/cache usage, cost, and end-to-end latency. Include non-English requirements, unfinished repair, counts and negation, partial test success, and changed source files. Do not provide expected decisions to the tested model.

Mechanical evidence is not model behavior evidence, and character reduction is not cost savings. Reuse applicable tests, runners, and field observations; add only a missing seam needed for observation. Live calls, installation, and persistent external effects require separate authorization and explicit environment and cost bounds.

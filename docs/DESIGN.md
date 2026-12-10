# Nunc: Continuing Work Within a Finite Context

**Status:** The core, native/cooperative compatibility, manual and model memory edits, footer, overlays, and stable memory placement are implemented. Observations of actual cache behavior and live task quality are separate from implementation status.

This document defines Nunc's core contract. The original delivery and later native/cooperative fixes have completed run and acceptance records in the managed plan. Budgets and commands changed after those records; historical acceptance does not verify every later HEAD. [UI.md §5](UI.md#5-manual-memory-commits-and-compatibility) extends §6 with manual memory saves. Status and recovery, the footer, and the Slots/Context overlay are implemented.

The delivered-history boundary, Pi-native commit and recovery, independent admission, and applicable §8 requirements remain. Verify changed behavior and reuse valid evidence; do not rewrite completed history or rerun live models just for a documentation update. Original delivery did not require a benchmark win. The [extraction design](EXTRACTION.md), accepted on 2026-09-08, added task focus, required-item protection, and comparison against useful native continuation information. The engine protection and built-in policy are implemented. `nunc.extraction-acceptance` records the offline inventory and manual UI acceptance for historical candidate `4f1f668`, including comparison limits. It does not verify later source or reopen completed work.

Product constraints include session scope, original record preservation, bounded memory, incremental maintenance, and host persistence. Recommended, example, and optional details retain design flexibility: field examples, initial ratios, budget selection, capacity recovery, and module layout can use equivalent implementations for the target Pi/API. Alternative paths need not all ship, but any chosen path must preserve the required behavior and boundaries.

Pi `^1.7.0` supplies the native two-phase `context` → `context_with_system` pipeline. Nunc projects the effective M carrier during `context`; Pi and cooperating extensions compose effective system state in the native pipeline before main admission checks the actual prepared Context. Nunc does not resolve personas or reconstruct system history through a separate bridge. [Active memory edits and receipts](ACTIVE-MEMORY.md) are implemented; the earlier `F → R → M` tail-placement design is historical rather than the current layout.

**Current layout:** [Stable memory placement and rolling retention](STABLE-MEMORY.md) use `F | Rbefore | M | Rafter` and a default retention ratio of `0.5`. Content, anchor validity, and revision/CAS are separate. Earlier live observation used Gemini first, bounded GPT Luna, and no Astra; scope for the task-retention revision is in §0. Offline evidence does not establish live cache gains.

## 0. Revisions and Implementation Status

Implementation baseline: Pi packages are locked to `1.7.0`; supported stable versions are `^1.7.0`. Required-item retention, explicit `memory.hardMaxTokens`, automatic maintenance output sizing, and Mechanical Window Roll Fallback are implemented. Live semantic quality requires separately authorized observation.

The task-retention and model settings here record the scope of their respective work; subsequent tasks follow their own explicit authorization. See [CONSTITUTION.md](CONSTITUTION.md) for product scope. Do not infer automatic cross-run recovery or mandatory settings from older wording. The user authorized continued implementation of full-task retention. `nunc-task-retention.semantics` supplied candidate changes to three production prompt surfaces and incremental scenarios. Runner support, integration, and live acceptance were downstream responsibilities; completed evidence applies only to its candidate. See [EXTRACTION.md §0 and §§3–4](EXTRACTION.md#0-current-revision-retain-complete-tasks-and-completion-criteria) for current contracts, diagnosis, file scope, and acceptance boundaries.

Retain existing slots, tool and maintenance protocols, budgets, Pi persistence, and stable memory placement. Do not add a requirement entity, protection registry, special API, task manager, or additional runtime model. Sections 2 and 3.1–3.2 use the revised semantics; a documentation update alone is not an implementation change.

If live behavioral tests for that revision are run, use **`gpt-5.6-luna` at `low` thinking** for continuation, maintenance, and model-driven observations. Verify both requested and effective settings and do not substitute a model or level. The runner accepts `low`; verify that each relevant call path actually applies it. This selection superseded historical Gemini-first/Gemini-only guidance only for the new revision. See [EXTRACTION.md §0.4](EXTRACTION.md#04-live-model-boundaries-and-current-authorization) for authorization and execution prerequisites. The semantic-assets handoff did not cover deployment or live testing.

### 0.1 Tool-Result Cleanup on M Updates

[TOOL-RESULT-CLEANUP.md](TOOL-RESULT-CLEANUP.md) describes implemented rules, tool/maintenance/UI save paths, native sidecar persistence, effective projection, explicit reading of originals, the setting, and observations. Cleanup defaults on and can be disabled. It requires neither Jev nor an extra ordinary request or native compaction lifecycle. The three universal mechanical transforms are `deduplicate`, `losslessCompactJson`, and `cleanTerminalText`; older saved `compact_toc` and `strip_boilerplate` decisions can still replay under existing validation. Mechanical checks do not establish real continuation quality, cost gains, or acceptance of an unintegrated candidate.

This contract makes a limited exception to older rules requiring all tool bodies to stay visible and unmodified. Task retention, sources, persistence, and capacity boundaries remain. Validate each new cleanup against the transaction's final M. Later body replacement, deletion, or eviction does not automatically reverse committed edits that declared `memoryRefs`. Checks on source identity, full copies, and `sourceRefs` still apply. Reading originals requires an enabled entry point and available selected-path sources and returns them at the new tail. An explicit history read can also retrieve eligible retired pure-text results; this does not widen cleanup dependency scope or the frozen maintenance source. Explicitly disabling cleanup restores active originals and retains capacity checks. Historical observations and acceptance keep their original scope.

## 1. Problem and Product Goals

An agent's context carries its working state: what it is doing, why, which conditions still apply, and what comes next. As the session grows, that state should remain finite, understandable, and sufficient to keep working.

Nunc provides a limited present that moves with the work. Recent work stays verbatim. Information outside the recent window that still matters to the session moves into bounded working memory; the rest leaves model-visible context. Maintain memory for continuation rather than covering all history or repeatedly rewriting old information to be shorter.

Forgetting limits context burden. Normal code, documents, and other artifacts carry long-term state. Nunc does not replace project recordkeeping or automatically write memory into external documents.

Scope:

- A standalone Pi extension, not a Codex CLI/App extension. No dependency on another extension or subagent system, replacement launcher, Pi core changes, or private session fields.
- One continuing session. No automatic memory transfer between sessions or proactive memory search.
- Pi preserves full JSONL. Resuming the same session loads its memory and original history window without sending the full transcript to the model again.
- `/new` starts with empty memory. Explicit tree/fork/clone follows Pi's selected-path semantics.
- The main agent continues reading code and documents and running ordinary tools. Nunc does not fetch external sources or reread retired history.
- Ordinary work requires no memory tool calls, use counters, or extra evaluator model.

## 2. Recommended Structure: Overlapping Original History and Bounded Working Memory

```text
Maintenance source: freeze F_t, M, and R_t, with R_t = B | K (independent extraction protocol)
Main request:       F | Rbefore | render(M) | Rafter (stable anchor; R = Rbefore + Rafter)
```

See [STABLE-MEMORY.md §§2–7](STABLE-MEMORY.md#2-request-layout) for main layout. K after maintenance and messages delivered later both contribute to subsequent R. Moving an anchor neither reduces R nor resets budget. Undelivered D stays outside maintenance. Request ordering is separate from maintenance sources; the main carrier is not inserted into the M/B/K extraction protocol.

- `F`: Effective instructions, tools, and other fixed context Pi supplies at that point. Maintenance uses the frozen `F_t`; each later request uses its actual F.
- `R_t`: Complete active original history delivered on the selected path at the freeze and available via public Pi projection, including delivered user messages, tool results, and required custom messages.
- `B`: The contiguous older prefix retiring in this maintenance.
- `K`: The retained original suffix, nonempty on a rolling cut and empty on [retain-none flush](RETAIN-NONE-FLUSH.md). The maintenance model does not rewrite its contents or order.
- `M`: Bounded working information needed to continue the session. Each main request automatically includes all M. Critical active-task requirements may overlap recent originals.
- `D`: Messages first delivered after the freeze, including input still queued or unpublished at the freeze. They do not enter the frozen maintenance request. Once delivered, they enter main requests as originals. Do not unpack future inputs early.

This explicitly revises the early requirement that maintenance include every new message waiting for the next request. Pi may run maintenance before new input and queue delivery. The delivered boundary preserves the native lifecycle without guessing, consuming early, or replaying queues, but this retention decision cannot use clues that appear later in D. Already-delivered corrections, unfinished work, and continuing constraints remain effective. Corrections in D guide work first as originals, then update M in a later maintenance.

The memory maintenance question is:

> Given delivered requirements, revisions, and execution evidence, what must still be known to continue and correctly finish the unfinished work? Which goals and completion criteria still apply, which facts merely update local progress, and what is genuinely obsolete?

The user authorized continued implementation, and the production semantic surfaces received candidate changes. Integration and behavioral acceptance were distinct from that handoff; see [EXTRACTION.md §0](EXTRACTION.md#0-current-revision-retain-complete-tasks-and-completion-criteria). Its §§3–4 provide the detailed contract. A short focus cannot replace decisive completion conditions. A brief topic change, successful build, generated file, or partial test success cannot narrow the task by itself. A maintenance snapshot does not override valid corrections in K or later-delivered input.

Maintenance may add nothing. M may be empty only when there is no active focus or other necessary working information. Reliable artifacts can carry details; preserve their exact location, purpose, and retrieval status. A path alone cannot replace critical requirements that must be visible now. When sources are incomplete, keep the gap and recovery entry point and do not claim to have checked unseen evidence. Nunc does not fetch data to verify artifact contents.

### 2.1 Minimal Memory Structure

Keep the existing structure:

```ts
type Slot = { id: string; text: string };
```

Organize entries by what can be updated or retired independently. Plain prose and lightweight relationships live directly in `slot.text`. For mappings, dependencies, substitutes, or scoped conditions, name the subject, relationship, and result. Keep complex qualifications with the conclusion and use plain sentences for independent facts. Code does not parse a graph protocol or add graph schemas, entity tables, edge types, reference counts, TTL, or a graph UI. Entries are self-contained; do not make fragments dependent on another evictable slot, such as “same as s7.”

Usually separate stable goals, constraints, and completion criteria from changing progress, blockers, and recovery details. This organizes ordinary slots without new categories, task entities, required headings, or fixed counts. If a condition and its conclusion must be read together, keep them in a self-contained entry, not a graph.

The model decides active focus and necessary continuation content. Code owns IDs, references, budgets, joint retention of the required set, and commit validity. `required` protects the model-identified set jointly or explicitly fails with `CAPACITY`; it does not prove complete initial identification or lossless semantic edits. Do not claim fidelity without relevant production changes and continuation evidence.

Reuse bodies that have neither changed nor retired and preserve old relative order. Allow local corrections, replacements, splits, and merges. Inspect mixed notes completely and keep valid qualifications and unfinished obligations; local success does not remove other requirements or justify habitual rewrites of all M. Information does not need repeated mentions to remain valid. Retire internal references together when a mutually referencing group finishes, is cancelled, or is superseded. Keep only the minimal self-contained result still needed outside the group. When relationship detail or metadata grows excessive, safely contract back to plain prose in the same update while preserving exact quantities, negations, and outstanding obligations. There are no permanent pins.

### 2.2 When Original History Retires

Roll in batches: when input reaches the working trigger H, retire B and retain significant overlap K, bringing post-maintenance occupancy down to L.

```text
New work grows to H
       ↓ One maintenance retires B
Return to L with K and still-valid M
       ↓ New work continues to grow
```

H governs working size; the distance from H to L governs maintenance frequency. Effective model capacity bounds the feasible range. Near-exhaustion is not a goal.

K lets current work continue from recent originals. When B retires, extraction can use K to judge old hypotheses, ruled-out attempts, and what the task actually still needs. Put active goals and decisive completion conditions directly in M before the last K carrying them retires. Other detail still follows recoverability and duplication considerations.

Do not move the cut one message at a time or wait for the model to declare the entire task complete. Choose a legal boundary within capacity, preserving tool call/result associations and recent contiguous units. A long task cannot postpone rolling indefinitely. Continuity comes from K and unchanged M; Nunc does not promise perpetual visibility of arbitrary details or unchanged KV cache across rolls.

## 3. One Maintenance: Model Judgment and Code-Enforced Budget

Pi schedules maintenance using the main session's model and trigger. The normal path uses one logical extraction request with inherited model and thinking by default, or an explicit Role B selector from configuration or the current session override. There is no separate extractor agent, tool loop, or fixed smaller model. Bounded transient transport retries use the same frozen source, route, and cap; a completed bad extraction is not retried.

1. Freeze the active path, M, B, K, model roles, and policy; calculate separate main and extraction budgets.
2. Use complete M/B/K as the source, select the wire projection under §5, ask the continuation question in §2, and state the M budget, retiring B, and retained K.
3. The model proposes needed additions, removals, replacements, splits, or merges and retention preferences under budget pressure. It identifies the active focus and necessary continuation items.
4. Code validates structure, references, response terminal state, and cancellation, constructs candidate M, and selects whole slots. All identified necessary items must survive in a committable candidate; skipping them is not success.
5. Check capacity for `F + render(M_next) + K`, legal boundaries, and post-maintenance growth headroom. For ordinary maintenance, the forecast using frozen F is advisory, not a second admission gate.
6. Return one validated snapshot for Pi to persist and rebuild. Do not change saved M or original boundaries before handoff.

`MaintenanceInput.retention` and `Observations.retention` are optional `"rolling" | "none"`; the input defaults to rolling, and initialized observations record the effective mode even on failure. Retain-none validates a nonempty active source and complete tool associations, then takes the end cut even if no interior cut exists. Empty host kept-boundary eligibility is not a capacity failure in this mode; supplied IDs must still validate. All source records are B, none are K, and the request advertises no cleanup candidates. Combining `retention: "none"` with a `target` fails with `CONFIG`. Successful `candidate.firstKeptEntryId` is `string | null` (`null` for empty K); the rolling-only mechanical fallback ID remains `string`.

### 3.1 Content Priorities

Confirm the full task's valid goals, revisions, and completion criteria first. Then update execution state, retire obsolete content, add necessary information, and compare optional value. Distinguish a current response or deliverable from the continuing task. One deliverable or partial progress does not revoke other requirements or conclusions. Infer scope only from delivered sources. See [EXTRACTION.md §§3–4](EXTRACTION.md#3-required-semantics-and-task-focus).

- Explicit K requirements or verification can correct B and old M. Distinguish hypotheses, plans, attempts, implementation, verification, and acceptance; evidence proves only its covered scope.
- A passing build resolves only the build issue. Generated files or partial test success do not clear remaining acceptance obligations. Local completion, progress, and silence do not justify dropping unfinished requirements.
- Separate process from result. Completed process can retire; decisions, object–result associations, and constraints stay while needed to understand, complete, or verify later work. Reliable artifacts hold detail through known recovery entry points. Retire results only when work is truly finished, cancelled, or superseded and they have no continuing use; do not retain all completed results permanently.
- Before replacing, merging, or deleting, inspect the whole slot. Distinguish changed, valid, and obsolete parts and preserve quantities, negations, scope, status, and relationships rather than generic labels.
- Prioritize omissions that would cause wrong actions, narrower tasks, repeated failures, or user restatement. Consider recoverability from retained context and reliable artifacts. Keep active goals and decisive criteria directly under §3.2.
- For similar value, consider length and duplication. Do not fill the budget for its own sake or decay by mention frequency, age, or self-reported use. No permanent pins, weighting expressions, or dependency graph.

User instructions, tool observations, and assistant inference have different authority. Tool failure does not cancel a goal; repeated assistant claims do not increase evidence. New supported revisions remain effective and are not overridden by old memory.

### 3.2 Overlap with K

Keep active goals and decisive completion conditions directly in M even when K contains them. Limited overlap lets the next agent judge how to finish the whole task and avoids a new omission risk when the last K carrying a condition retires. See [EXTRACTION.md §3.1](EXTRACTION.md#31-focus-of-active-tasks). Do not duplicate all background or all K.

Other B information already complete and directly understandable in K usually need not be copied yet. It gets another extraction opportunity when K enters B. Mentioning the same topic is not preserving the same condition: Node 22 test results do not replace a Node 18 compatibility requirement. Compare scope, negation, and status.

Valid corrections actually delivered in K can update old M immediately, according to authority and scope. Keeping active requirements does not freeze old ones, create permanent pins, or prevent manual deletion.

### 3.3 Incremental Protocol and Capacity Handling

Example response:

```json
{
  "add": [{ "key": "new1", "text": "Retry only before a successful commit; rerunning after success charges the customer twice." }],
  "remove": ["s4"],
  "priority": ["new1", "s2", "s8"],
  "required": ["new1"]
}
```

Old M is `s2/s4/s8`. Replacement or merge can remove old slots and add new ones. `priority` enumerates every surviving old and added candidate exactly once, so an omission never silently means retirement.

The implemented patch schema also includes optional `update`. Every required reference survives jointly, even beyond the soft organizing target. The explicit `memory.hardMaxTokens` bounds saved candidates: an oversized required set fails with `CAPACITY`, without an M checkpoint or a repair call. Select optional items whole, by priority, within remaining target. Charge IDs, wrappers, and complete bodies. This guard cannot prove that the model identified every semantic requirement.

Priority does not change request order. Surviving old entries keep relative order and new entries append, avoiding a reordered M merely because priorities changed.

Field names, full priority ordering, and JSON/tool carriers are implementation protocol. The product needs executable changes and retention choices with enforced budgets and whole-slot boundaries, not this immutable JSON shape. See [EXTRACTION.md §4.2](EXTRACTION.md#42-json-operation-protocol-and-markdown-bodies) for the current `RESPONSE_CONTRACT`.

## 4. Window, Memory, and Model Budgets

Distinguish working trigger H, the advisory maintenance budget for M, the independent saved-memory hard limit, and retention ratio q. Actual retained M/K determine L; L is not another main-request rejection threshold.

- **Role A (main session):** `ctx.model` and its effective Pi settings own the model window, H, ordinary M/K planning, and main admission and runway. The extraction selection does not change them.
- **Role B (extraction):** The effective `extractionModel` and `extractionThinking` determine the separate `extractionBudget`: execution model window, media support, input admission, and output reserve/cap. A session-scoped `/nunc model` override takes precedence over `nunc.model`, then the main session supplies the default model and thinking. The effective model's native route owns authentication and transport. Measure usage, cost where known, and latency against that route.
- **Role C (optional `compact-for` target):** `target` supplies effective Pi settings for target M/K planning and projected capacity. It is not a request or a model switch.

`CurrentContext` and `LastMaintenanceContext` keep these roles distinct in `/nunc details` and F7. `extractionError` scopes failure to extraction budget/status fields and does not hide valid main metrics. When `suggestedReserveTokens` is `undefined`, report the headroom problem without a numeric reserve suggestion.

Use full request input-token accounting (`memoryPlan` in `src/engine/accounting.ts`):

```text
mainInputLimit = inputLimit(model, config.main)
effectiveTrigger = min(triggerTokens, mainInputLimit)
fixedTokens = requestTokens(mainContext(fixed, [], []), config.imageTokens) + config.main.extraInputTokens
available = effectiveTrigger − fixedTokens (may be negative; downstream planning floors it at zero)
memoryLimit = floor(min(config.memory.fraction × max(0, available), config.memory.maxTokens ?? Infinity, memoryTarget(config)))
reserve = max(memoryLimit, memoryTokens(currentSlots))
fractionalKeep = floor(q × min(current planned history occupancy, max(0, available − reserve)))
keepTarget = min(fractional target combined with optional host floor, optional history soft target, max(0, available − reserve − growthTokens))
M_hard = memory.hardMaxTokens (null, no hard limit, unless explicit)
render(M_next) <= M_hard (rendered token occupancy; only if explicit, no retroactive shrinking or guarantee of correct forgetting)
```

`fixedTokens` estimates a main request without memory or active messages, including configured framing overhead. An oversized fixed context may make `available` negative; clamp only downstream. K planning reserves current M even if it exceeds the advisory limit; the fractional base uses the lesser of planned history and available history space. See [ENGINE.md](ENGINE.md#configuration-and-capacity) for the host floor, history soft target, and growth combination. The default retained-history target is `settings.keepRecentTokens > 1 ? max(1, settings.keepRecentTokens) : min(32768, max(1, floor(triggerTokens * 0.15)))`. An explicit fraction alone does not imply that target; `rolling.targetTokens` overrides it. The target does not guarantee fit in an arbitrarily small window.

Freeze the cut before extraction and do not recut, preserving source accounting and commit semantics. Planning guides the legal K choice and M extraction. `memoryTarget(config)` is `config.memory?.targetTokens ?? 8192`. Required facts may exceed the organizing target up to any explicit independent hard limit. Account for actual extraction and main requests separately. Projected L and runway based on historical F do not reject an otherwise valid ordinary candidate; see [CAPACITY.md](CAPACITY.md). Manual patches use `limit = min(memoryTarget, hard ?? Infinity)` in `src/pi/manual.ts`. Only growing changes are subject to budget rejection: unavailable estimation produces `unknown-budget` and known excess produces `overbudget`. Non-growing repairs and recovery remain exempt. `memory.fraction` is in `[0, 1)`, q is in `(0, 1)`, and optional limits are positive. Budget thinking, multimedia, and independent provider input/output limits according to the actual request. Maximum output capability is not the reserve needed for every call.

Main requests preserve actual native output/thinking settings. Verified native output-clamp routes and uncapped routes use native planning headroom based on the lesser of the compaction reserve and output capability, covering the serializer floor. Codex and Responses can declare `compat.supportsMaxOutputTokens: false`; subscription billing alone does not make a route uncapped. With `outputAuto`, maintenance targets `min(32768, C)` with floor `min(8192, C)`, where C is the effective output capability. Reasoning and JSON wrapping share that reserve; input and window headroom can limit the cap. On uncapped routes only the planning reserve changes; full native capability remains authorized. Distinguish model capability, planning reserve, actual cap, and cost authorization. Main requests can use matching Pi usage plus estimated growth; re-estimate after model or incompatible prefix changes. Always estimate maintenance and candidate M/K separately. Heuristics are not hard tokenizer bounds; actual overflow still uses bounded native recovery. See [PI.md](PI.md).

Independently check full extraction: M/B/K, control messages, protocol, output, and headroom. Do not double-count F/M if already present in a native prefix. Cached tokens still occupy context; unknown usage is not zero.

In rolling mode the full extraction estimate is the baseline for `normalExtractionAtTrigger` guidance. For `observations.retention === "none"`, that field and `normalHeadroomSufficient` are inapplicable as rolling advice, and `suggestedReserveTokens` is omitted; actual extraction accounting and the F + M runway forecast still apply. It cannot veto a manual maintenance or overflow recovery that currently fits. Select the actual request under §5.2 before dispatch and cancel if it cannot fit. Nunc does not automatically edit the host reserve or add a scheduler.

Choose q to retain enough recent originals and free enough space. Higher q keeps more continuous history but raises average input and maintenance frequency. The default moved from `0.67` to `0.5`, with memory fraction `0.1`, preserving explicit overrides and the trigger. [STABLE-MEMORY.md §8](STABLE-MEMORY.md#8-rolling-window-retention-ratio) records the trade-off. Compare actual released space, continuity, and total cost; the selected value is not proven optimal.

Prefer legal cuts that bring L below H and leave growth room. Forecasts from historical F are not final main admission: indivisible units, actual M, and later F can defeat the forecast. Do not recut after extraction or drop valid M for that reason. Lowering H recalculates M/K planning; actual later requests still get independent checks.

On model change, read new effective capacity and diagnose the current projection without starting maintenance. A smaller window may not fit the extraction source. Explicit `/nunc compact-for <provider/model-id>` separates execution from target budget: the effective extraction model reads full effective sources; the target model and its effective Pi settings determine retention and projected capacity. After one extraction, hand off only if the target forecast including growth fits. Disable head/tail reduction on this path; keep reference K, do not move the cut, and do not switch models. If necessary M or an indivisible unit cannot fit, fail explicitly and preserve the old checkpoint. Complete target identities from the live catalog. See [PI.md](PI.md#targeted-compaction-before-switching-models). Ordinary maintenance and independent future admission are unchanged.

## 5. Tool Results and Request Construction

### 5.1 Complete Sources and the Normal Path

Delivered active originals, including tool bodies, remain until their B retires. The implemented [cleanup contract](TOOL-RESULT-CLEANUP.md) makes a limited exception: when enabled and M changes, tool bodies may be omitted or summarized without moving the known cache invalidation boundary earlier. Original session records remain. Disabling cleanup restores active originals. Use the frozen effective M/B/K in extraction, mark cleaned content, and do not claim to have checked unseen originals. Other messages retain their content and order.

Maintenance sources are the frozen active path's public Pi message projection and applied cleanup. Preserve tool names, arguments, associations, success/error status, and necessary custom messages. Exclude undelivered D. Do not require restoration of output Pi already truncated, opening log attachments, or rereading files. `nunc_memory_read` can explicitly return eligible selected-path originals at the new tail when enabled, including available retired pure-text results. A stored reference is not proof the model can read it. Maintenance does not backfill cleaned bodies or reread retired B.

Maintain separate observation boundaries for frozen source and request-capacity checks. Later system/tool/options injection, temporary context edits, and provider payload changes do not backfill frozen sources. Ordinary admission still checks actual input and options under supported configurations; do not claim full compatibility for unverified transformations.

The extraction carrier uses a maintenance prompt and explicit frozen F/M and B/K transcript, without active business tools at dispatch. `transcript()` omits assistant thinking blocks, opaque replay data, and usage metadata; it preserves visible text, tool calls/results and their associations, source roles, and native images. Omission here concerns historical thinking blocks, not the extraction call's own thinking setting or main projection.

Do not duplicate Pi transport, build a cross-provider rewrite system, or require one extraction tool to force caching. Repackaging history or changing system/tools/options may affect cache matching. Original preservation is not a cache guarantee.

Rolling changes M and the original prefix, and later requests may need to rebuild caches. Batch rolls amortize maintenance; ordinary turns keep M and effective history stable, without per-turn maintenance or repeated cleanup.

### 5.2 Actual Capacity Shortfall

Ordinary `"auto"` is a two-stage payload diet, not two model calls. It adds no public config fields:

1. **Stage 1:** Use `retiringChars = max(1000, headTailChars)` code points at each end. Only pure-text retiring B tool results are eligible, and only text blocks longer than `4 * retiringChars` whose replacement actually saves space. K is intact.
2. **Stage 2:** If Stage 1 cannot fit or matches a recorded refusal, consider tighter `headTailChars` excerpts across B and K (blocks longer than `2 * headTailChars`). Select that projection only when it saves more serialized text than Stage 1. Preserve native media and tool associations. At either stage, optional candidate metadata can be dropped to fit; an already-refused effective shape is not dispatched again.

`"full"` and `compact-for` prohibit tool-body truncation. There is no reference K omission, recut, or chunked extraction; both stages preserve original session records and leave main-request K and D unchanged. Do not truncate instructions, M, or tool arguments. Mark omitted text, and cancel with `CAPACITY` when no eligible request fits. Head/tail may lose critical middle content; disclosure is not evidence of fidelity. Native images are not replaced with text, and unsupported inputs fail explicitly.

Compaction advertises at most 24 eligible semantic candidates from retained K after excluding reduced bodies. That narrowed scope limits model-proposed edits, not mechanical cleanup: mechanical rules still scan full retained K. F7 cleanup-only save can advertise the full eligible scope, without the maintenance top-24 cap. `prepareSave` forwards the exact advertised `semanticCandidateScope`; empty scope authorizes no semantic edits. Failure of optional extraction saves a valid manual M edit with a warning and without model-dependent cleanup.

### 5.3 Main-Request Capacity Check

Maintenance controls working scale; admission checks this request. Post-maintenance L excludes undelivered D, and no fixed reserve can fit arbitrarily large D. On delivery, check actual model, system/tools, messages, media, and output options against the main input boundary. H and admission are not independent M schedulers. Only explicit `budget.inputLimit` authorizes rejection based on the main estimated input alone; catalog-based planning estimates are diagnostic. Payload growth and native output clamp safety have separate checks.

- Pi owns bounded compaction/retry for a local capacity refusal recoverable by retiring old history. Do not send a request rejected by the enforced budget or ask the user to resubmit the same input.
- Distinguish local refusal, provider errors, user cancellation, and maintenance failure. Do not treat cancellation as overflow or use admission to withdraw or reorder queues, drop extension notices, or add input twice.
- Auto-compaction off remains off. Explain explicit compaction, smaller input, or choosing an appropriate model. Do not commit on cancelled or invalid maintenance or mask failure with recursive retry.
- Diagnose indivisible oversized input, missing legal retireable prefix, impossible budget, or unsupported configuration. Do not hide user input reduction behind endless compaction.

### 5.4 Tool Call Associations and ID Scope

A model tool call carries its name, ID, and arguments; the host result carries the matching ID, name, status, and body. Some providers use globally random IDs; local models, gateways, and deterministic counters may reuse locally scoped IDs such as `call-1` across turns.

1. **Sequential reuse:** IDs need only be unique among pending calls. Matching a result settles its call and removes it from that set. Later assistant calls may reuse the ID without `Duplicate tool call` at admission or during maintenance.
2. **Ambiguity:** Two pending calls with one ID, whether in one assistant message or before the first result arrives, fail locally with `INPUT: Duplicate tool call <id>` and zero HTTP requests.
3. **Exact result matching:** Match pending ID and tool name, retaining result status. Orphan, duplicate, or name-mismatched results and remaining unresolved calls fail before transport (`INPUT`), not in the serializer or model.
4. **Legal cuts:** `legalCuts(active)` records message boundaries only when `pending.size === 0`; maintenance cannot split a call and its result.
5. **Context associations:** `associationsOf` links each occurrence by message sequence using `callOrder` and `resultOrder`. Reused IDs do not merge occurrences, lose entries, or mispair arguments and bodies.
6. **Evidence:** Controlled transport and local serialization establish stock Pi/pi-ai construction, admission, and cut invariants, not acceptance by arbitrary remote models or vendor protocols. The local guarantee is limited to complete, unambiguous tool pairs. The reason for repeated IDs in the original user session remains unknown.

## 6. Pi Integration and Persistence

### 6.1 The Host Owns Maintenance Scheduling

Use `session_before_compact`: Pi supplies timing and the active path; Nunc returns `summary/details/firstKeptEntryId`; Pi skips its default summarizer, persists, and rebuilds. Normal maintenance yields a single result. The hook reads already-delivered history, not host pending queues. Later D is checked under §5.3.

Pi's existing automatic trigger is:

```text
H = current Pi model contextWindow − compaction.reserveTokens
```

Use effective Pi settings rather than an independent Nunc scheduler. A larger reserve can trigger earlier and must account for both main and extraction headroom. Host defaults are not mandatory settings for a workload.

The public `ExtensionContext` does not expose reserve mutation. Choose the working range through Pi settings; do not claim automatic per-model threshold rewrites. If that becomes necessary, use a public target-Pi seam, not a private hook or core patch by default. `bindHostSettings` is a stateless, read-only event-bus binding to an explicitly selected host settings owner; Pi and the host remain responsible for refresh and errors. Per-model settings and trusted-project precedence apply through the current settings source.

Pi uses `keepRecentTokens` in native preparation; Nunc then chooses K using its own budget. Preparation may not reach the hook if the initial keep consumes all history or no prefix can retire. Check reserve and initial keep together.

Explicit `/compact` and native overflow use the same maintenance semantics. If automatic compaction is off, trigger manually. `ctx.compact()` aborts first on the manual path; do not call it from every `context` hook or claim this would roll without interruption.

Public interfaces: [Pi settings](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/settings.md) and [Pi compaction and extension takeover](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/compaction.md). The lock uses Pi/pi-ai `1.7.0` and supports stable `^1.7.0`. Early `0.85.0` component observations are historical only. Public documentation and component checks cannot guarantee arbitrary-version compatibility.

### 6.2 One Snapshot, One Commit

Ordinary maintenance saves slots and minimal format data in `details.nunc` of one native `CompactionEntry`; its summary is rendered from the same candidate. Pi alone owns persistence. Do not introduce a database, double-write ledger, second hash/CAS protocol, or audit copy.

[UI.md §5](UI.md#5-manual-memory-commits-and-compatibility) defines the implemented manual-save exception. A native entry saves an M-only revision. The adapter projects the selected path's latest checkpoint plus applicable later revisions; main context gets one effective M, and K and its boundary stay unchanged. The next native checkpoint absorbs effective M without replaying those revisions. A save affects newly constructed requests, not in-flight ones. Manual saves are excluded from maintenance freeze through native settlement. Unabsorbed updates need the current Nunc implementation; unload or downgrade reads the last native summary.

Same-session resume uses effective memory and originals on the selected path. An external or legacy summary can enter as one text slot and follow ordinary maintenance. Do not auto-import another session. Process-local stable anchors are keyed by `(sessionManager, sessionId)` and remain separate from memory content and revisions.

A normal candidate requires a complete terminal response, valid references, and budget checks. Truncated output cannot commit just because some JSON parses. Normal maintenance selects zero or one logical extraction request, with no structural repairs or history replay; bounded transient transport retries do not add another extraction stage. Required-item capacity failure adds no retry. Cancellation, extraction failure, and model/path/session changes cannot commit stale candidates. In rolling mode, later append-only D is not a branch switch: the frozen leaf must remain an ancestor, and frozen sources, M, and cleanup state must be unchanged. Retain-none (`firstKeptEntryId: null`) cancels on any leaf advance before handoff; Pi cannot guarantee an atomic check against later writers after the hook returns. A context edit targeting frozen source invalidates the candidate.

A completed ordinary `RESPONSE` failure (including malformed or truncated output, excluding abort/error responses) may hand off the deterministic Mechanical Window Roll Fallback: unchanged M, retained K, frozen cut, lossless mechanical cleanup, and explicit carrier/UI warnings. The engine still reports extraction failure. Failures in explicit `compact-for` or `/nunc flush`, configuration/capacity failures, transport errors/aborts, and cancellation return `cancel: true` before handoff; they do not change M or the history boundary. Do not use an empty result to signal failure, since Pi may fall through to its default summarizer.

Pi owns append and rebuild after handoff. Nunc confirms its native save only when `compactionEntry.fromHook`, the cut, `details.nunc`, and `details.mechanicalFallback` match the pending candidate. A superseding handler cannot confirm Nunc's candidate or `compact-for` success. Nunc does not add transaction rollback or replay for host write/rebuild failures. Host authentication and path copying remain native.

A rolling `firstKeptEntryId` points to a legal context-visible boundary. For retain-none, the adapter hands `null` to Pi, which saves the checkpoint ID as its own `firstKeptEntryId`; confirmation also checks the frozen parent leaf. Main and maintenance use only effective M; older compaction summaries inside the retained range must not reappear as active memory. Preserve legal K overlap across earlier checkpoints. Narrow context normalization can exclude superseded carriers without rewriting K or moving all cuts past the latest checkpoint. Equivalent implementations must preserve the same invariants.

Support requires persistent sessions and a single custom compaction owner. Nunc does not detect other extensions by name or edit their settings.

### 6.3 Independent Request Admission and Ownership

Persistence/rebuild ownership is separate from admission. Native `CompactionEntry` owns maintenance, not a parallel `CustomEntry` M/K scheduler, duplicate history map, or SDK host. Manual M-only commits are the explicit §6.2 exception and own neither K, scheduling, nor host writes. Use public provider registration and lookup to wrap the current native Provider for admission and error reporting, then delegate its transport. The wrapper does not generate memory, save snapshots, or duplicate serialization or authentication.

- The Pi adapter supplies frozen active evidence, model, policy, budgets, and legal boundaries to the engine; it checks the candidate still matches session/path/model/options.
- The engine returns a complete candidate or an explicit failure. It does not own queues, main admission, Pi commit, or recovery. Admission shares accounting conventions, not a second M.
- Main admission checks the actual delivered Context and resolved options. Stock `streamSimple` with the current session and nonempty run signal is in main scope. Delegate fitting requests; local capacity refusals identify Nunc and use Pi's native bounded overflow handling. Other extensions' independent calls delegate unchanged. Native `context` → `context_with_system` composes system state before admission; context edits do not become maintenance sources just because they affect a main request. Declarative headers use configured literal values and environment references without a shadow runtime.
- Maintenance uses a one-shot `AsyncLocalStorage` binding; same model and provider do not establish origin. A repeated or changed binding for the same context must not escape as an independent call. Maintenance does not enter main admission recursively or trigger another maintenance. Session and signal give scope, not unique caller identity.
- Main payload callbacks are a same-principal cooperative seam, not a wire-schema firewall. Shared `onPayload` checks preserve native stream and model fields where present, bound output caps by authorization and serializer floors (including coupled thinking on reductions), reject unsupported image growth, and charge positive aggregate serialized JSON token growth against the explicit input limit and applicable native clamp headroom. Growth accounting uses constant-size arithmetic (O(1) once the two serialized token estimates are available), not a provider-specific tally of edited fields. Serialization, binding comparison, and applicable image footprint checks still traverse payload data. Observation, in-place mutation, and replacement are allowed within these guards. Mutation outside a pure output-cap adjustment loses receipt binding to the original R; it does not erase unrelated valid receipts. Diagnostics report categories without content. Maintenance, unlike main, rejects other mutations beyond valid cap adjustments and Nunc's canonical Google JSON Schema declaration.
- Verify provider compositions, legacy overrides, and output defaults against declared supported configurations. Later context hooks may add or remove their own messages; Nunc need not load last. Nunc does not guarantee arbitrary provider or extension combinations, or correct receipt attribution for arbitrary rewrites of its memory carrier. Diagnose unsupported combinations without pretending to have verified the complete request.

TUI `ctx.abort()` returns queued input to the editor and clears the underlying queue. Do not use it as an automatic capacity recovery step or wait inside an active request for abort-first `ctx.compact()`. Genuine user cancellation stays native. Equivalent public integrations must verify queue preservation, cancellation, one native commit, and pre-send refusal. RPC success alone cannot substitute for TUI evidence.

### 6.4 Evidence: Time and Scope

Early stock Pi 0.85.1 CLI/RPC probes demonstrated pre-send rejection via a public Provider wrapper, two rolls and recovery in an experimental self-owned snapshot path, and native overflow compaction/resumption after local refusal. That experimental M/K scheduler did not ship and cannot prove manual M-only revisions. One direct cancellation probe expected `aborted` and observed `error`; preserve that historical failure, and do not infer respect for user cancellation solely from `stopReason`.

Later native maintenance integration, real TUI/queue/cancellation, overlapping rolls, recovery, live continuation, and original project acceptance have completed records. Native/cooperative composition fixes have their own records. Use the relevant plan evidence for targets and limits; early fixed-M probes cannot replace it.

Current UI has native controlled observations and mechanical regression coverage. For UI changes, device IME, window resizing, and theme observations require applicable human evidence. Check manual saves, two tabs, and layout under [UI.md §7](UI.md#7-verification-and-evidence-boundaries); read latest budgets and commands against current source and affected checks. Historical completion does not certify all later UI behavior, and documentation alone does not invalidate unchanged observations.

## 7. Policy and Configuration

Nunc and verification inherit Pi's effective model/provider/options/settings by default, including startup arguments and runtime choices. Use public `ctx`, model registry, and request options. A standalone process can only resolve its own defaults; forward another runtime's unsaved selections through public context or ordinary non-secret parameters rather than assuming discovery. Do not create a parallel catalog or require manual re-entry of every default.

Override only differences a named test requires and record the reason and actual values. Do not silently alter main output or thinking for budgets. Uncapped Codex can use a smaller planning reserve, but authorization still covers native output capability. Unknown subscription costs remain `null`/unknown.

Isolate new test sessions, working directories/files, outputs, and bounded effects while reusing native Pi settings and authentication. Do not copy whole profiles, build credential-copy or auth-handoff services, or implement OAuth storage, refresh, or login. Do not require API key accounts instead of Codex OAuth. Credential values and source locations stay out of stdin, argv, and reports. Native auth resolution, refresh, and required writes remain Pi-owned; auth bytes are not promised frozen. Protect existing sessions, saved defaults/settings, and other projects. Producers use fictitious native profiles and controlled services; live authentication and model observations are downstream runtime work.

One generic built-in policy supports mixed work. Optional user policy supplies retention preferences, style, and correction rules without task-by-task switching or model-driven rewrites.

Example:

```json
{
  "policyFile": "./memory-policy.md",
  "memory": { "fraction": 0.10 },
  "rolling": { "keepRecentFraction": 0.5 },
  "model": "openai/gpt-6.2-sol:low",
  "models": ["openai/gpt-6.1-terra:medium", "google-vertex/gemini-4-hydrogen:low"],
  "extraction": { "toolResults": "auto" }
}
```

- `policyFile` is optional. For file configuration, relative paths resolve from its directory; for Pi settings, they resolve from the session cwd.
- Optional `memory.maxTokens` bounds maintenance planning. `memory.targetTokens` (default `8192`) supplies the organizing target via `memoryTarget(config)`. Without `memory.hardMaxTokens`, the hard limit is `null`; an explicit hard limit independently bounds extraction candidates and participates in the proactive patch growth limit `min(memoryTarget, explicitHard ?? Infinity)`. It does not retroactively shrink saved M or guarantee correct forgetting. Non-growing patch recovery is allowed. Use `hardMaxTokens` for an intentional explicit saved-memory ceiling.
- `rolling.keepRecentFraction` defaults to `0.5`. Without an explicit fraction, `keepRecentTargetTokens = settings.keepRecentTokens > 1 ? max(1, settings.keepRecentTokens) : min(32768, max(1, floor(triggerTokens * 0.15)))`. An explicit positive integer `rolling.targetTokens` sets a soft target; configuring the fraction alone does not imply the default soft target. These are retention knobs, not reductions in the maintenance model's input capacity.
- Pi settings own automatic maintenance and H. Cached tokens count for capacity.
- `nunc.model` sets the configured Role B selector; `nunc.models` supplies ordered Tab completion presets, not routes to try. `/nunc model <selector>` overrides only Role B for the current session, without writing to disk; `/nunc model default` clears the override. Validate explicit selections without silent substitution. See [Pi configuration](PI.md#load-and-configure) for settings precedence and compatibility, resource, and cross-provider data disclosures.
- `extraction.toolResults: "auto"` uses the two-stage diet in §5.2. `"full"` prohibits tool-body truncation.
- Example settings are adjustable. No task-category router, use counters, decay function, weight DSL, or cross-session toggle.

Extraction policy requires active-task focus and covered continuation dimensions, independently maintainable slots, and concise Markdown, leaving layout flexible. It cannot override budgets, source bounds, or session scope. Policy changes apply at the next maintenance, with one frozen version per attempt and no automatic bulk rewrite. Coordinate machine protocol updates with the parser; user policy alone cannot implement required-item protection.

## 8. Project Delivery and Final Acceptance

### 8.1 Incremental Delivery and Scope

First connect Pi trigger → legal B/K → maintenance on the current model → incremental M → Pi commit → continuation with K and same-session recovery. This exposes integration issues early; it is a checkpoint, not final acceptance. The completed project must cover all required behavior, including failures and integrated operation.

Keep §1 scope. Do not add multi-user features, other host integrations, release promises, extra providers, or benchmark victories to the acceptance definition. Policy frameworks, separate schedulers, and multi-provider cache layers are not required. Protocol, settings, carrier, and recovery mechanisms are replaceable if required behavior holds; testing all unchosen alternatives is unnecessary.

### 8.2 Coverage of Required Behavior

Map each necessary requirement to its implementation and evidence. Record met, unmet, or missing evidence. The index below does not replace the detailed sections. Record options and applicable boundaries without treating unchosen alternatives as defects. Acceptance remains incomplete while necessary requirements or evidence are missing.

| Requirement | Final behavior and boundaries to verify |
| --- | --- |
| Session and sources (§§1–2, §5.1, §6) | Main requests include all M and delivered active originals under the cleanup contract. Maintenance covers frozen R_t; D stays out until delivered and then enters normally. No mandatory memory tools or extra fetches. Pi keeps complete JSONL; same-session resume, `/new`, and tree/fork/clone follow the selected path. |
| Rolling and incremental memory (§§2–3) | Legal B/K boundary and tool links; unchanged K content and order; body reuse, correction, replacement, merge, and retirement; model proposes edits and retention, code validates references and whole-slot budgets. |
| Requests and budgets (§§4–5, §6.3) | Actual main and extraction input/output, reserve, cached/unknown usage, media and defaults. Newly delivered large inputs are checked at admission; recoverable refusals enter bounded native retry, others fail explicitly. Reduction affects only permitted extraction input. Forecast post-roll growth, and recalculate on settings/model changes. |
| Lifecycle, failures, persistence (§§3, 6) | Automatic, manual, and overflow maintenance use the same semantics and hand off one valid candidate. Failure, cancellation, failed recovery, or model/path/session change cannot commit invalid candidates or fall through to default summarization. Keep local capacity distinct from cancellation; preserve queues and extension notifications without input replay or recursive maintenance. Distinguish pre-handoff and Pi-owned post-handoff behavior. |
| Recovery and compatibility (§6) | Actual selected-version TUI/RPC, persistent commit/rebuild/resume, and repeated rolls with only latest M and legal unchanged K spanning checkpoints. Clarify legacy summaries, reload, model/provider/settings changes, and supported compositions. Historical controlled Pi 0.85.1 and 0.85.0 engine checks are not full product acceptance. |
| Policy and settings (§7) | Generic built-in policy, optional user file, documented relative paths and configuration interface. Preserve source, capacity, and session boundaries. Updates apply next maintenance; each attempt and any applicable recovery use frozen policy. |
| Continuation and verification (§§8.3–8.4) | Full regression on the integrated candidate and actual host and authorized model behavior. Cover required conditions in scenarios and verdicts, and disclose limitations and unverified paths. |

### 8.3 Real Host, Models, and Final Regression

Run the complete required regression on the final integrated candidate, including normal, boundary, failure, cancellation, recovery, and compatibility paths. Earlier component checks help diagnosis but do not replace integration evidence. Refresh affected evidence if implementation, settings, or target environment change. Reuse still-applicable observations with unchanged inputs.

On the selected native Pi host separately verify frozen maintenance sources and complete actual request input. Observe scheduling, trigger configuration, snapshot commit/rebuild, multiple overlapping rolls, continuation, and same-session recovery. TUI must cover adding instructions during work, queued extension messages, capacity recovery, and cancellation. RPC supports automation but does not prove TUI queue/editor behavior. Observe main-vs-maintenance classification, actual delegation after recovery, model/reload changes, and supported compositions without mocking the Provider seam being tested.

Use the authorized main and extraction selections for actual continuation and maintenance evidence, respectively. Record any target projection separately from requests. Record effective capacity, usage/cache usage, task cost, and latency; mark unknown or unavailable data explicitly, not as zero or guaranteed cache benefit. Interface documentation, source inspection, controlled replies, and JSON parsing cannot replace real continuation. A real host with a controlled service can prove model-independent lifecycle mechanics; fixed M does not prove memory generation, retention quality, or overall acceptance.

The original complete delivery was preauthorized; before new execution bind the actual task target, effective non-secret settings, call/token/time bounds, and known costs. Do not add free-text approvals or a default inherited receipt layer. Unknown subscription billing is neither zero nor a hard USD guarantee. Prevent duplicate calls, mixed targets, quota overruns, and reruns after unresolved effects. If a genuine permission boundary or public mechanism prevents default inheritance with task isolation, state the gap rather than building credential workarounds.

Evidence should identify the integrated build, Pi and model/provider, effective settings, covered requirements, observations, and limits. Judge each necessary requirement. Support claims need matching evidence and cannot cover behavior outside recorded boundaries.

### 8.4 Continuation Scenarios and Outcomes

Choose real continuation scenarios that cover the necessary behaviors. Equivalent cases are acceptable:

- K confirms, overturns, or changes the use of a judgment in B.
- Exact continuing conditions still affect actions across multiple rolls.
- Work resumes after a topic change.
- Finished processes retire without repeating ruled-out routes.
- Very large tool results, pause/resume, and switching from a large to a small window.
- New corrections and queued instructions arrive after the maintenance freeze. Capacity recovery continues delivery without duplication or loss, and automatic maintenance does not restart a user-stopped run.

Evaluate actual task results, violated constraints, repeated failed attempts, user restatements, and full-task cost and latency. Complete-looking memory or a model repeating a standard answer does not independently establish work quality.

Original comparative testing was meant to improve the design, not block implementation in advance. The extraction revision adds [EXTRACTION.md §7](EXTRACTION.md#7-native-comparison-and-acceptance): native Pi, baseline Nunc, and revised Nunc, with defaults and matched budgets reported separately. Match model, task, legal cut/K, and usable context, charging wrappers, file lists, and actual call differences. An improved K-aware summary may appear as an auxiliary arm, not a new native baseline. If native retains information useful for continuation that Nunc loses from M, K, and reliable recovery paths, record a regression. Do not claim native parity without real behavioral evidence. The sole authorized exception to the prior exclusion was one fresh isolated MemoryArena native/Nunc comparison using the existing selection protocol, without retries or tuning for scores. Source delivery includes no unauthorized live calls.

Unselected retired details may be lost. Finite memory cannot guarantee full recovery of arbitrary old topics; ordinary external artifacts carry long-term records. The goal is continuity of ongoing work and efficient use of finite context, not comprehensive answers about all past history.

Settings fields, trust and precedence follow [Pi configuration](PI.md#load-and-configure).

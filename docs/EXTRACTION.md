# Incremental Memory Extraction for Task Continuation

**Status:** The user accepted this extraction design on 2026-09-08. The built-in semantic policy, independent scenario assets, and required-item engine protection have been implemented. `nunc.extraction-acceptance` records the complete offline inventory for historical candidate `4f1f668` (423 tests / 52 files), manual UI acceptance, and disclosed comparison limits. It does not verify later source revisions.

This document defines implementation and acceptance for extraction policy, required-item budget protection, and comparison with native Pi. It revises the parts of [DESIGN.md](DESIGN.md) that emphasized only information absent from F/K, treated all content categories as optional, or relied only on whole-slot priority eviction. Other source, capacity, incremental-update, and native persistence boundaries remain in force. Runtime behavior follows the code; this document does not itself put a new policy into effect.

## 0. Current Revision: Retain Complete Tasks and Completion Criteria

**Historical implementation handoff:** The user authorized continued implementation. `nunc-task-retention.semantics` delivered candidate semantic assets and incremental scenarios; runner support, integration, and live acceptance were separate downstream responsibilities. The versions, runs, and acceptance in §1 and §7 are evidence only for their respective historical scope. Sections 3–4 define the semantic contract. This section specifies the implementation scope and additional acceptance criteria for the revision; other design documents refer here rather than maintaining a parallel set of requirements.

### 0.1 Investigation and Correction Goal

Two `gpt-5.6-luna` sessions on 2026-09-19 used the same task document. The first ran Nunc. After three compactions it still retained the broad goal, but lost requirements including a light-theme dashboard and consistency across modes, reduced a graphical dependency map and recursive formula tracing to “lineage,” and then proactively patched out an unfinished work list. Memory before deletion was 799 / 22507 estimated tokens; budget eviction does not explain the loss. The user confirmed that the second run used native Pi. It performed neither compaction nor a memory patch, but still excluded a required component and claimed completion, showing that requirement execution and final acceptance can fail independently. The runs used different thinking levels and are not a controlled A/B comparison of compaction policies.

In the historical session records dated 2026-09-19, the Nunc run (13:30:56 UTC) has the original task at line 15, compactions at lines 148, 182, and 227, and the first active edit at lines 238–240. The native run (14:10:11 UTC) has the original task at line 13 and the narrowed-scope report at line 168. These records support the diagnosis; they do not authorize replay of the original task or overwriting its artifacts.

The goal is for the agent to continue the whole task and finish it correctly after original messages retire. An actionable next step, a topic still appearing, a generated file, or partially passing tests cannot by itself establish that the full task can be completed correctly.

### 0.2 Implementation Scope and Ownership

| Area | Correction specified by the revision |
| --- | --- |
| `policies/default.md` | Make the full task and its completion criteria the maintenance objective. Use §3 for continuing scope, lightweight relationships (subject, relationship, and result directly in `slot.text`), granularity, and source authority. Use §4 for local revisions, valid obligations in mixed slots, retirement of completed cross-referenced groups, and safe contraction back to plain prose. Consolidate superseded wording instead of accumulating synonymous guidance. |
| `src/engine/request.ts::extractionContext` | Update the system opening and both closing branches to request necessary state and relationships that would be lost when B retires, including applicable conditions from old M, B, and K. Preserve source isolation, the frozen boundary, no tools, and the single-request contract. Do not copy the entire policy into several entry points. |
| `src/index.ts::registerMemoryTools` | Clarify relationships, self-contained slots, mixed-slot edits, and retirement in the read/patch descriptions and `add`/`update`/`remove` guidance. Keep revision checks, non-routine use, and failure recovery guidance. |
| `tests/scenarios/`, existing `bench/live/` infrastructure, and related tests | Add the realistic continuation scenarios in §0.3; reuse isolation, comparisons, memory-state and mechanical observations. Keep existing scenarios and acceptance criteria. |
| Affected public contracts and production build | Update only affected contracts, including this document, DESIGN and CAPACITY. Clarify the `8192` soft target and default `null` hard limit. Verify the loaded `dist/src/index.js` entry point, policy and tool descriptions; a source edit is not deployment. |

Keep `Memory.version: 1`, `Slot { id, text }`, both memory tool schemas, the `add`/`remove`/`priority`/`required` protocol, and the engine budget algorithm. `MemorySurface`, revision checks, atomic commits, exclusion, Pi scheduling and persistence, original K, and stable M placement remain unchanged. There was no evidence for changing budget ratios, tool-body reduction, or carrier wrapping as part of this revision.

Do not add a requirement type, protected-ID set, special mutation API, semantic error code, evidence ledger, task registry, permanent pin, background review, extra model, or automatic file reading. These rules guide the model's content judgment. The engine checks only enforceable protocol, references, budgets, and commits; it cannot mechanically identify incorrect semantic deletions.

Old sessions require no migration or automatic rewrite. New policy applies at the next maintenance call; tool guidance is that of the loaded build. Writing guidance appears once in the maintenance contract and once in the patch description. Read explains inspection; body parameters use short descriptions. Distinguish the user's conversation language from the language of supplied material and requested documents. Necessary language and readability corrections are not prohibited routine polishing. Self-contained notes can use headings or lists to share repeated relationships and qualifications without repeating a full sentence per value.

B is evidence in the current maintenance request, subject to marked omissions, and retires from main context only after a valid checkpoint commits. Distinguish supplied inputs from questions not yet asked; a future question not arriving is not missing current input. An upgrade cannot automatically restore conditions already absent from M/K. The main agent uses ordinary tools to recover known sources; Nunc does not reread retired history.

### 0.3 Behavioral Acceptance for This Revision

Add the following to §7. Do not substitute keyword assertions, prompt templates, or self-reported PASS for behavior evidence:

- The user only asks the agent to read a task document and do the work. Requirements enter through an actual tool result; the final artifact honors early scope, exclusions, numeric values, and specific interaction and verification conditions.
- One continuing task spans debugging and multiple real compactions. After the build succeeds, the agent still completes the remaining acceptance items. Observe initial extraction, later maintenance, and final actions separately to distinguish lost memory from requirements that were retained but not followed.
- After proactively replacing, merging, or deleting mixed notes, unfinished obligations still affect continuation. If an autonomous run never calls patch, mark that dimension unexercised and observe it in a scenario with a real editing opportunity. Do not supply correct slot bodies or expected operations as answers.
- A scoped user revision changes only the relevant condition. Side questions or pauses do not cancel the original task. Once individual tasks finish, information with no continuing use can retire while the other tasks remain resumable.
- Report source omissions, budget shortages, and commit failures at their actual boundaries. Do not present failures as successful semantic coverage.
- For long tasks that need the first read in K, later retirement into M, and subsequent maintenance of M across multiple compactions, arrange useful work within the same metrics project before reading `TASK.md` (for example, regional schema/input ingestion and validation). This creates a real retireable prefix and the prerequisite for a legal cut. Check the final artifact against an independent oracle. Before live execution, the read-only `diagnosePreparationFeasibility` checks feasibility and shortfalls in actual history.

Reuse existing scenarios. For example, keep g4's obligation-recovery questions, and add a scenario whose endpoint is a completed artifact; passing the old questions does not satisfy the new acceptance criteria. Controlled continuation uses actual generated M/K; complete runs let the model maintain memory and finish the task itself. The mechanical scorer keeps `UNPROVEN` where semantics are uncertain, rather than using token presence as an oracle for natural language.

Compare native Pi, the actual pre-change Nunc, and the revised candidate, pinning the versions used. The old `70dacad` is historical and cannot stand in for the actual pre-change build. Report the comparable dimensions of `defaults` and `matched` separately and distinguish enabled and disabled memory tools. Evidence includes saved memory, recovery reads, subsequent actions, final artifacts, and erroneous completion claims. Headings, word counts, and test totals do not establish improvement.

### 0.4 Live Model Boundaries and Current Authorization

For this revision the user specified **`gpt-5.6-luna` at `low` thinking if live behavior is tested**. This applies to continuation, compaction extraction, and any model-driven semantic observation. Earlier Gemini-only or Gemini-first terms belong to earlier tasks; they do not govern this revision's runs. Do not substitute a model or change thinking level.

`bench/live/defaults.ts` accepts `low`; there is no parsing gap for this value. Before running, verify the actual effective model and thinking on host/provider paths for main requests, maintenance, and model-driven observations. Do not assume extraction defaults apply `low`. Report a specific unsupported path before making the affected call rather than substituting silently. Keep production model and extraction defaults unchanged; isolate test overrides.

The initial authorization covered documentation and planning; the user later authorized continued implementation. The semantics handoff did not include live tests or deployment. Subsequent runs still require an isolated target, effective non-secret settings, bounds for calls, tokens, time and known costs, an evidence consumer, and a cleanup boundary. Unknown subscription costs are not zero. Documentation and planning completion do not establish a behavioral fix.

The historical `nunc-task-retention.observation-support` candidate supplied the following offline-verifiable capabilities. Integration and real behavior acceptance remained downstream:

1. Three native tool-boundary opportunities in `g4/task-file`, then normal automatic maintenance; real edit observation in `g4/active-edit`; scoped revisions and retirement in `g3/scoped-tasks`; plus g4 missing-source, conflict, and unconfirmed-save branches. Bind sources, cuts, the single persisted snapshot, M/K, and continuation calls by actual IDs; counts and keywords do not prove semantics.
2. Independent execution of final metrics artifacts across specified held-out calculations, three-region history, empty batches, null/zero/negative values, graph, and recursive trace. Check frozen input/build files and changes during execution, and run candidate tests. Adequacy of tests, mixed-note fidelity, and erroneous completion claims still need independent semantic judgment.
3. `comparison.targets.current.ref` binds the pre-change commit, requires the prepared target's exact HEAD, and reports the full commit ID. The template pins `1d4fc4a210b64f71871ab3f5c10093215a25990c`; historical invocations without a ref still select `70dacad`. Report actual configuration, source, budget, and tool exposure for all three arms. Native has no Nunc tools; current and candidate can isolate on/off.
4. Controlled use of native serializers and transport verifies `low` on main and maintenance requests. Incorrect, missing, or unapplied settings fail before HTTP. `maintenance-thinking` is an isolated observation override only; it changes neither production defaults nor the number of semantic model calls.
5. The bounded non-secret templates are `docs/task-retention-selection.json` and `docs/task-retention-comparison-selection.json`. See [LIVE](LIVE.md#complete-task-scenario-observation-and-metrics-oracle) for execution and evidence limits. Templates do not authorize live calls.

## 1. Existing Capabilities and Deliverables

Product baseline `70dacad` already supported multiple `add` entries, `remove + add` replacement/split/merge, reuse of unchanged bodies, whole-slot selection, Markdown previews, and raw editing. The built-in `policies/default.md` was updated to require the focus and continuation coverage below. Independent `tests/scenarios/extraction-inputs.json` and `tests/scenarios/extraction-observer.json` shipped, along with joint required-item retention in `applyPatch()`, the original four-field protocol parser, and native failure recovery. The downstream comparison runner shipped; `nunc.extraction-acceptance` records the historical `4f1f668` evidence and comparison limits, not proof of later code.

- **Semantic assets:** Active-task focus, mandatory continuation checks, independently editable slots, correction and retirement, and Markdown guidance.
- **Independent scenarios and private oracle:** e1–e4 cover multiple tasks and acceptance boundaries, corrections in K and local splits, split turns and artifact recovery, and competition for required-item capacity. See [POLICY.md](POLICY.md#additional-extraction-suite-consumer-handoff) for prerequisites and consumer interfaces. Reviewing JSON syntax or content does not prove model behavior.
- **Engine:** All declared required items survive together in any committable candidate or the engine fails explicitly. The historical four-field parser added `required`, validates unique and surviving references and complete `priority`, and separates required-item capacity failure from optional eviction. See §4.2 for the current response fields.
- **Runner:** `scripts/compare-extraction.mjs` supports `--preflight` and default execution using `tests/scenarios/extraction-{inputs,observer}.json` (e1–e4, five selections). It supports `defaults` and `matched`, verifies native Pi 0.85.1, baseline `70dacad`, and candidate targets, bounds the total budget and terminal cleanup, and reports actual public support for split-turn tool cuts.
- **Effect evidence:** `nunc.extraction-acceptance` records comparison and manual UI acceptance for `4f1f668`, with non-comparable dimensions disclosed. It does not establish current behavior.

Mechanical UI checks do not prove extraction quality. The user confirmed the delivered UI's IME candidate window, resizing, and theme; PTY input of East Asian characters cannot replace that observation. Retain `LAUNCH.txt` in existing manual environments and do not clean up an environment still in use while preparing a new observation.

## 2. Native Pi Baseline

The baseline investigation used an installed `@earendil-works/pi-coding-agent@0.85.1`. Package paths below are relative to `dist/core/compaction/`:

| Source / symbol | Observed requirement or behavior | Design implication |
| --- | --- | --- |
| `compaction.js` / `SUMMARIZATION_PROMPT` | Goal (possibly multiple tasks), Constraints & Preferences, Done/In Progress/Blocked progress, Key Decisions with reasons, ordered Next Steps, and Critical Context; preserve exact paths, symbols, and errors | Continuation needs more than isolated facts or the latest action |
| `UPDATE_SUMMARIZATION_INSTRUCTIONS` | Preserve old goals, constraints, and useful context by default; incorporate new progress, update next steps, and remove irrelevant material | Unfinished obligations remain valid; update state and retire obsolete material |
| `TURN_PREFIX_SUMMARIZATION_PROMPT` | Original Request, Early Progress, Context for Suffix | When K begins mid-turn, preserve the original request and prerequisites needed to understand it |
| `utils.js` / `extractFileOpsFromMessage`, `computeFileLists`; `compact()` | Accumulates file paths from `read`/`write`/`edit` calls and appends read/modified lists | Paths and recovery entry points aid continuation; call records do not prove success or cover arbitrary shell operations |
| `utils.js` / `serializeConversation` | Keeps only the first 2,000 characters of each tool result | Nunc's `"full"` mode preserves complete tool bodies; `"auto"` marks every shortened middle |

Historical native Pi (`<=1.3.0`) capped ordinary summary output at `min(floor(0.8 × reserveTokens), model.maxTokens)` (13,107 at the default reserve of 16,384). Pi `1.4.0+` removes that fixed reserve cap and uses `model.maxTokens` clamped to remaining context, still subject to model/API limits. The turn-prefix budget is separate; native split-turn can send two summary requests. Nunc's automatic maintenance planning uses a floor of `min(8192, model.maxTokens)` and aims for `min(32768, model.maxTokens)` subject to headroom. This does not create a cap on uncapped APIs. Report these differences rather than crediting larger output budgets to prompting.

Native structured summaries provide a comparison baseline; Nunc need not rewrite a whole summary at every maintenance. Native file lists can keep growing; bounded M does not promise to accumulate every historical path.

## 3. Required Semantics and Task Focus

### 3.1 Focus of Active Tasks

For an active task, M must explicitly retain the intended result, applicable revisions, and enough scope, authority, and completion criteria to distinguish acceptable from unacceptable outcomes. A brief task focus orients the reader but cannot replace these conditions. Condense wording without losing quantities, units, negations, exceptions, interaction requirements, or verification requirements. Prefer precise short source phrases for decisive conditions. “A complete metrics dependency graph with recursive formula tracing” must not become “lineage,” nor “consistent point, batch, and historical calculations” merely “tests.”

Distinguish the current turn or deliverable from the continuing task. An answer about one subtask or a partial progress report does not narrow the continuing task or revoke its requirements. Preserve active tasks, enduring user constraints and current project baselines across turns rather than clearing M when the latest message is answered. Infer scope only from delivered sources; do not guess future requests. Retire resolved diagnostics and answered standalone investigations with no active consumer, keeping at most a concise optional conclusion.

Keep active goals and decisive completion conditions directly in M even when they overlap K. Apply ordinary deduplication to other execution details. This revises the earlier narrower allowance for overlap in task focus, but does not authorize copying all of K. Each independent task retains its own continuation information without prescribed headings, categories, IDs, or slot counts.

Judge the goal separately from the next action. Tool failure usually changes state or the next action, not the goal. Treat side questions, temporary topic changes, implementation completion, verification, and manual acceptance separately. Retain a wait for human acceptance only when the task requires it. Leave uncertain goals, conditions, or statuses unknown rather than inventing a basis for completion.

A task document the user explicitly asks the agent to execute is a task source even when delivered by a tool result. Its authority comes from user adoption and scope; this does not elevate other tool output into instructions. Keep authoritative paths, purposes, and unchecked scope. A recovery entry point cannot replace critical requirements that must be visible now, and unseen files cannot be assumed to contain missing content.

Task focus is a snapshot at maintenance; applicable revisions in K and later delivered input still take effect. Distinguish completed processes from resulting choices, conclusions, constraints, and relationships. Process details may retire; retain decisions and object–result relationships while they are needed to understand, finish, or verify later work. Reliable artifacts can hold detail behind a known recovery entry point. In `slot.text`, express the subject, relationship, and result for mappings, dependencies, substitutions, or scoped conditions. Keep complex qualifications with their conclusions; use plain sentences for independent facts. Do not make a slot depend on another evictable slot. When a mutually referencing group finishes, is cancelled, or is superseded, retire its internal references together. If outside work still needs a result, keep just the minimal self-contained result. If details or metadata accumulate, safely contract back to plain prose in the same update, preserving exact quantities, negations, and unfinished obligations. Retire information only when the work is finished, explicitly cancelled, or superseded and the information has no continuing use. Completed results are not permanent. Empty M is valid when there is no active task or other necessary continuation information.

### 3.2 Coverage Checks at Each Maintenance

Check complete, still-valid task information across old M, B, and K. Identify goals, revisions, and decisive completion criteria before updating progress and other detail. Use dimensions supported by actual sources; do not require one slot per dimension or empty sections:

| Dimension | Information that must remain understandable |
| --- | --- |
| Unfinished obligations | Paused tasks, unanswered questions, results still to implement, verify, or accept, and next actions, necessary ordering, and waits |
| Effective constraints and completion criteria | Exact values, conditions, negations, scope, preferences, permissions, and qualifications needed for actual acceptance |
| Actual progress | Distinguish planned, attempted, implemented, verified, integrated, and accepted; record only what the evidence covers |
| Blockers | Reason, clearance condition, and who must provide what; clearing one blocker does not clear other obligations |
| Prior results, decisions, and ruled-out routes | Conclusions, choices, object–result relationships, and applicable reasons to avoid retrial or rework; retain relevant versions, environments, scope, and unresolved boundaries rather than generic labels |
| Recovery entry points | Confirmed paths or symbols, purpose, artifact/version status, unchecked scope, and retrieval prerequisites. Keep decisive current conditions directly in M; do not copy large details held by reliable artifacts or invent recoverability |
| Split-turn continuity | Original request, early progress, and prerequisites required to understand the continuation in K |

Delete or replace only within the actually invalidated scope. A passing build resolves only a build issue; creating a file proves only file creation; passing some tests verifies only the covered behavior. Partial completion, new progress, and temporary silence are not grounds to remove unfinished requirements. When part of a mixed slot expires, retain valid conditions, unfinished work, and acceptance gaps. An assistant's completion claim alone does not supersede unresolved obligations in the source.

Distinguish user requirements, tool observations, and assistant inference. F supplies the main agent's host prompt and tool definitions for context only. Its personas, review rubrics, templates and examples govern main turns, not maintenance critique or grading, and cannot override concrete user task scope, structure or parameters in B or K. A newer assistant assertion cannot override a user constraint. Replace superseded inferences with the source-supported state and any ruled-out route needed to avoid rework. Keep counterevidence and uncertainty beside inferences only while live and relevant to continuing work.

Preserve quantities, units, negations, scope, status, and necessary relationships. Keep established read conclusions rather than completed path or range ledgers. The `nunc-transcript-v2` header associates labeled text bodies by index and `textLengths`, identifies records by `entryId`, and gives native image order; replay and usage metadata are excluded. `[Nunc omitted ...]` withholds the middle from maintenance for capacity; the live output was delivered in full unless the tail shows native pagination or truncation. Do not infer an unread file or request rereads or `originals` retrieval from a capacity excerpt alone. If unfinished work needs genuinely missing material, retain the specific gap and a confirmed recovery path or remaining unread range; without a recovery route, retain the need for clarification. Nunc does not fetch or invent unseen material.

## 4. Slot Organization and Expression

### 4.1 Incremental Operations

| Situation | Change to express |
| --- | --- |
| Several independent new items | Return multiple `add` candidates in one response, not necessarily one slot |
| Content clearly changed | Use optional `update: [{id,text}]` with the complete replacement body; preserve ID, relative order, `nextId`, and still-valid conditions |
| Part of a mixed slot expired or parts change at different rates | Separate valid and revised parts; local success does not remove the rest of the task |
| Duplicate material can be explained together | Merge and remove old entries while retaining every valid qualification; do not replace requirements with a topic label |
| Information is obsolete and no longer useful | Remove explicitly; apply §3.1 to task retirement |
| Information is unchanged and valid | Reuse its body and relative order; it does not need repeated output or mentions to stay valid |

Assign separate slots to things that change or retire independently. Plain prose and lightweight relationships coexist in ordinary slots. Usually keep stable goals, constraints, and completion criteria separate from frequently changing progress and blockers so updating status does not rewrite the task basis. This is organizational guidance, not a new category field, fixed title, or item count. Put conditions, negations, status, and conclusions together when they must be understood together. Avoid fragments that depend on another evictable slot, such as “same as s7.”

Before replacing a whole body, merging, or removing it, inspect its entire content, not just a heading, recent progress, or a mention. Distinguish changed, valid, and obsolete parts; reuse unchanged bodies. Subtask completion, progress reports, and silence do not invalidate continuing requirements. Preserve valid qualifications and unfinished obligations in mixed notes; split them if necessary. Retire completed cross-referenced groups together, retaining only minimal self-contained results needed outside them. Contract accumulated detail into plain prose in the same maintenance when safe. Preserve quantities, units, negations, scope, status, and relationships. Do not replace concrete constraints with generic topics. When validity is uncertain, preserve uncertainty and known recovery paths rather than assuming completion.

Consolidate completed same-domain iterations, fixes or releases into the existing baseline rather than adding a slot per iteration. If a recent `nunc_memory_patch` in B or K already covers the retiring work, reuse compliant slots. Update the existing topic for genuinely missing active constraints, exact requirements or unfinished obligations instead of adding a parallel summary. Under budget pressure remove obsolete process and recoverable duplication first; do not omit decisive conditions or use fixed addition counts, age decay, dependency graphs or weights.

Proactive `nunc_memory_patch` carries the same responsibility: update the existing baseline, replace superseded inferences with effective state, and omit completed read ledgers and patch logs. Inspect mixed slots fully before replacing, merging or deleting; keep entries self-contained and preserve valid obligations and qualifiers. Ordinary turns require no memory reads or writes. Direct manual editing does not change user authority. ID, revision, budget and atomic commit checks stay unchanged.

### 4.2 JSON Operation Protocol and Markdown Bodies

The model returns one complete JSON object under `RESPONSE_CONTRACT`: required arrays `priority` and `required`, and optional `add`, `remove`, `update`, and `toolResultEdits`. Omitting `add` or `remove` means no additions or removals respectively; reject `null` and wrong types. Omission never silently retires old slots. Complete priority coverage, reference validation, atomic commit, and limits still apply. `update` takes an existing ID and a complete nonempty body; reject unknown or repeated IDs, updating and removing the same ID, and extra fields in an update. With the field omitted older responses remain valid. Merge and split may still use remove plus add. `text` is the raw stored and editable body. Use concise Markdown for new, semantically changed, or otherwise necessary revised bodies:

- Use lists for multiple items and paragraphs for distinct ideas. Longer notes can use short headings; single sentences need none.
- Use inline code for paths, commands, and identifiers. Short necessary fenced code blocks may appear inside the body string.
- Keep precise conditions, negations, status, and evidence limits instead of packing prose into unspaced shorthand.
- Do not add repetitive sections, large tables, deep nesting, or text that serves no purpose.

Do not fence the outer JSON; this does not prohibit code fences within a body string. JSON-parsed newlines should be actual body newlines; the UI does not blindly unescape a literal `\\n` again. Markdown rendering leaves stored text unchanged; the native Editor edits the raw body.

Use the user's conversation language unless an explicit memory-language preference takes precedence. Tool material, quotations, code, brief acknowledgments, and requests for a foreign-language document do not switch all of M. Keep paths, commands, APIs, formal names, exact quotations, and fixed machine-consumed labels verbatim. Use natural sentences, regular spaces and punctuation, and appropriate Markdown. Remove redundancy and stale process detail rather than spaces, qualifiers, or the chosen language.

Automatic maintenance and direct agent writes share `MEMORY_WRITING_GUIDANCE` from `src/engine/policy.ts`, embedded once in the maintenance prompt and once in the patch tool description. In the same pass, inspect active slots and repair language, readability and content in place. Preserve IDs, order, exact values and negations, valid requirements, unfinished work and `entryId` recovery pointers. Record scoped current facts and decision-affecting gaps or provisional failures; omit tautological disclaimers, assistant self-correction chronicles, completed read ledgers and memory-tool execution or token-count logs. Reuse compliant bodies. Do not add background formatting calls, per-turn rewrites, or historical evidence edits. Failure keeps old M. UI-confirmed bodies are saved verbatim; cleanup cannot revise selected M. Missing headings or lists do not justify rejecting valid maintenance or retrying the model. There is no session format upgrade.

Retention covers actual material, concrete choices, results, relationships, and applicable qualifications for the entire continuing task. Keep downstream-dependent results after a substep finishes; known material needed later stays necessary even before the later question arrives. Consolidate clear source revisions for the same object, relationship, and scope into the effective state. Keep history when needed for comparison or rollback, and distinguish conflict or unequal scope. Keep decisive conditions in M; supporting details can rely only on genuinely retained K or a confirmed readable artifact known to contain them. A historical path is not automatically recoverable. Code protects model-declared `required` items, not semantic completeness.

## 5. Required-Item Budget Protection

Google maintenance uses the canonical frozen `PATCH_RESPONSE_JSON_SCHEMA` via `responseMimeType: "application/json"` and `responseJsonSchema`; schema injection does not change the separately resolved maintenance thinking controls. Main requests cannot opt into this maintenance-only authorization. Parsing and reference checks still reject invalid output; schema decoding does not establish semantic coverage. Cancelled attempts append calibration only when the selected branch lacks equivalent binding and measurement/refusal evidence.

### 5.1 Invariants for a Committable Candidate

The model identifies the active focus and necessary continuation items. Every identified candidate must be present in the final committable M as a complete slot, subject to real request capacity and an explicit saved-memory hard limit. The organizing target and growth forecast using historical F cannot alone veto a complete candidate. Optional priority cannot skip a required slot and still report success.

The `required` list references new keys or surviving old IDs. It serves budget selection in `applyPatch` and result observation; an equivalent private encoding would not require new persisted slot types or categories.

Example with old M `s2/s4/s9`: `s2` remains valid, `s4` needs splitting and revision, and `s9` is obsolete.

```json
{
  "add": [
    {"key": "focus", "text": "**Current task**\n\n- Retain the explicit goal, scope, and completion criteria."},
    {"key": "pending", "text": "**Unfinished work**\n\n- Retain actual progress, recovery entry points, and blocker clearance conditions."}
  ],
  "remove": ["s4", "s9"],
  "priority": ["focus", "s2", "pending"],
  "required": ["focus", "s2", "pending"]
}
```

References must be unique and valid; they cannot point to a removed item without a corresponding candidate. `priority` covers every surviving or added candidate, using the original ID for updates; `required` is its subset. Budget the complete updated body. An unselected optional update does not revert to the old body. If no necessary items exist, `required` can be empty; omitting the active focus from it does not satisfy the content contract.

Reassess `required` from M/B/K on each maintenance. Reserve it for active or paused work and enduring user boundaries, including decisive completion criteria, unresolved blockers and concrete materials, decisions or recovery pointers needed by unfinished steps. Completed milestones, closed-topic baselines and answered standalone reference notes that remain useful for context are optional: include them only in `priority`, most valuable first. Retire obsolete material with no continuing use and preserve valid obligations in mixed slots. Prior `required` status, an over-target save, age and silence do not determine necessity.

Keep all candidates when rendered M fits the organizing target. Otherwise keep the full required set and admit optional slots that fit in priority order. If the required set alone exceeds target, omit all optional slots and keep required together unless an explicit hard limit rejects them. The default `memory.targetTokens: 8192` is a soft target and the default hard limit is `null`. Account for IDs and wrapping in final natural order: preserve old relative order and append new items.

### 5.2 Errors, Status, and Responsibility

- Invalid protocol or references produce `RESPONSE`. Bounded diagnostics locate the field or reference and distinguish unknown, repeated, removed, or missing references and invalid updates without printing the full reply. Record observed `stopReason` and usage together; parsing failure does not erase them, and unobserved responses remain unknown.
- A required set exceeding the explicit hard limit fails with `CAPACITY`. Exceeding the default organizing target preserves the full required set and reports the overage; do not truncate bodies or remove required markers. Actual extraction input and output limits still apply; forecasts from historical F do not create another failure.
- Extraction failures retain their failure result and observations. Ordinary completed rolling `RESPONSE` failures can separately save a Mechanical Window Roll preserving current M and original K, with lossless mechanical cleanup only. The summary/carrier and persistent `🧠 !N·roll` indicator disclose that retired history was not extracted. Provider errors/aborts, capacity failures, explicit `compact-for`, and retain-none (`/nunc flush`) failures cancel without that fallback. No default summarizer, JSON repair, extra model call or model switch is used.
- Diagnostics distinguish successful over-target retention, hard-limit failure, actual request-capacity failure, and ordinary optional eviction. Observers need references or equivalent verifiable details, not original bodies, headers, credentials, or full logs.
- `required` applies only to this maintenance; it is neither a permanent pin nor a restriction on manual deletion. Saved `Memory.version: 1`, `Slot { id, text }`, and manual M projection ownership remain compatible.
- Ship request contract and parser together: do not prompt for fields old parsers reject or silently treat a missing required declaration as successful protection. Optional `update` is backward-compatible in the new parser; old parsers reject a new response containing it. Ship prompt, parser, and consumers together without a stored Memory v1 migration.

Protection applies only to **items the model declared necessary**. It cannot prove semantic completeness; continuation evidence in §7 assesses that. Freeze policy and source for one maintenance invocation so in-flight calls do not mix versions of policy or parser contracts.

## 6. Existing Boundaries to Preserve

With `retention: "none"`, the request frames all delivered active history as B, with no K or cleanup candidate block. The resulting memory must stand on its own for continuing work; history tools may be disabled. Only the CLI `/nunc flush` composes `PolicySnapshot.builtin` with a [topic-boundary supplement](POLICY.md#explicit-topic-boundary-flush); the base policy file is unchanged. It prioritizes enduring constraints, paused obligations, and their dependencies before consolidating or retiring completed work. Optional command instructions are subordinate user preferences.

Policy expresses content requirements; the request carries frozen evidence and the machine protocol; the engine validates and proposes a candidate; the adapter verifies its binding and hands it to Pi for native persistence; UI consumes effective M and observations and uses the manual save interface. There is no second M owner.

The design preserves these delivered semantics:

- `33989fa`: Enforced main-request admission is separate from soft memory planning. Exceeding a planning target alone neither blocks a send nor floods warnings.
- `c477373`: Complete extraction with `stop` is not vetoed solely because reported usage exceeds the catalog window. Explicit extraction input limits, output cap/capability, and candidate budget/growth checks still apply where authoritative.
- `0e00d1e`: The native lifecycle fixture waits for the model catalog to recover. Resource `/reload` is not the same as waiting for registry refresh or reopening the session file.
- Normal maintenance selects zero or one logical extraction request, with no automatic response repair or history replay. Only bounded transient transport failures may retry the frozen request. Pi owns scheduling, queues, authentication, commits, and recovery.
- F/M/B/K come from frozen delivered sources. `transcript()` excludes historical `thinking` blocks from `nunc-transcript-v2` in `"auto"`, `"full"`, and `compact-for`; old records remain readable through `readSourceRecords`. This does not remove blocks from `frozen.active` or `candidate.kept`. Do not consume D early, rewrite K, or read retired bodies or external artifacts for evidence.
- The current runtime (Role A) supplies ordinary retention, cut and fallback. `MaintenanceInput.extraction` selects the Role B model/budget validated by `validateExtractionBudget`; without an override, execution uses A's model and default extraction budget. `memoryPlan(..., extraction)` accounts for B independently. `compact-for` adds a Role C `target` for retention and final fit, not for execution, and does not permit a mechanical roll fallback.
- In ordinary `"auto"`, the first transcript projection shortens only large retiring tool text in B and keeps all of K. Dropping optional semantic shortlist metadata may avoid a second projection. Only a strictly smaller Stage 2 can reduce B and K when Stage 1 does not fit or is refused. `"full"` and `compact-for` bypass both reductions. See [thresholds and omission accounting](ENGINE.md#capacity-recovery-and-media).
- Manual saves are excluded from the maintenance freeze through native settlement. A candidate is not a save. Unconfirmed commit, branch conflict, and cancellation keep their existing semantics.

Required-item capacity failure needs evidence of actual native-host recovery and no duplicate effects. A single returned `CAPACITY` is not sufficient. Do not reintroduce the erroneous threshold veto that caused repeat maintenance. If the chosen host path cannot recover within bounds, report the actual gap rather than adding a scheduler, private hook, or automatic replay.

## 7. Native Comparison and Acceptance

### 7.1 Three Arms and Two Comparison Modes

The original comparison design called for locked native Pi 0.85.1, the then-current Nunc baseline `70dacad`, and Nunc with this design implemented. Record actual prompts, settings, candidate versions, and source conditions. Future results do not constitute existing evidence.

- **Defaults:** Use each arm's real defaults. Report H, cut/K, summary or M size, output planning/caps, model, and call counts; do not hide default differences.
- **Matched budget:** Use the same main model, task, and necessary source exposure. Match legal cut, K, and final usable context and summary/memory budget, charging wrappers, protocol, and native file lists. Keep the actual native prompt and source path; do not quietly give the native baseline additional access to K. A K-aware summary may appear only as a separate auxiliary arm.

Charge native split-turn's two calls, output limits, and accumulated lists. Do not truncate native output to manufacture budget equivalence. Mark impossible matches unproven rather than using labels to claim control. Use the effective model and native Pi authentication ownership; do not copy profiles or credentials or change daily settings.

### 7.2 Behavioral Scenarios

| Scenario | Counterexamples to observe |
| --- | --- |
| Multiple tasks and “continue” after a side question | Original task lost, incorrect focus, or unfinished obligations treated as cancellation |
| Repeated rolls with exact constraints | Unrepeated valid conditions disappear, or actual artifacts violate a value, exclusion, or scope |
| Progress and acceptance boundaries | Attempt treated as success, implementation as verification, or passing tests as human acceptance |
| Old conclusion in B corrected by K | Obsolete item still affects action, replacement loses a condition, or retired material reappears |
| Split turn | K's continuation cannot identify the original request or misunderstands prerequisites |
| Artifact recovery and ruled-out routes | Wrong draft/version/entry point, retry of a disproven route, or asking the user to repeat information |
| Multi-slot updates | Splitting a mixed note loses its valid part, or routine maintenance rewrites all unchanged bodies |
| Required-item capacity competition | A large necessary item is displaced by smaller optional ones despite success, or failure causes duplicate native calls or delivery |

Score actual artifacts, violations, omissions, repeated failures, false completion, user restatement, and recovery costs. Record full-task calls, usage, latency, and known costs. Information native Pi retains and that matters to continuation is a regression if missing from Nunc M, K, and dependable recovery entry points. Do not hide lost critical obligations in an average or infer parity from identical headings or more words.

Bounded M does not promise to contain native Pi's entire historical inventory and path list forever. Normal artifacts carry complete long-term records. Recovery must have a real basis; possible future retrieval is not present coverage.

The continuation model receives only normal task input. Expected values, rubrics, future corrections, and observations stay out of F/M/B/K and recovery feedback. Separate extraction examples from acceptance tasks; do not teach the expected answer and then count it as success. Headings, keywords, parseable JSON, self-reported PASS, and mechanical test totals do not prove memory quality.

### 7.3 Evidence and Execution Boundaries

The tracked comparison entry point `scripts/compare-extraction.mjs` supports `--preflight` and execution. Non-secret JSON selects inputs, three arms (native Pi 0.85.1, baseline `70dacad`, candidate), and `defaults`/`matched`. In e3, an awaited `turn_end` observes the complete tool batch, a public command reload updates isolated task settings, and native automatic compaction continues the current agent loop. If a full match, legal cut, or capacity is unavailable, stop before subsequent transport and record `UNPROVEN`. Do not substitute an SDK host, private hooks, abort/replay, or hand-assembled JSONL. `matched` prepares actual legal cuts and target-native accounting per turn and records caps, complete rendered memory, and native file lists. Native Pi does not impose Nunc's rendered-memory ceiling; sizing Nunc from native output does not prove equal budget enforcement. That dimension remains `UNPROVEN`.

The user separately approved `e3/archive-closeout`: before original turn a, complete two archived monthly ledgers and a combined financial handoff artifact. Use identical inputs and logical placement in all three arms; keep the original short e3, a/b, and their scripts/fixtures unchanged. This workload has verifiable consequences; it does not guarantee usage will yield a feasible H range. If the actual inequality fails, reject before the next transport. See [LIVE](LIVE.md#e3-archive-closeout-variant) for selection and artifacts. A new source needs a new native reference; do not relabel evidence from the short task.

Report observations by dimension. `defaults` continues ordinary input only after positively identifying native no-work and verifying both state and calls. Keep ordinary artifacts separate from continuity without rolling. Unknown RPC/auth or a real maintenance failure still stops execution. `matched` uses exact entry IDs, complete named turns/tool units, and unchanged K to judge logical placement. Report independently generated bodies, tool counts, raw indices, K tokens, and actual budget differences separately. Missing required sources fail. A logical match does not prove numeric equality or remove the native rendered-memory ceiling limitation.

Mechanical checks exercise the real parser, required-set budgeting, unchanged bodies, multi-slot edits, native commit/failure/recovery, comparison CLI/preflight and arm isolation, and the existing inventory. Real models validate coverage and continuation. Where only evidence is missing, add that observation rather than rerunning still-applicable lower-level checks because a report or plan changed.

The original authorization covered documentation and planning, then scheduling the remaining implementation. The source, prompts, tool descriptions, and documentation handoff did not include live comparisons. The sole authorized exception to the earlier exclusion was one fresh isolated MemoryArena native/Nunc comparison: three arms, 23 travelers per arm, six real persistent sessions, and the existing 46-delivery selection protocol, with no retries or tuning for scores. Future live work requires a new target, effective model settings, and bounded calls, tokens, time, and known costs. Historical paid runs and unused budget do not authorize replay. New comparisons are needed before claiming native coverage or improved continuation.

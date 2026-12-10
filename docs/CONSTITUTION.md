# Nunc Project Constitution

This document defines the current product scope, responsibilities, and trade-offs, based on the scope the user confirmed on 2026-10-12. It guides interpretation and revision of specific designs; it does not certify the current implementation, unintegrated candidates, or historical tests. Read older versions, implementation statuses, test models, and one-off task settings in their original context. Do not rewrite completed historical facts.

## 1. Product Purpose

Nunc is a rolling-context and working-memory extension for Pi. It helps an ongoing session retain the state needed for current and continuing tasks within a finite context, while controlling the cost of maintenance and subsequent requests.

Recent history, incremental working memory, and applicable tool-result cleanup all serve this purpose. Do not discard valid goals, critical conditions, qualifications, or unfinished obligations merely because of partial progress or because the next answer does not need them. Allow information with no continuing use to retire. Complete historical recall, permanent retention of every result, and coverage for arbitrary future questions are not promised.

Omitting information the task actually needs is a quality regression, not excused by finite memory. Do not change evaluation conditions to improve scores. Balance task continuity, input occupancy, maintenance frequency, cost, and latency rather than optimizing compression, code size, or a benchmark score in isolation.

## 2. Responsibilities

- The model judges content: necessity, applicability, revisions, status, retention, and retirement. Code does not infer changes in meaning from body edits, age, or reference counts alone.
- Nunc executes explicit operations: freeze delivered sources, construct candidates, validate structure and references, enforce budgets, preserve valid tool associations, project effective M and approved cleanup, and disclose failures and observation limits.
- Pi owns sessions, original records, persistence, queues, tool execution, authentication, serialization, transport, and native compaction scheduling. Nunc uses public interfaces rather than building a parallel host.
- The main agent uses ordinary work tools to complete the task and explicitly reads materials as needed. Long-term state belongs in normal code, documents, and other artifacts; Nunc does not maintain them automatically.

Fields, modules, and private algorithms may use equivalent implementations that preserve these responsibilities and the current public contract. Design examples do not automatically become fixed domain entities, steps, or test trajectories.

## 3. Information and Lifecycle Boundaries

Sources are limited to the currently selected session path, delivered active history, effective instructions, and existing memory. Do not consume future input early. Nunc does not proactively search task materials or reread retired history. Reading its own configuration, policy, and host-provided session state is not proactive task retrieval.

Memory can be edited incrementally, merged, split, and retired. Reuse unchanged content. Permanent pins, implicit foreign keys, and historical reference counts do not block necessary changes. M is a working-state snapshot: it neither overrides newer user instructions nor acquires system or developer authority.

Cleanup does not delete original records. Invalid, cancelled, conflicting, or unconfirmed submissions retain existing safeguards; no partial change takes effect. Revision checks, source binding, and complete commits are necessary constraints on existing operations, not reasons to add locks, backups, audit databases, rollback services, or automatic replay systems.

## 4. Cleanup Dependencies and Original Reading

Tool cleanup is in scope. Keep mechanical cleanup, semantic omission, summaries, and declared references; do not remove valuable capabilities merely to shorten the code.

Validate each new cleanup against the final M retained by this commit and against its sources. Do not approve an edit after dropping the supporting memory it declares. Reject an invalid edit individually without arbitrarily discarding valid M or other valid cleanups.

`memoryRefs` identify the memory that justified approval at the time, not permanent foreign keys requiring later memory changes to undo older cleanup. Subsequent body edits, deletions, or budget eviction in M do not by themselves reverse committed semantic cleanup. The model must still preserve task-critical information in valid revisions. Record incorrect edits or deletions as semantic quality issues rather than claiming the program has solved them generally.

Actual source identity, current path, complete copies, and tool associations remain subject to existing mechanical checks. The actual source requirements expressed by `sourceRefs` still apply.

When originals are needed, use the existing explicit in-session read entry point and return them at the new tail. Do not automatically backfill old positions or introduce a tail compensation mechanism. When the user explicitly disables cleanup, retain the accepted active-original restoration and capacity checks. An original existing in storage does not mean the current model has the read tool enabled; a reference is not a substitute for an available recovery capability.

Ordinary requests retain the accepted stable layout and prefix boundaries. Window rolls, effective instruction changes, and explicit configuration changes have their existing behavior and costs; provider cache hits are not guaranteed. A new prefix exception must identify the behavior it changes, not arrive disguised as a fix.

## 5. Calls and Resource Boundaries

Do not add a separate compaction scheduler, per-turn memory scans, mandatory memory tool calls, or background review. Normal maintenance uses one existing opportunity. Extraction inherits the current model (`ctx.model`) and thinking (`ctx.thinkingLevel`) by default; Nunc has no default model override. Users may choose a model and optional thinking level for maintenance and eligible UI cleanup through `nunc.model` or a session-scoped `/nunc model` override, without changing the main session's selection. UI cleanup uses at most one call and does not retry on model failure or if cleanup reduces nothing.

Distinguish planning targets, explicit hard limits, actual API caps, and real costs. Heuristics are not tokenizer proofs, and unknown costs are not zero. Explicit limits and actual admission still apply; do not quietly drop user input or bypass capacity checks to send a request.

Keep failures explicit: do not add JSON repair, automatic model switching, cap doubling, or recovery request loops. If an explicit selector from `nunc.model` or `/nunc model` fails validation, authentication, or execution, report the failure. Do not silently fall back to `ctx.model`, another model or credential, a lower-precedence selector, or a different explicit thinking level. The eligible model-free mechanical roll below does not substitute an extraction request or count as successful extraction. Extraction-only failures must not disable valid main projection or independent memory reads and patches.

### Maintenance decoding and mechanical fallback boundary

Google maintenance requests (`google-vertex` and `google-generative-ai`) use the canonical patch JSON Schema with `responseMimeType: "application/json"`. This maintenance-only declaration preserves native thinking and does not authorize main-request schema changes or other payload control changes. Parsing, reference validation and explicit capacity limits still apply.

After a legal ordinary-maintenance cut, a completed `RESPONSE` failure may hand off a deterministic Mechanical Window Roll: unchanged M (including IDs and `nextId`), original retained K and lossless mechanical cleanup only. The engine and maintenance event remain failures with their original observations. Aborts, provider `error`/`aborted` responses, capacity failures, explicit `compact-for`, and [retain-none maintenance (`/nunc flush`)](RETAIN-NONE-FLUSH.md) never take this path. A failed flush must not retire the active window without updating M. Pi still owns checkpoint persistence. No repair request, model switch or extra command is added.

The saved summary and model carrier explicitly warn that retired history was not extracted into M, including when M is empty. The warning footer persists until a normal compaction or manual memory reconciliation. Details and F7 distinguish failed extraction from a saved mechanical checkpoint. Equivalent cancelled-compaction calibration evidence is not appended twice on the selected branch, so repeated failure does not advance the leaf merely to record identical evidence.

## 6. Non-Goals

Nunc does not currently provide a cross-session memory store, proactive history retrieval, external document writing, a general knowledge graph, a database of ground truth, permanent semantic dependency tracking, or automatic memory correction.

Nunc does not own task management, model or credential management, or provider transport. It does not require other agent systems. Optional compatibility integration to account for actual host requests does not authorize choosing identities, scheduling other agents, or copying their state.

Settings-based and file-based extraction configuration and session-scoped overrides must disclose compatibility limits, resource ownership, and data handling. Compatibility depends on the selected model, native API, thinking level, input types, and Pi-managed authentication; registry presence is not a compatibility or auth guarantee. Extraction uses the selected route's billing, cache behavior, and latency, independently of the main request. Pi and the provider own authentication, transport, billing and cache behavior; Nunc owns only its request construction, planning and reporting. Do not promise a price, cache hit, or latency saving. A different provider receives frozen F/M and the selected B/K transcript, including instructions, tool data, and native images when present. Configure a different provider only when its data-handling terms permit that transfer.

These are current limits, not barriers to explicit future product requirements. Any new requirement must disclose changes in compatibility, resources, and behavior; existing fields and tests do not imply new promises.

## 7. Evidence and Scale of Changes

Verify deterministic structure, budgets, authorization, and state behavior with executable checks. Assess model judgment through bounded real behavior observations, without requiring a unique tool order, fixed phrasing, or identical results on every run.

Report and analyze counterexamples such as lost critical facts and incorrect completion claims. Structural checks or particular words in a prompt do not prove semantic quality. Preserve what original results and failure records actually established. Removing an obsolete assertion after a scope change does not mean the original issue was fixed.

Verify the affected behavior and reuse evidence that still applies. Historical comparisons, complete acceptance inventories, and new release regressions serve distinct consumers; a prior test matrix does not become mandatory for every change. Development test tools may remain without creating production capabilities, separate evaluation frameworks, or requirements to rerun old environments.

Adding or removing mechanisms must address a current problem and weigh benefits, behavior loss, resource cost, and maintenance burden. Prefer existing tools, direct commands, or local changes when sufficient. Keep necessary corrections within the affected scope.

## 8. Relationship to Specific Contracts

See [DESIGN.md](DESIGN.md) for core boundaries, [STABLE-MEMORY.md](STABLE-MEMORY.md) for stable layout, [TOOL-RESULT-CLEANUP.md](TOOL-RESULT-CLEANUP.md) for cleanup, [CAPACITY.md](CAPACITY.md) for capacity ownership, and [MAINTENANCE-SCHEMA-AND-FALLBACK.md](MAINTENANCE-SCHEMA-AND-FALLBACK.md) for Google structured maintenance decoding and the mechanical fallback. Bring concrete contracts into line with the cleanup dependency semantics clarified here; do not infer new automatic recovery requirements from older wording.

This document does not migrate records, change existing deployments, or alter completed evidence. Implementations must still distinguish present behavior, candidate changes, and unverified scope. These product principles do not expand host permissions or the user's authorization for execution, cost, or external effects.

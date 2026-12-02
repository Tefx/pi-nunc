# Native-Substrate Grounding & Higher-Order Sub-Engine De-Bloat Spec (Ninth Closure)

- **Baseline Commit**: `4e129bed899c1cec008b58c83a7124b593e955c8` (`pi-nunc@0.3.6`)
- **Host & Peer Baseline**: `@earendil-works/pi-{ai,coding-agent,tui}@1.7.0` (`SUPPORTED_PI_RANGE = "^1.7.0"`), `larva@0.9.0` (`17baf19286baa3d9b05fbca6a4ec9b295622e372`)
- **Governing Authority**: [CONSTITUTION.md](CONSTITUTION.md), [DESIGN.md](DESIGN.md), [CAPACITY.md](CAPACITY.md), [TOOL-RESULT-CLEANUP.md](TOOL-RESULT-CLEANUP.md), [UI.md](UI.md)

## 1. Binding Contract (`MUST`)

### 1.1 Main-Request Cooperative Trust Boundary & $\mathcal{O}(1)$ Payload Accounting (`[Π↓-1]`)

1. **Three-Tier Boundary Calibration ($\partial \mathcal{S}_{\text{local-coop}}$ vs. Maintenance Ownership)**:
   - Same-principal local Pi extensions (`Larva`, `Dasein`, user `before_provider_request` hooks) and host `@earendil-works/pi-ai` serializers belong to $\partial \mathcal{S}_{\text{local-coop}}$, not $\partial \mathcal{S}_{\text{untrusted}}$. Nunc MUST NOT act as a cross-vendor wire-AST diff/whitelist firewall on `main` requests.
   - Delete the multi-dialect `main`-request wire-AST matchers and unknown-field rejection tables from `src/pi/payload.ts` (`METADATA_KEYS`, `UNVALIDATED`, `NESTED_CONFIG_PATHS`, `lastUserTextAppend`, `addedLastUserText`, `alignToolNarrowing`, `alignInputToolCarriers`, `alignMessagesToolCarriers`, `isGoogleToolsSubset`, `isAnthropicSystemToolSubset`, `systemInstructionRewrite`, `responseInstructionSlots`, and `PayloadObservation.transform`).
2. **Main vs. Maintenance Payload Invariants**:
   - On **`main`** requests, `onPayload` / `authorizePayload` MUST enforce only substrate-native invariants: (a) `stream` and `model` fields (when present on the baseline payload) are not altered to disable streaming or redirect the model ID; (b) serialized output caps do not exceed `authorizedOutput` and satisfy coupled thinking-budget bounds (`thinking.budget_tokens`, `thinkingConfig.thinkingBudget`) when reduced; (c) positive serialized JSON token growth $\Delta T = \max(0, \text{textTokens}(\text{afterJson}) - \text{textTokens}(\text{beforeJson}))$ is charged against `inputLimit` (when `enforceInputLimit` is true) and `clampInput` safety headroom; (d) unsupported image media (`!model.input.includes("image")`) is rejected if wire image content grew; and (e) any payload mutation outside pure output-cap adjustment marks `snapshot.payloadBound = false` so `MainReceipt` never misattributes mutated wire payloads to `R`.
   - On **`maintenance`** requests (owned by Nunc), `authorizePayload` MUST continue to reject any payload mutation other than Nunc's own Google `PATCH_RESPONSE_JSON_SCHEMA` + `responseMimeType: "application/json"` declaration and valid output-cap ceiling bounds.

### 1.2 Native Pi `1.7.0` `context_with_system` Pipeline & Header Resolution (`[Π↓-3]`, `[Π↓-4]`)

1. **Pi `1.7.0` Floor & Retirement of Legacy `larva:resolve-system-prompt:v1` RPC**:
   - Update `SUPPORTED_PI_RANGE` and `isSupportedPiVersion` in `src/pi/compat.ts` to `"^1.7.0"` (`major === 1 && minor >= 7`), matching `assertPiContextCompatibility`'s existing Pi `1.7` `ModelRuntime` requirement (`getRegisteredNativeProvider`, `getRegisteredProviderConfig`) and native two-phase `context` $\to$ `context_with_system` execution.
   - Delete `LARVA_RESOLVE_SYSTEM_PROMPT_EVENT`, `resolveSystemPrompt`, `SystemPromptResolutionStatus`, `SystemPromptResolutionDetail`, `ResolveSystemPromptRequest`, `ResolveSystemPromptResult`, `hostPromptMatchesRequest`, and mid-transcript `SystemMessage` flattening from `src/pi/admission.ts`, along with their consumer display fields in `src/index.ts`, `src/pi/context.ts`, `src/ui/status.ts`, `src/ui/context-tree.ts`, and `bench/live/worker.ts`. Mark `docs/LARVA-PROMPT.md` as a retired historical reference (preserving `plan.yaml` historical `refs` integrity) and remove `tests/pi/larva-prompt.test.ts`, verifying real `larva@0.9.0` + Pi `1.7.0` `context` $\to$ `context_with_system` $\to$ `Admission` composition in `tests/pi/larva.integration.ts`.
2. **Eliminate Shadow `ModelRuntime` in `declarativeHeaders` (`[Π↓-4]`)**:
   - Delete `ModelRuntime.create` and `InMemoryCredentialStore` from `declarativeHeaders` in `src/pi/admission.ts`. Resolve declarative `ProviderConfig.models[].headers` directly from literal string values and `process.env` variable references without instantiating a second `ModelRuntime` or builtin provider catalog.

### 1.3 Mechanical Tool-Result Cleanup Contraction (`[Π↓-2]`)

1. **Delete Bespoke `invar_doc_toc` Binary-Flag Codec & Stale Pre-0.9 Boilerplates**:
   - Delete `compactInvarDocToc`, `decodeInvarDocToc`, `InvarDocSection`, `InvarDocTocPayload`, `formatTocMarker`, `KNOWN_LAUNCH_BOILERPLATES`, `matchKnownBoilerplate`, and `formatBoilerplateMarker` from `src/engine/cleanup.ts` and `src/engine/index.ts`. Active mechanical cleanup MUST use only the three domain-agnostic transforms (`deduplicate`, `losslessCompactJson`, `cleanTerminalText`).
   - Preserve `"compact_toc"` and `"strip_boilerplate"` in `ToolResultAction` (`src/engine/types.ts`) and persisted checkpoint readers (`src/pi/projection.ts`) so sessions recorded under prior versions continue to load cleanly ($\mathcal{A}_{\text{persisted}}^{(t-1)} \subseteq \mathcal{A}_{\text{load}}^{(t)}$).

### 1.4 Host Settings Seam, Branch-History Snippet Simplicity & Cooperative $\mathcal{S}_{\text{int}}$ Fast Paths (`[Π↓-5]`, `[Π↓-6]`, `[Π↓-7]`)

1. **Stateless Production `HostSettingsSource` Seam (`[Π↓-5]`)**:
   - Delete the `failedSettings`, `activeReload`, and `reloading` `WeakMap` state machines, `checkHostSettingsErrors`, and `reloadHostSettings` from shipped `src/pi/index.ts`. Keep `bindHostSettings` as a minimal stateless event-bus binding (`~20` lines) and move stateful test-only mutable `SettingsManager` reload helpers into `tests/pi/fixtures.ts` / `tests/pi/settings-memory-tools.test.ts`.
2. **Simple Substring Branch-History Snippets (`[Π↓-6]`)**:
   - Delete the sliding-window monotonic-deque passage-clustering and dual-window interval-merging IR sub-engine (`historyClusters`, `historyWindow`, `exactTerms`) from `src/pi/projection.ts`. Rank `searchBranchHistory` matches by distinct case-insensitive query-word substring hits (then newest first) and return one UTF-16 surrogate-safe bounded snippet (`<= 1200` code units) centered around the earliest match.
3. **In-Process Cooperative $\mathcal{S}_{\text{int}}$ De-Bloat (`[Π↓-7]`)**:
   - Remove full-transcript `JSON.stringify` and recursive `freezeCopy` deep-cloning/freezing over `MaintenanceInput` and `Context` (including base64 `ImageContent` buffers) in `src/engine/engine.ts` and `src/engine/validation.ts`, keeping `Object.freeze` only on constant schema/policy literals.
   - Replace prose unit/port/decimal lookbehind regexes in `src/engine/pi-model.ts` (`transientTransportError`) with structured `status`/`statusCode` inspection plus concise canonical HTTP/socket transient patterns.
   - Remove the redundant post-await `isDeepStrictEqual` over full `projected.active` in `src/index.ts` `session_before_compact` (already protected by `revisionApplies` and `context_edit` checks).
   - Avoid double full-transcript `JSON.parse(JSON.stringify(...))` canonicalization in `withEffectiveMemory` (`src/pi/projection.ts`) by using an $\mathcal{O}(N)$ reference/single-pass key fast path when native message units are unmutated.

### 1.5 Protected Core Substrates (`MUST NOT DELETE`)

- Preserve `build/bundle.ts`, process-local `carriers` `WeakSet` and `(sessionManager, sessionId)` stable memory anchors, `sealDecisions` SHA-256 source/dependency/argument digests, `applyPatch`/`applyMemoryEdits`, `chooseCut`, `nunc-transcript-v2` framing, Google maintenance `PATCH_RESPONSE_JSON_SCHEMA`, `RESPONSE` Mechanical Window Roll (`fallbackCandidate`), `preLeafId` in-memory unconfirmed fence (`src/pi/manual.ts`), `src/engine/calibration.ts`, thin `Admission` provider wrapping (`MainReceipt`, explicit `budget.inputLimit` pre-send `CAPACITY` rejection, `cloneWithOutputCap`, `cleanupAnchor`, `cache_warming_decision` stop), and F7 / `/nunc details` TUI surfaces.

---

## 2. Maximum-Parallelism Disjoint Execution Topology (`ADVISORY`)

- **Wave 1 — 4 Immediate Parallel Tracks (`depends_on: []`, `0` pairwise file overlap across `src/`, `tests/`, and `docs/`)**:
  - `w1a-engine-cleanup-and-substrate` (`software-engineer`): `src/engine/{cleanup,index,engine,validation,memory,pi-model}.ts`, `tests/engine/{cleanup,runner,pi-model,source}.test.ts`, `docs/{ENGINE,TOOL-RESULT-CLEANUP}.md` (`[Π↓-2]` + `[Π↓-7a]`).
  - `w1b-projection-history-and-fastpath` (`software-engineer`): `src/pi/projection.ts`, `tests/pi/{branch-history,projection,projection-binding,projection-matching,stable-memory,stable-memory-path}.test.ts` (`[Π↓-6]` + `[Π↓-7c]`).
  - `w1c-host-settings-seam` (`software-engineer`): `src/pi/index.ts`, `tests/pi/{fixtures.ts,settings-memory-tools.test.ts}`, `docs/PI.md` (`[Π↓-5]`).
  - `w1d-consumer-context-ui-and-index` (`frontend-engineer`): `src/index.ts`, `src/pi/context.ts`, `src/ui/{status,context-tree}.ts`, `tests/pi/{reporting,ui-panel}.test.ts`, `docs/UI.md` (consumer-first removal of `resolution`, `resolutionDetail`, `hostPromptMatchesRequest`, and `last-user-text-append` `transform`/`addedText`/`unmappedIncrement` reads + `[Π↓-7b]` `src/index.ts` redundant `isDeepStrictEqual` removal; compiles standalone against unchanged Wave-1 `admission.ts`/`payload.ts` optional fields).
- **Wave 2 — Producer Sub-Engine Contraction (`depends_on: [w1d]`, `0` overlap with `w1a`, `w1b`, `w1c` so it unlocks immediately once `w1d` lands)**:
  - `w2-payload-admission-and-larva-debloat` (`software-engineer`): `src/pi/{payload,admission,compat}.ts`, `bench/live/worker.ts`, `scripts/observe-{capacity-recurrence,grok-budget,payload}.mjs`, `tests/pi/{payload,payload-append,payload-google,payload-instructions,external-dasein-append,context-view,admission,larva-prompt,larva.integration,request-receipts,compat}.*`, `tests/live/payload-append.test.ts`, `docs/{CAPACITY,LARVA-PROMPT,ADMISSION-RETENTION-HARDENING}.md` (`[Π↓-1]` + `[Π↓-3]` + `[Π↓-4]`).
- **Terminal Consolidation Gate (`ninth-debloat-gate`, `gate-reviewer`, `depends_on: [w1a, w1b, w1c, w2]`)**:
  - Verify net `src/` LOC contraction ($\Delta \text{LOC}_{\text{src}} \le -900$), `node scripts/check.mjs ci`, unpacked `npm pack` tarball smoke + missing-policy negative control, `NUNC_LARVA_EXTENSION=/Users/tefx/Projects/larva/dist/pi-extension.js node --test dist/tests/pi/larva.integration.js` (`0` skipped, `0` failed), and full `node scripts/check.mjs all` on `tefx-mbp-personal`.

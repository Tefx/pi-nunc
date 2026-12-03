# Native OpenAI subscription routing and observations

Current relational-memory comparisons use `openai/gpt-6.1-sol`, API `openai-responses`, native **OpenAI (ChatGPT subscription)** OAuth, and explicit **medium** thinking on both main and maintenance requests. This follows the user's provider migration and subsequent medium-setting authorization. Historical `openai-codex`/`openai-codex-responses` observations and their minimal/low settings remain historical evidence; they are not same-configuration causal controls.

The supported runtime is Pi `^1.7.0`, with the development lock at `1.7.0`.

## Native ownership and thinking

Pi owns authentication resolution, normal OAuth refresh/storage and transport. Nunc reads the public synchronous `ModelRegistry.isUsingOAuth(model)` and provider `auth.oauth.isSubscription` metadata; it never reads, copies or logs a credential. A non-refreshing status check is available when authorized:

```sh
PI_OFFLINE=1 node /path/to/pi/dist/bundle/cli.js auth check --provider openai --json --no-refresh
```

Do not add `--credentials` or use credential-printing commands. The status check performs no model inference and does not prove a later request succeeds.

Stock session main requests use the effective thinking level. Raw `ModelRegistry.complete` does not itself inherit that level. Nunc supplies the frozen maintenance level: an explicit extraction setting when provided, otherwise the applicable inherited level. `maintenanceThinkingOptions` checks the resolved extraction model and API before transport. On OpenAI Completions and Responses (including Codex and Azure), a supported non-off level becomes `reasoningEffort`; `"off"` emits no effort override. Nunc rejects a level if Pi's native level clamp would change it. Raw APIs outside the supported mappings keep their raw defaults for inherited thinking; explicit non-off on such a route is a `CONFIG` failure. Supported Anthropic and Google routes use their own controls and validate coupled numeric budgets against the frozen cap. See [Google clamping and mandatory thinking](MAINTENANCE-SCHEMA-AND-FALLBACK.md#1-google-maintenance-constrained-json-schema-decoding-must). Changing thinking during extraction invalidates the candidate just like a model change. An explicit extraction failure does not fall back to the main model or another credential.

The Sol catalog supports low/medium/high/xhigh/max and does not support minimal/off. The current comparison protocol requires medium and must confirm actual session selection and serialized effort, rather than accepting a clamp. Native compaction retains Pi's own summarization lifecycle; no second summarizer or maintenance scheduler is introduced.

## Billing and output-cap observations

Provider `openai` supports both API keys and subscription OAuth. Provider/API identity alone cannot distinguish billing:

- Native OAuth plus a provider that declares subscription authentication makes actual USD billing unknown. Nunc maintenance observations use `usage.cost: null`; catalog prices or provider cost fields remain estimates, not a subscription invoice or zero charge.
- The metadata-only live preflight does not inspect authentication. Its OpenAI default is `maxCostUsd: null`. An explicit positive API-key cost ceiling remains selectable at preflight; actual subscription metadata causes the runtime budget gate to reject that ceiling before a reservation or transport.
- API-key requests keep their existing priced-reservation behavior. A null USD ceiling disables a USD guarantee without disabling finite call/token/time limits.
- Catalog reservation estimates remain separately recorded as `catalogReservationUsd`. The unchanged native model includes input/cache/output prices and any context-size pricing tiers; these do not establish actual subscription pricing.

Native Sign in with ChatGPT may omit `max_output_tokens` through Pi's OpenAI Responses serializer even when the same static model supports API-key requests with a cap. Codex is distinct: Pi 1.7.0 can emit `max_output_tokens` when an output limit is supplied, unless `compat.supportsMaxOutputTokens` is false. Nunc observes the actual wire cap separately from the planning reserve; an observed absence is `null`, not zero and not a billing inference. Observations without a native output cap account for the full native output allowance. Nunc does not invent a wire cap or alter model metadata.

## Serialization and compatibility

Native `openai-responses` sends system/developer messages and user messages in `input`, with separate `function_call` and `function_call_output` items. The observation code now checks this real native shape, current M, tool names/arguments/results and `call_id` correspondence. Missing payloads, opaque IDs, non-text results and unsupported tool encodings remain unknown. A changed result or saved M disproves preservation; a literal `No result provided` string is not independently treated as synthetic data.

Legacy Codex retains its subscription billing restriction and its native `instructions` representation; native `openai-responses` places system messages in `input`. Nunc no longer uses a provider-specific instructions mapper. On both routes it consumes the native `context` then `context_with_system` result. Cooperative main payload edits are checked for model/stream, media, output authorization, and positive net serialized growth against applicable input/output room. Non-output mutations prevent that request from establishing a usage receipt. See [capacity ownership](CAPACITY.md) for the separate planning and enforcement rules. Existing tool associations, persistence, cancellation, and maintenance freeze semantics remain intact.

## Execution boundary

The migration delivers source, controlled native serializer/loader tests and new protocol preparation. It performs no real main or maintenance inference. After integration, the controller freezes the final migrated commit; the existing live owner then executes the unchanged three six-branch old/new comparisons followed by exactly one six-session MemoryArena comparison. All fresh arms use medium and the corrected provider/API. The historical semantic-policy baseline stays immutable; any necessary common mechanical compatibility patch must be identified separately and must not modify either arm's policy or inject answers.

Keep all original case inputs, hidden later questions/gold, group ordering, official tools/scorer, 16K pressure, q=0.5, elastic default memory, disabled memory tools and finite limits. Never tune after scoring or retry for a score. The selected same-session/early-pressure MemoryArena protocol does not represent the full upstream leaderboard or default 272K deployment. Actual proposals, saved M/K, requests, receipts, answers, costs, failures and final cleanup remain live obligations.

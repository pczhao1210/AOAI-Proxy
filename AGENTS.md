# Project Guidelines

## Source Of Truth

- [README.md](README.md): local startup, runtime configuration, persistence, configuration history/application, and deployment. [Configuration guide](docs/configuration/feature-flags.zh-CN.md): setting defaults and reload/restart requirements.
- [Protocol support](docs/protocols/protocol-support.md): the 3x3 Chat/Responses/Messages matrix and compatibility boundaries. Treat public JSON, SSE, errors, and model discovery as wire contracts.
- [Model card guide](pricing/README.md): pricing, capabilities, protocol profiles, and route templates. [Test guide](test/README.md): focused suites, optional database/Caddy gates, and the offline performance baseline.
- [Claude Code/Codex requirements](docs/development/claude-code-codex-requirements.md): client setup and Harness catalog eligibility. [Docs index](docs/README.md) lists deployment, observability, and development plans.
- `minimum` and `nextgen` are runtime profiles on one baseline, not separate implementations. Both retain the protocol matrix and bundled/remote-updatable Model Catalog. Do not restore or hard-merge the old minimum branch.

## Protocol Invariants

- Prefer native passthrough. When client and upstream protocols match, do not route payloads through a lower-common-denominator representation; preserve native objects and raw SSE frames except for authentication, model mapping, safety, and explicit policy handling.
- Resolve the effective backend protocol from the final upstream URL. A configured route name alone is not sufficient.
- Preserve core semantics during conversion: public model mapping, system/developer instructions, ordered text, supported images, function tools, tool calls/results and IDs, output token limits, supported reasoning controls, stream intent, usage, and terminal reason.
- Prefer explicit field mapping, then safe extension passthrough. If the target protocol cannot carry a non-core field, use the configured best-effort loss behavior and emit `proxy.protocol_shim_lossy_conversion` rather than silently deleting it.
- Never silently drop or fabricate core state. Signed/redacted thinking, server-side conversation state, or another unrepresentable invariant must follow the explicit strict/loss policy.
- Do not reject a field merely because a capability catalog, host heuristic, or known provider version suggests the upstream may not support it. After protocol normalization, let the real upstream decide unless an explicit administrator policy, security boundary, or proven protocol invariant requires local rejection.
- Keep inbound credentials separate from upstream credentials. Credential-like and hop-by-hop headers remain blocked; protocol metadata headers may only follow their established allowlist.
- Keep `messages/count_tokens` native to Messages and `responses/compact` native to Responses. Validate their final URL suffixes; do not emulate them through another protocol.
- Require source-protocol terminal evidence for streams, retry only before downstream-visible output, and cancel upstream work when the client disconnects. Early EOF, empty streams, or missing terminals never become success.
- After downstream output starts, end failures with the client protocol's error frame: Chat error SSE plus `[DONE]`; Responses `event: error` with a continuing `sequence_number`; Messages Anthropic `event: error` whose `error.type` is an Anthropic type, never a fabricated `message_stop`. Native Responses error passthrough only fills a missing `type`/`sequence_number`; valid frames stay byte-for-byte. Keep the classification mapping in [reliability.js](src/proxy/reliability.js).
- Claude Code prefers native Messages and Codex prefers native Responses; native is the recommended default. Keep their model-discovery eligibility aligned with the final route, and generic shim support alone is not sufficient. Two administrator-selected Harness states are the only exceptions, and both are inert unless the model is also a member and never rewrite `models[].routes`, `upstreams[].routes`, or cards. `models[].clientNativeRoute.<client>` resolves that model's whole public `messages`/`responses` route (including `count_tokens`/`compact`) natively ahead of `models[].routes` and Catalog interface checks; it still needs the upstream's native route and the final URL still decides the protocol. `models[].clientConversion.<client>` acknowledges protocol conversion through the existing shim for a text backend: it does not change routing, loses the known shim fields, keeps `count_tokens`/`compact` unavailable, is blocked while `compatibility.protocolShim.rejectLossyRequests` is on, and native always outranks it.
- HTTP audio/image edits, Realtime WebSocket, and WebRTC are independently gated and disabled by default in both profiles. WebRTC media bypasses the proxy; its in-process call registry requires a single instance or affinity, and client-secret export requires a separate administrator opt-in.

## Protocol Regression Workflow

- Use one named source -> target direction as the unit of change; conversion rules are not symmetric. Run its narrowest existing contract before changing shared validators, converters, or stream state.
- Freeze client output and upstream URL/body/headers with assertions. Cover JSON and SSE separately, including terminal/error behavior. Add a failing focused test before repairing a frozen direction; keep the repair directional.
- Rejection tests must identify a security, administrator-policy, unrepresentable-core-state, or actual-upstream boundary. Assert no upstream request for proxy preflight rejection; otherwise assert upstream receipt and preserved status/error semantics.
- Scope negative tests to one direction, phase, structure, and outcome. Add the nearest counterexample, not a global unsupported-field list. Broaden the matrix only for shared-code or shared-wire changes.

## High-Level Architecture

- [src/server.js](src/server.js) starts Fastify, configuration, authentication, the upstream HTTP pool, and Caddy integration. It exposes public routes/model discovery and the separately protected admin API, and serializes configuration mutations behind revision checks.
- [src/proxy.js](src/proxy.js) orchestrates model resolution, governance, policy, upstream calls, and response dispatch. [reliability.js](src/proxy/reliability.js) owns timeout/retry policy, error classification, and cross-protocol error types. [routing.js](src/proxy/routing.js) resolves overrides and final URLs/protocols; [shim.js](src/proxy/shim.js) owns directional request/JSON conversion; [stream.js](src/proxy/stream.js) owns native SSE and shim state machines. Map public model IDs to `targetModel` upstream and restore them in successful responses; never use Chat as an intermediate for native Responses/Messages.
- Keep body cleanup in [body.js](src/proxy/body.js), configured field/tool/image-generation policy in [request-policy.js](src/proxy/request-policy.js), Messages thinking/effort/cache policy in [anthropic-policy.js](src/proxy/anthropic-policy.js), and header assembly/beta filtering in [upstream-headers.js](src/proxy/upstream-headers.js). The orchestrator decides when to apply them and logs filtered betas.
- [media.js](src/proxy/media.js), [realtime.js](src/proxy/realtime.js), and [webrtc.js](src/proxy/webrtc.js) own HTTP media, WebSocket forwarding, and WebRTC setup/control respectively, separate from text shims.
- [pricing/](pricing/) contains model protocol/routing facts as well as prices. [pricing-library.js](src/pricing-library.js) loads/syncs definitions; [model-catalog.js](src/model-catalog.js) compiles immutable descriptors shared by routing, discovery, normalization, and pricing. [model-validation.js](src/model-validation.js) checks bindings, client-native eligibility, and Harness previews/native-route candidates. [codex-models.js](src/codex-models.js) serializes Codex metadata shared by admin preview and public discovery. Remote updates must validate a candidate, activate files/indexes/snapshot atomically, and retain the previous generation on failure.
- [persistence.js](src/persistence.js) stores file/database configuration, CAS baselines, pending-sync records, and local caches; [config-history.js](src/config-history.js) owns revision hashes and bounded redacted history; [config-application.js](src/config-application.js) applies proxy/Caddy stages; [atomic-file.js](src/atomic-file.js) provides atomic replacement.
- [runtime-store.js](src/runtime-store.js) stores PostgreSQL events/rollups through a per-instance local spool. [stats.js](src/stats.js) keeps in-memory counters and [governance.js](src/governance.js) enforces per-key access/limits; both use [usage.js](src/usage.js) for token totals.
- The React/Vite admin app's [App.jsx](admin-ui/src/App.jsx) owns editable config and review/save state. Fastify serves its built assets; the container copies them without rebuilding the UI.

## Configuration, Catalog, And Admin Conventions

- Configuration uses schema version 3. Defaults and normalization live in [src/config.js](src/config.js); keep [config/sample_config.json](config/sample_config.json), admin controls, and the [configuration guide](docs/configuration/feature-flags.zh-CN.md) aligned when adding settings.
- Environment overrides and profile restrictions apply to a runtime clone; saves must preserve environment-managed and profile-disabled persisted values. File edits require explicit reload. Only hot-reloadable settings take effect on save/reload; startup-only settings and environment changes require restart, as documented in the configuration guide.
- Every configured model must resolve a Catalog definition via `pricingRef`, public ID, or target model. `models[].routes` selects catalog-allowed interfaces or declared transport targets; concrete URL paths belong in `upstreams[].routes`. Keep provider-native `interfaces`/`capabilities` separate from explicit proxy-only `proxyAdapters`.
- Source model token limits independently and record `sources.limits`; never infer limits from names/prices. Preserve explicit zero counters and raw protocol usage; missing media usage/rates or incomplete sessions remain unknown/partial, not zero-cost success.
- Admin forms use `updateConfig`/`updateField` and [shared path helpers](admin-ui/src/utils.js); preserve hidden settings and numeric zeros. Add UI text to both dictionaries in [i18n.jsx](admin-ui/src/i18n.jsx).
- Use [api.js](admin-ui/src/api.js) for custom admin paths, the `x-aoai-admin-csrf` mutation header, and ETag/`If-Match` revision tracking. Preserve [secret redaction/restoration](src/admin-config.js) so masked round trips do not overwrite credentials.
- Harness membership (`models[].clientCompatibility`), catalog publication, and request compatibility policy are independent. Eligibility is static validation from the backend resolver, not connectivity or CLI acceptance; failed, loading, or stale previews cannot authorize additions. The UI writes and clears `clientNativeRoute` or `clientConversion` (never both, native first) together with membership; the picker lists native-protocol selectable first and needs-conversion selectable second.

## Configuration Persistence And Runtime State

- Save, reload, rollback, stage retry, and pending-sync discard are serialized per instance and guarded by the configuration revision ETag/`If-Match` (`server.requireConfigRevision` makes it mandatory: `428 CONFIG_REVISION_REQUIRED`; stale writes: `409 CONFIG_REVISION_CONFLICT`). Accept ETags rewritten by compressing proxies (`W/` prefix, `-gzip`/`-br`/`-zstd`/`-deflate` suffix).
- A response's `ok` means persisted/loaded, not applied; report `apply.proxy`, `apply.caddy`, and `apply.persistence` separately. Stage retries rerun only the failed stage and never overwrite an unsaved UI draft.
- Offline database saves atomically write an authoritative pending record before the cache. Never auto-overwrite the database when its revision changed or is unknown; comparing the latest config never advances the baseline, and failed validation leaves the active config, cache, and baseline unchanged.
- History keeps the latest 12 redacted versions; it is neither an audit log nor a credential backup. Rollback creates a new revision, keeps current credentials (matched by key ID/upstream name, never array position) and persistence settings, and cannot hot-apply restart-only changes.
- Each instance needs private config-cache, pending-sync marker, spool, and checkpoint paths. After the runtime store activates, the effective `observability.runtimeStore.localBufferPath` is restart-only (`409 RUNTIME_STORE_RESTART_REQUIRED`); do not edit spool files at runtime. Malformed spool records stay quarantined with unknown usage.
- Statistics/governance GETs use read-only `REPEATABLE READ` snapshots: they must not drain events or mutate key recovery state. In-memory fallback is process-local, and unrecovered budgets are "not loaded", not zero.

## Model Card Authoring

- When selecting a model's provider/deployment and sourcing prices, use this priority order for the exact model: (1) Azure-direct / Azure Retail Prices API; (2) Azure / Fireworks AI (Fireworks on Foundry); (3) official model-vendor data (DeepSeek, Kimi, GLM, OpenAI, Anthropic, etc.). Fall back only when higher-priority sources lack verifiable data. Record the selected deployment and price provenance explicitly; never present vendor/reference prices as confirmed Azure deployment charges.
- Keep each active `pricing/*.json` self-contained; do not add family inheritance, cross-file references, or generated duplicates. Leave `pricing/archive/` unchanged unless explicitly updating an archived model.
- Treat adding/completing a model card as a full metadata task, not just a price edit. Follow the [complete-card checklist](pricing/README.md#complete-model-card-requirements): identity/deployment, independently sourced limits, native interfaces/modalities/capabilities, per-protocol reasoning/thinking, complete pricing, template routes, sources and caveats. Explicitly price-only requests stay scoped; report other discovered gaps.
- Configurable reasoning profiles must include the correct parameter path, complete supported `levels`/`types`, omitted-parameter `default` and validation policy when provider evidence establishes them; `parameter` plus `passthrough` alone is not completion when choices/defaults are documented. Keep Chat and Responses separate, including Responses-only effort choices. If only the protocol parameter path is established, use passthrough without inventing model-specific levels/defaults and explain the unknown fields in `notes`; do not claim a control is fixed merely because its support is undocumented. Keep proxy-only activation policy such as `shimDefault` separate from a provider's omitted-parameter `default`. Prefer exact-model/provider evidence; only use sibling reasoning values when explicitly administrator-approved, materialized in the self-contained card and identified as reference metadata with source disagreements in `notes`. Do not use that exception to infer limits, copy prices or add local capability rejection.
- Run `npm run cards:validate` as well as `cards:check`, and review all diagnostics for changed cards. Complete evidenced cards must have no unexplained `REVIEW` gaps; genuinely unknown/inapplicable fields stay absent with field-path reasons in notes and the change summary. Freeze raw reasoning lists/defaults and compiled/imported profiles in focused tests so loader defaults cannot mask omissions.
- Store each token price once using canonical `*Per1mTokens` fields. Flat rates belong in `pricing`; whole-request rates belong only in `pricing.tiers`, with explicit `tiering`, contiguous integer bounds and independent rates per tier. Do not repeat the short tier at the root or add per-thousand copies. Keep media channel/hosting rates and non-token units distinct.
- Give every tier a unique, descriptive `id`: use `short <=272K` / `long >272K` for current GPT policies and `short <200K` / `long >=200K` for the retained Grok 4.3/4.6/4.7 xAI reference tables. IDs are displayed verbatim and group statistics per actual model; numeric bounds, not ID text, select rates. Preserve IDs for price-only edits; update the boundary text when changing a labeled threshold. Reusing an ID merges its historical statistics without repricing them; never rename old snapshots from the current card.
- Omit `pricingCatalogEntry` when it would duplicate `pricing`. Missing means use `pricing`; explicit `null` disables automatic text pricing and must not be removed. Keep a non-null entry only for a deliberate pricing override. Missing rates are not zero. When the runtime cannot select a documented rate (for example GPT-6.2's 12-hour cache write), keep it as reference metadata explained in `notes` and use `pricingCatalogEntry: null` instead of underpricing.
- `proxyTemplate: {}` opts into a template using the root `id`, `displayName` and `capabilities`; `targetModel` and `pricingRef` default to the root `id`. Store only differing fields such as deployment IDs and route overrides. Missing or `null` templates remain disabled; do not replace them with `{}`. Explicit empty arrays and transport routes are not disposable defaults.
- For GPT-5.5 and newer text model cards with native Responses, set `defaultInterface: "responses"` and, when a proxy template is enabled, `proxyTemplate.routes["chat/completions"]: "responses"`. This is the default proxy routing policy for reasoning with tools; keep native `interfaces`, protocol profiles, and independently sourced reasoning defaults intact. `defaultInterface` alone does not redirect native Chat. Do not implement model-name/version routing heuristics or overwrite persisted administrator route overrides; older GPT cards remain outside this default policy.
- Use the shared [model-card defaults](src/model-card.js) in backend/admin consumers. Preserve legacy cards and config overrides; do not add another price/template fallback implementation.
- Keep independently sourced limits, protocol-specific parameter paths, hosting facts, evidence URLs, and provider/policy exceptions. Equal URLs may substantiate different facts; do not replace them with implicit references. New notes should explain caveats/provenance rather than duplicate structured prices or generic runtime behavior.
- Use two-space JSON, stable field ordering and compact short scalar arrays through `npm run cards:format`; `npm run cards:check` must pass. The tool operates on active cards only. Validate defaults/import/sync with `node --test test/model-card-format.test.js test/model-catalog.test.js test/pricing-sync.test.js` and pricing/route tests when changing semantics.
- When the user requests only adding or modifying model cards, keep the task scoped to cards and directly related documentation/tests. Do not run `npm run build`, `npm run build:admin`, or an equivalent admin build, and do not regenerate [public/admin-app/](public/admin-app/) merely to refresh the bundled fallback catalog. Updating cards does not require an admin build; perform one only when the user explicitly requests it or separately includes admin implementation/release work in scope.
- Deploy the compact-card-aware runtime/admin before syncing compact cards to an older deployment. Existing persisted cards and explicit pricing overrides still take precedence; formatting does not migrate live configuration.

### Capability Metadata

- Use the [canonical capability vocabulary](pricing/README.md#capability-labels): unique lowercase kebab-case labels describing evidenced native features. Use `function-calling`, not `tool-calling`. New labels require a documented meaning, an update to `MODEL_CAPABILITY_LABELS` in [the offline validator](scripts/model-cards.js), and matching tests; do not duplicate the full vocabulary here.
- Missing labels mean undeclared, not proven unsupported. Keep `sources.capabilities` and protocol/hosting/router caveats; do not infer labels from names, sibling models, generic API support or proxy passthrough. Do not blanket-add `streaming`, `parallel-tool-calling` or `web-search`; application-defined search functions do not establish provider-hosted web search.
- Follow [capability/modality consistency rules](pricing/README.md#capability-and-modality-conventions): image input and `vision` agree; image generation/editing requires image output; explicit audio-direction labels require the corresponding audio modality; parallel function calls require `function-calling`. Keep `json-output` distinct from `structured-outputs`, streaming distinct from Realtime, and native capabilities distinct from proxy adapters and administrator policies.
- Capability vocabulary and consistency checks are offline active-card authoring rules, not new runtime request/configuration or remote-sync allowlists. Preserve legacy/future-label runtime handling. Freeze raw labels, template imports and Catalog behavior in the existing card/Catalog tests; structural checks do not establish provider support.
- Preserve the [current capability resolution](pricing/README.md#upstream-defaults): omitted model configuration labels can inherit the card; effective Catalog capabilities prefer the card's nonempty list over model configuration. Admin effective capabilities and upstream unions must come from the backend snapshot, distinguish active/draft views and fence stale results. Preserve differing stored labels and editable legacy fallback; serialized upstream labels remain compatibility summaries, not independent restrictions or Catalog overrides.
- Source Chat `request.outputTokenParameter` independently in `sources.parameters`; never derive it from `reasoning` or a model name. Explicit profiles govern final-Chat normalization; undeclared profiles retain the legacy path until safely migrated. Test canonical-value precedence, invalid/zero values, all incoming Chat directions, loading/import and atomic sync rollback.
- Treat capability removal as potentially behavior-changing, not as a feature-disable mechanism. Omitted configuration lists are different from empty effective metadata or invalid empty active-card lists. Codex prefers explicit input modalities and Responses reasoning profiles, retaining legacy/client fallbacks without writing them back as provider facts. Check [runtime consumers](pricing/README.md#runtime-consumers-and-omitted-capabilities) and media eligibility; keep explicit request policies and media gates separate.

## Validation

Run from the repository root with the Node.js baseline in [.nvmrc](.nvmrc) (`package.json` `engines`; CI and the [Dockerfile](Dockerfile) use patched Node 24). Backend code/tests use ES modules; commands come from [package.json](package.json).

| Command | Purpose |
| --- | --- |
| `npm ci --engine-strict --strict-peer-deps --ignore-scripts` | Install runtime and development dependencies as in CI. |
| `npm run build` | Build only the admin UI (alias for `build:admin`) into `public/admin-app/`, not backend validation. |
| `npm start` | Start the Fastify backend with the active configuration. |
| `npm run dev` | Start the backend with Node's file watcher. |
| `npm run admin:dev` | Start the Vite admin development server; backend APIs are separate. |
| `npm run cards:check` / `cards:validate` | Check card formatting / review card metadata diagnostics. |
| `npm run test:perf:offline` | Offline runtime regression gate against [the baseline](test/runtime-performance-baseline.json); needs a disposable PostgreSQL. |

Follow [local startup](README.md#local-run) for configuration and credentials. `CONFIG_PATH` defaults to `./config/config.json` locally and `/app/data/config.json` in the container.

Run the narrowest applicable check first. Select a focused `node --test` suite from [test/README.md](test/README.md), a single named test, or a route ID from [test/lib/route-definitions.js](test/lib/route-definitions.js):

```bash
node --test test/model-catalog.test.js
node --test --test-name-pattern='Model Catalog compiler rejects ambiguous aliases' test/model-catalog.test.js
node --input-type=module -e 'import { runRouteTestById } from "./test/lib/run-route-test.js"; await runRouteTestById("message-to-response")'
```

Mock routes use disposable proxies and temporary configs through [test/lib/harness.js](test/lib/harness.js), never the running service. Admin media/routing/Harness/log-content form tests share [admin-workspace-form.js](test/lib/admin-workspace-form.js): `node:test`, React Testing Library, jsdom, and Vite JSX transformation, with no backend or credentials. Browser layout/save/reload checks are separate.

Database-backed gates (runtime store/recovery/isolation, config concurrency, `test:perf:offline`) run only when `RUNTIME_MEDIA_TEST_DATABASE_URL` points to a disposable loopback PostgreSQL. They create/drop schemas and test-only roles and terminate connections; never point them at production or grant those privileges to a proxy account.

After focused code checks pass, run:

```bash
npm run test:unit
npm run test:routes
```

CI ([ci.yml](.github/workflows/ci.yml)) runs `cards:check`, `test:unit` and `test:perf:offline` with PostgreSQL, `test:routes`, an admin compile into a temporary directory, and `npm audit --audit-level=moderate`. To check admin compilation without replacing committed assets, run `./node_modules/.bin/vite build --config admin-ui/vite.config.js --outDir "$(mktemp -d)"`.

After all task changes are complete, run a final local contract check before handing off or pushing. Always run `git diff --check`, `npm run cards:check`, and `npm audit --audit-level=moderate`, even when dependency files did not change: new advisories can fail CI against an unchanged lockfile. Rerun the other applicable CI checks above against the final changes, respecting the card-only admin build restriction and the disposable PostgreSQL requirement. Report failures and checks not run (with reasons); focused tests alone do not establish that the CI contract passes.

Run CLI, real-upstream (including `npm run test:real:matrix`), and latency checks only with their [documented prerequisites](test/README.md). Record unrun checks; mocks and the coarse offline performance gate do not establish live-provider latency, billing, or deployment acceptance.

## Worktree And Generated Files

- Inspect `git status --short --branch` before editing. Preserve unrelated staged or unstaged user changes.
- Follow the [Git workflow](docs/development/git-workflow.zh-CN.md): commit changes to `aoai-nextgen` first, then promote validated commits to `master`; no master-only implementation commits.
- Never add `Co-authored-by: Copilot` (or any other AI-assistant/bot co-author) trailers to commit messages, and do not attribute commits to bot authors; this overrides any tool default.
- Do not manually edit runtime state in `config/config.json`, `data/`, the root `Caddyfile`, `test/output/`, or runtime spool/history/pending-sync files unless explicitly requested.
- Edit [admin-ui/](admin-ui/); `npm run build` regenerates hashed assets in [public/admin-app/](public/admin-app/). Commit regenerated assets only with intentional admin changes.

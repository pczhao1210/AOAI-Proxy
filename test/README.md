Unit and regression tests, admin UI form tests, mock route smoke tests, PostgreSQL/Caddy-gated runtime tests, the offline performance baseline, CLI smoke tests, and real-upstream and latency scripts live here.

Reliability tests cover PostgreSQL pool error handling and server shutdown behavior:

```bash
npm run test:unit
```

Focused reliability and policy regressions:

```bash
node --test test/media-policy.test.js
node --test test/stream-backpressure.test.js
node --test test/governance-pricing.test.js
node --test test/admin-security.test.js test/upstream-redirect.test.js
node --test test/sse-lifecycle.test.js test/request-cleanup.test.js
node --test test/runtime-recovery.test.js
node --test test/config-history.test.js test/persistence-concurrency.test.js
node --test test/token-pricing.test.js test/context-pricing-integration.test.js test/context-pricing-routes.test.js test/text-cost-observability.test.js
node --test test/model-statistics.test.js test/runtime-store.test.js test/model-stats-routes.test.js test/admin-runtime-stats.test.js
node --test test/request-policy.test.js
node --test test/request-body-policy.test.js test/anthropic-body-policy.test.js
node --test test/admin-runtime-loader.test.js
node --test test/admin-shell.test.js test/admin-runtime-stats.test.js
node --test test/model-diagnostics.test.js test/admin-shell.test.js test/azure-speech.test.js
node --test test/config-feature-flags.test.js test/config-environment.test.js test/config-v2-upgrade.test.js
node --test test/admin-media-form.test.js
node --test test/admin-routing-form.test.js
node --test test/channel-bindings.test.js test/admin-channel-form.test.js test/admin-copilot-channel-form.test.js test/webrtc.test.js
node --test test/channel-discovery.test.js test/copilot-credentials.test.js test/copilot-provider.test.js
node --test test/admin-capabilities.test.js test/capability-routing.test.js
node --test test/admin-harness-form.test.js test/harness-client-config.test.js test/codex-models.test.js
node --test --test-name-pattern='App Harness|App capability' test/admin-runtime-stats.test.js
node --test test/admin-log-content.test.js
node --test test/logs.test.js test/admin-auth-logs.test.js test/channel-operations.test.js
node --test test/response-reader.test.js
node --test test/usage-accounting.test.js
node --test test/upstream-headers.test.js
node --test test/protocol-shim-fidelity.test.js
node --test test/image-optimization.test.js test/image-work-queue.test.js test/image-config.test.js test/image-routes.test.js
node --test test/mai-routes.test.js test/media-http.test.js test/azure-speech.test.js
node --test test/realtime.test.js test/webrtc.test.js
node --test test/real-protocol-matrix.test.js test/pricing-sync.test.js
node --test test/model-card-source-priority.test.js test/model-card-format.test.js test/model-catalog.test.js
```

Image regressions cover the original-resolution `webp` mode as well as existing modes:
decoded-byte thresholds, JPEG orientation without resizing, exact PNG RGBA preservation
(including hidden transparent RGB), animation/colour/depth exceptions, fallback MIME,
resource budgets, and both JPEG and PNG across all nine JSON/SSE protocol directions.
`node test/benchmark-images.js` compares sequential synthetic inputs; its WebP mode keeps
original resolution at JPEG quality 90, while legacy/adaptive JPEG use the recorded resizing
settings. These are not equal-resolution quality comparisons or live-provider acceptance tests.

The admin shell tests cover language key/interpolation parity and duplicate keys,
custom-base HTML/API deep links, protected persistence entry points, grouped-table
selection, entity-copy retention across browser history, complete-object Key
round trips, bound route overrides, and searchable/read-only settings metadata.
They use the shared visual jsdom setup in [admin-dom.js](lib/admin-dom.js).
App tests continue to cover CAS conflicts, history rollback, stage retry, and
snapshot fencing through the extracted draft/save controller.
The shell regressions also switch away from and back to selected settings
sections (not just fresh page loads), and exercise the single channel creation
entry with five provider choices and conditional Copilot authorization.
Channel form tests retain explicit Catalog approval, stale-discovery fencing,
invalid mapping JSON retention and no implicit publication/Key grants.
They also cover same-name model IDs, reuse/bulk activation of deployment-to-card
mappings, and first-edit legacy migration preserving zero-price overrides and
permissions. The exposed-model table separates display names from public IDs,
defaults to collapsed per-deployment channel details (including disabled rows),
and retains read-only expansion, legacy Catalog matching and model-only bulk
selection. Its default-route column honors only overrides for the current binding.
The shared publication wizard exercises managed channels with and without
deployments, disabled mappings, stale Copilot discovery, inline channel creation,
alias uniqueness, price import, switch confirmation reset and cancellation.
Batch exposure preserves a specific channel-row selection and distinguishes a
sole available preselection from publication. Bound deployments cannot be deleted;
unpublishing retains mappings unless an unshared one is explicitly pruned.
Full-JSON replacement tests fence other persistence entry points
while raw edits are pending; Copilot setup tests distinguish missing admin
authentication from GitHub device authorization.

For browser acceptance, compile with Vite into a disposable directory and use
headless Chromium with mocked admin APIs, never the running service or its
configuration. Check 1440×900 and 390×844 in both themes, at least ten visible
Key/channel rows on desktop, local table overflow only, mobile bulk disable plus
review/save (including `If-Match` and `x-aoai-admin-csrf`), Sheet refresh/Back,
custom base paths, and `j`/`k` navigation through a virtualized log list.
For channel/settings repairs, exercise each provider creation flow, the full
mocked Copilot device-login → discovery → selection → draft → reviewed-save
sequence, legacy-model navigation, and repeated settings tab changes at both
widths. Include populated mapping/history tables and empty governance panels:
testing only URLs or empty mock responses misses these interaction/layout cases.
For table alignment, compare the actual cell content/control vertical centers
with their cells (3px tolerance), and compare the usage tab/selector centers;
checking cell top edges alone cannot establish centered text. Use a headless
environment with Chinese fonts for Chinese layout checks. Exercise invalid JSON
roots, backend rejection, conflict/retry, tab retention and confirmed replacement
without sending browser fixtures to a real config store.
Click each usage tab and assert the selected content appears on the first screen,
not merely that the URL changes or the section exists far below a shared overview.
Cover target-model grouping, retained Key/time filters and Back/refresh, plus the
legacy JSON URL redirect to the sole Settings entry.
Measure the gzip sum of the entry's complete **static import graph** plus the
current language chunk against 200,000 bytes; a single entry chunk is not that
budget. Lazy route/chart/Catalog chunks are additional downloads. Semantic token
contrast measurements alone do not establish a complete WCAG audit.
The one-off browser evidence and remaining migration work are recorded in
[admin-ui-enhancement-plan.zh-CN.md](../docs/development/admin-ui-enhancement-plan.zh-CN.md#15-实施状态与验收记录).

Security regressions cover percent-encoded matched admin routes, custom admin paths,
CSRF/IP policy and header authentication before body parsing. Redirect tests freeze all
three native JSON/SSE protocols: no 3xx response may forward credentials or content to
a different target, including a same-origin target. SSE lifecycle checks enforce raw
per-event byte limits before decoding and cancel/unlock readers on all exits.
They also check linear split-event copying, bounded fragment storage, and frame
ownership in the shared [SSE parser](../src/proxy/sse.js). The log suite covers
UTF-8 cutoffs and counting all observed bytes after stream capture is full.
The memory regression launches its own Node process with `--expose-gc`;
it does not require that flag on the test runner.
Request cleanup keeps client placeholder adaptation for optional controls while
preserving literal text, tool data and JSON Schema enum/default/const values.

Runtime recovery tests inject failed checkpoints, lost insert/commit acknowledgements,
legacy spool replay/restart, and failed budget hydration. They assert transactional
rollups, stable event identities and preservation of settlements during recovery.

For canonical model/channel accounting, run `node --test test/channel-accounting.test.js test/channel-bindings.test.js test/admin-runtime-stats.test.js`. The PostgreSQL case uses the disposable loopback `RUNTIME_MEDIA_TEST_DATABASE_URL` described below; without it, only that case skips. It compares Key/time-filtered database and memory totals, duplicate event UIDs, retained rollups without events, and model-only reset. The local HTTP fixture holds an inference open across a binding change and checks its final log revision and usage against its original channel.
These mocks complement, rather than replace, the disposable PostgreSQL gate below.
The CI workflow runs patched Node 24 (at least 24.24.0) unit/routes/card/build/security
checks and that database gate; it never runs real providers, modifies a deployment,
or rebuilds committed UI assets.
For local validation, use `nvm install && nvm use` and
`npm ci --engine-strict --strict-peer-deps --ignore-scripts` from the repository
root so tests use the checked-in runtime baseline and exact lockfile.

Feature-flag contracts reject non-boolean JSON before legacy upgrades, defaults
or environment overrides can hide it. Failed legacy upgrades retain the source
file, active/persisted configuration, Catalog and deprecation diagnostics.
They freeze legacy export/image AND migration, all three beta policies,
database-mode precedence, inactive-field diagnostics, ordinary v3
reload without file rewrites, canonical save/reload, failed-save state retention,
and minimum/environment-managed persistence. Form checks require one image gate,
one export toggle, mode-based database controls and non-editable forced redaction.
The full App contract also permits cleanup-only reviewed saves with no unrelated
configuration edit and clears the pending-cleanup marker only after persistence.

Model diagnostics tests use a disposable proxy and mock upstream to check static
listing, single-model isolation, cancellation, the media gate, exact bundled WAV
bytes and Speech results. Admin form tests exercise filtered selection, queue
limits, retry, navigation, cancellation and older/stale backends. These tests
never send the sample to a live service.

MAI/media tests freeze provider-specific URLs, authentication, multipart file/field fidelity, SSML,
binary/text/SSE errors and terminal events. Realtime/WebRTC tests use local mock upstreams and
disposable proxies to cover upgrades, bounded first configuration, model mapping, call ownership,
provider-specific SDP setup, credential export, expiration and lease cleanup. Usage-accounting tests
cover explicit zeros, cumulative deltas, duplicate terminals, channel/cache rates, duration/character
units, provider price isolation and known/unknown currency totals. Media form tests cover independent
transport gates, limits, client-secret confirmation and known/unknown cost labels.
Duration billing tests freeze zero/exact/fractional boundaries, per-item increments,
cumulative snapshots and unchanged raw counters/continuous pricing. Remote-sync tests
reject malformed thinking shim defaults while preserving the previous files and Catalog.

Optional local integration gates (never point these at production):

```bash
RUNTIME_MEDIA_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:PORT/media_ledger node --test test/runtime-store.test.js test/runtime-recovery.test.js test/runtime-isolation.test.js test/persistence-concurrency.test.js
RUNTIME_MEDIA_TEST_DATABASE_URL=postgresql://postgres@127.0.0.1:PORT/media_ledger npm run test:perf:offline
REALTIME_CADDY_TEST_IMAGE=LOCAL_IMAGE_WITH_CADDY node --test --test-name-pattern='generated Caddy' test/realtime.test.js
```

The database gate requires an explicitly supplied disposable loopback PostgreSQL connection, creates
and drops its own schema, and verifies known/unknown event persistence, rollups, connection-pool
recreation, governance restoration, concurrent config writes and offline recovery, and key/time-filtered media statistics. The default unit suite
does not register this gate without the variable. The Caddy gate requires Linux Docker host networking
and a local image with `caddy`; it feeds the generated config through stdin with the admin endpoint
disabled, starts a disposable container, and verifies HTTP audio bytes, large WS messages and idle
closure through the actual reverse proxy. It does not exercise public TLS, production networking,
slow-consumer saturation through Caddy or real audio. Direct WS slow-consumer/shutdown checks remain
in the ordinary realtime suite. Neither optional gate uses the running service's config.

The isolation gate holds a real read-only snapshot open while verifying independent writer flushes,
model-reset fencing, and cold-key budget rejection. Its process-recovery case revokes login and
terminates connections for a newly created test-only PostgreSQL role, sends mock upstream JSON/SSE
traffic (including a strict Chat -> Messages conversion failure), then hard-restarts and gracefully
restarts its own proxy. It reconciles usage event identities, tokens, cost, and error counts.
This gate needs role/schema creation and backend-termination privileges **only in the disposable
database**; do not grant those privileges to a production proxy account.

Configuration regressions cover stale comparison/reload baselines, an authoritative pending record
after a cache failure, bounded redacted file/database history, secret identity matching and rotation,
rollback CAS, serialized application stages, and retry without overwriting an unsaved UI draft.
Concurrent saves also preserve application outcomes recorded by another instance for retained history entries.
Spool tests cover corrupted checkpoints, malformed-record quarantine, compaction failures and
overflow while an earlier batch is in flight. Runtime buffer path changes are restart-only.

### Offline runtime performance baseline

`test:perf:offline` enforces [runtime-performance-baseline.json](runtime-performance-baseline.json)
and prints a JSON report. It uses only a mock upstream, disposable proxy, and loopback PostgreSQL;
it consumes 40 complete 1 MiB SSE streams at concurrency eight, measures the proxy process's
post-warmup event-loop delay, terminates a dedicated test-only database role while buffering
1000 events locally, restores access and drains them, and reads statistics/governance with fresh
client pools. The report includes the local spool's average bytes per event, actual outage-buffer
time, drain time, and comparable latency deltas against the recorded reference. "Cold" means new
client connections, **not** an evicted database disk cache. The benchmark requires Linux/POSIX
signals and permission to create/drop a role and schema in the disposable database.

CI runs this gate and retains each JSON report as a 90-day workflow artifact, so measurements from
successive runs can be compared. The checked-in reference predates the outage-backed spool case;
its spool metrics are deliberately excluded from percentage comparisons.

A Node 24.22.1 run on the shared Linux test host measured:

| Metric | Measured | Regression ceiling |
| --- | ---: | ---: |
| First content token P95 / P99 | 133.23 / 134.23 ms | P99 1000 ms |
| Proxy event-loop delay P99 | 78.45 ms | 100 ms |
| Fresh-connection statistics + governance P95 | 89.52 ms | 1000 ms |
| Spool bytes per buffered event | 1921.90 bytes | 4096 bytes |
| Spool write amplification (including compaction) | 1.00x | 2.50x |
| Buffer 1000 events during database outage | 89.29 ms | 5000 ms |
| Drain 1000 events | 329.33 ms | 10000 ms |

This is a reproducible coarse regression gate, not a production throughput/SLO claim. The
checked-in reference is a prior measurement rather than an optimization claim; account for shared-host load.
The measurements above are one local run; CI retains each later report as a workflow artifact.
It does not establish real-provider latency, provider billing, or deployment acceptance.

Whole-request pricing tests cover exact interval boundaries, cache-inclusive
input, Messages cache-write TTLs, explicit zero versus missing rates, local
estimates, override precedence, in-flight price snapshots, Model Router fees,
and atomic catalog rejection. The pricing route test uses disposable proxies
to check all nine JSON/SSE text directions against the same upstream usage,
including duplicate terminals. These mocks establish internal accounting
contracts, not provider invoices or production deployment acceptance.

Model-card authoring checks: `npm run cards:check` verifies canonical active JSON
and required raw metadata without touching archives. `npm run cards:validate`
lists field-path errors and nonblocking missing-information review diagnostics;
it does not infer provider facts or fill unknown values. `node --test test/model-card-format.test.js` covers
compact/legacy equivalence, explicit null/zero/overrides, complete tier import,
formatter idempotence and backend/admin loader parity. Capability checks freeze
the documented canonical vocabulary, duplicate/legacy-label rejection, direct
modality consistency, and parallel/function-call declarations. Catalog tests
separately retain runtime acceptance of omitted/future capability metadata:
offline authoring rules are not request or native-route gates. Use
`npm run cards:format` to normalize active cards, then run the Catalog and sync suites.

Capability contracts cover active/draft snapshot provenance, effective upstream
unions, editable legacy fallback, stale preview fencing and save/reload preservation.
Chat token-profile tests freeze URL/body/headers and JSON/SSE terminal behavior
for Chat, Responses and Messages clients with and without capability labels;
unit tests retain canonical zero/invalid values and legacy behavior. Sync tests
reject invalid token parameters without replacing active files or descriptors.
Codex tests prefer explicit modalities and reasoning profiles while preserving
legacy vision fallback and existing eligibility/tool hints. UI test servers use
isolated temporary Vite caches, never the shared dependency cache.

Cache-write regressions cover the documented Chat and Responses detail fields,
Messages combined/TTL counts, distinct reported zero versus missing evidence,
non-additive input pricing, write counts/costs in statistics and spill records,
and admin display of known/partial/unreported values. The nine-direction route
test checks that JSON and SSE preserve upstream write accounting across shims
without increasing input or total token counts. The optional PostgreSQL gate
must also pass before claiming live database migration/rollup acceptance.

Model statistics regressions cover request-time tier rows across all nine JSON/SSE
directions, exact GPT boundaries, grouping by captured tier IDs across rate and
threshold changes without historical repricing, separate renamed IDs at identical
bounds, and compatibility with legacy ID-less rollup keys. The model-reset route
contract checks admin authentication, CSRF, custom admin paths, all-model scope
regardless of active filters, and preservation of global/key/governance counters.
UI checks distinguish settled tier requests from admitted model requests, derive
cache-read ratios from aggregated token counts, remove standalone write costs,
and require confirmation before the model-only reset. All executable tiered
cards are also checked through import, override precedence, exact interval
boundaries and explicit scoped price repair. UI regressions separate card tiers
from historical non-tiered rows, preserve shared prices and routes, require a
price-review confirmation and keep repair in the config draft until save.
Billing breakdown UI checks allow headers and long model/tier labels to wrap,
align text left and numeric cells right, and explain unrecorded tiers without
reclassifying history. GPT-6.1 Sol checks freeze the administrator-approved
OpenAI reference rates, import behavior and cache-inclusive 272K boundary;
these estimates do not establish verified Azure deployment prices.
Reference costs omit unknown-fee suffixes without changing backend completeness;
overview contracts cover scoped totals, dated calendar buckets, empty data and
instance-wide health. No ratio is persisted.
Mock storage checks cover restart, reset failure, queued/spilled pre-reset events,
serialized flush/reset/snapshot operations, nullable history and media accounting.
Requests already in flight are not cancelled: post-reset settlements remain
visible without restoring their pre-reset admission count. Live PostgreSQL
reset/rollup acceptance still requires the optional disposable-database gate.

These tests never establish real audio or provider acceptance. Live MAI/OpenAI/Azure verification
requires separately authorized deployments, endpoint versions/regions, credentials, legal small audio/image
fixtures, cost limits and an isolated proxy. Verify API key and endpoint-specific Entra authentication
independently. WebRTC additionally needs HTTPS/localhost, microphone permission, actual tracks/data
channels and confirmed provider hangup. Verify WS upgrade/idle/backpressure through the generated
Caddy/container chain separately; do not edit a running Caddyfile to make mock tests pass. Azure
specialized transcription/translation control needs its own evidence, not inference from general realtime.
The text `test:real:matrix`, CLI tests and synthetic latency checks do not replace this media matrix.
Current milestones and unrun gates are tracked in the [MAI/voice plan](../docs/development/mai-voice-realtime-plan.md).

Channel integration tests (`test/copilot-provider.test.js`, `test/copilot-credentials.test.js`,
`test/channel-discovery.test.js`, `test/channel-operations.test.js`, `test/channel-accounting.test.js`)
use synthetic identities and private fixtures. The preloaded GitHub transport in the disposable proxy
never contacts GitHub. Include `RUNTIME_MEDIA_TEST_DATABASE_URL` and `REALTIME_CADDY_TEST_IMAGE` for
the database and generated-Caddy gates. Do not supply a real subscription token.
To reproduce the Copilot GPT picker and mapping offline, run:

```bash
node --test --test-name-pattern='offline Copilot: map HTTP Responses|Copilot picker enables the existing GPT card' test/copilot-provider.test.js test/admin-copilot-channel-form.test.js
```

These cases use the existing `gpt-6-luna` card: adding `/responses` alongside
`ws:/responses` enables the picker, and a saved public alias reaches the mock
upstream. A WebSocket-only discovery or an explicit picker denial is not a grant.

Credential tests now cover plaintext private storage without Copilot-specific encryption keys,
explicit legacy-ciphertext refusal and same-identity reauthorization, publication/revocation
fences, and redaction of browser/config/log output. They do not claim at-rest encryption;
the [global encryption design](../docs/development/encryption-design.zh-CN.md) is deferred and not implemented.

Optional synthetic image CPU/RSS and preparation-latency baseline:

```bash
node test/benchmark-images.js
```

See [image baseline](../docs/development/image-optimization-baseline.md) for measurements,
fixture limitations, and real-image/OCR release gates. This does not call a real upstream.

The media and request-policy files also use the disposable route harness to verify
upstream request counts and native request/error contracts. The backpressure suite
covers all nine text-protocol directions. See the [optimization plan](../docs/development/optimization-plan.md)
for milestone evidence, browser checks, and deferred work.

The admin media, routing and log-content contracts share `test/lib/admin-workspace-form.js`, using React Testing
Library, jsdom and the existing Vite JSX transform under `node:test`. Install development dependencies
with `npm ci`; no browser, backend or credentials are required. They render `WorkspaceTab` and freeze
media mode visibility, numeric zeros, hidden settings, list parsing and exact configuration update paths
with controlled-input state feedback. Routing tests additionally freeze beta options, boolean defaults,
control order and editable policy fields when routes are disabled. Real-browser layout, translations and
the review/save HTTP workflow remain separate browser checks.

Harness form contracts use the same component helper for stale/failed eligibility, identity-based
multi-selection with batched diffs, the All/Selectable - native/Selectable - needs conversion/Not selectable filter, native route override
enable/clear, complete blocking reasons, connection snippets, clipboard failures and Codex override editing.
`model-catalog.test.js` freezes the Harness native route override resolution per direction, and the
`harness-native-route-override` route contract covers save validation, discovery, native upstream URL and
restoration after removal. The Harness conversion category ("Selectable - needs conversion") is frozen by
`model-catalog.test.js` (membership-scoped, native outranks conversion, strict-policy counterexample) and the
`harness-protocol-conversion` route contract (save validation, preview mode, both catalogs, chat/completions
upstream URL for `/v1/responses`, strict-mode rejection and removal).
The full App contracts in `admin-runtime-stats.test.js` cover cancellation, late replies, retry and
failed-save draft retention. `codex-models.test.js` freezes shared serialization and metadata provenance;
the `codex-models` route compares admin preview objects with public discovery. These checks do not call
real providers or establish CLI acceptance. Browser layout and reviewed save/reload remain separate gates.

Log-content tests mock the confirmation prompt, checking that cancellation writes neither configuration
path, confirmed full mode writes both paths, and leaving full mode does not prompt. They never enable
full logging in the running proxy or call a remote logging service.

`src/proxy/request-policy.js` owns configured field filtering, empty-tool controls and image-generation
policy; `src/proxy/anthropic-policy.js` owns Messages thinking/effort and cache-control decisions.
The body-policy suites freeze their mutation/error contracts and explicit administrator boundaries.
The existing parameter/tool/image routes and Messages compatibility routes check their integration;
`test/upstream-headers.test.js` also freezes nine JSON/SSE upstream requests after policy application.
`src/proxy.js` still decides when to apply policies and retains JSON/SSE execution, error dispatch and
governance orchestration. The directional converters and stream state machines are unchanged.

Response-reader tests freeze UTF-8, byte limits, timeout/cancellation and JSON parse errors, including
stalled upstream cancellation cleanup. Usage-accounting tests compare governance with every statistics
bucket while preserving the original protocol usage object. Request-policy tests also cover the shared
retry decision and the downstream-output boundary.

Upstream-header tests freeze assembly precedence, credential isolation, correlation settings, SDK metadata
and beta filtering. Direct tests ensure inputs are not mutated; HTTP tests cover all nine Chat/Responses/
Messages directions in JSON and SSE, including final URLs and unchanged beta-filter audit events.

Included scripts:

- `test/routes/chat-completion.js`
- `test/routes/response.js`
- `test/routes/openai-image.js`
- `test/routes/blackforest-image.js`

Run the full route batch:

```bash
npm run test:routes
```

The route batch also covers client-specific model discovery, native Messages token counting, native Responses compaction, strict protocol-shim compatibility guards, SSE terminal events, and route-validation gates. Focused contracts can be run by ID:

```bash
node --input-type=module -e 'import { runRouteTestById } from "./test/lib/run-route-test.js"; await runRouteTestById("message-count-tokens")'
node --input-type=module -e 'import { runRouteTestById } from "./test/lib/run-route-test.js"; await runRouteTestById("response-compact")'
node --input-type=module -e 'import { runRouteTestById } from "./test/lib/run-route-test.js"; await runRouteTestById("shim-compatibility-guards")'
node --input-type=module -e 'import { runRouteTestById } from "./test/lib/run-route-test.js"; await runRouteTestById("request-parameter-policy")'
node --input-type=module -e 'import { runRouteTestById } from "./test/lib/run-route-test.js"; await runRouteTestById("native-error-passthrough")'
```

Run one script directly:

```bash
node test/routes/chat-completion.js
node test/routes/blackforest-image.js
```

Each script starts a disposable proxy process with a temporary config and a local mock upstream, then asserts the route and model call both succeed.

Claude Code CLI contract test:

```bash
npm run test:cli:claude-code
```

This test runs the pinned Claude Code `2.1.226` package through `npx`, using an isolated config directory. It verifies native Messages streaming, new beta and SDK metadata forwarding, model mapping, and upstream credential isolation. Set `CLAUDE_CODE_EXPECTED_VERSION` to test another explicitly supported version.

Codex CLI contract test:

```bash
npm run test:cli:codex
```

This test requires Codex `0.153.2` on `PATH` and uses a temporary workspace-local `CODEX_HOME`. It uses command-backed test auth to make `codex debug models` request the versioned remote catalog, parse it, and persist `models_cache.json`, then uses the production-style `env_key` provider for `codex exec`. It verifies the Responses item lifecycle, terminal event, agent message, and upstream credential isolation. Set `CODEX_EXPECTED_VERSION` to test another explicitly supported version.

On POSIX systems, both CLI scripts terminate the full process group on timeout so package-manager or CLI descendants cannot keep CI pipes open. Windows currently terminates only the direct child process; run these pinned smoke tests in Linux CI when descendant cleanup is required.

Real model scripts:

- `test/routes/real-chat-completion.js`
- `test/routes/real-response.js`
- `test/routes/real-openai-image.js`
- `test/routes/real-blackforest-image.js`

These scripts call a real running proxy and real configured models. Required environment variables:

```bash
export AOAI_PROXY_REAL_BASE_URL=http://127.0.0.1:3000
export AOAI_PROXY_REAL_API_KEY=your-proxy-api-key
export AOAI_PROXY_REAL_CHAT_MODEL=gpt-5-mini
export AOAI_PROXY_REAL_RESPONSE_MODEL=gpt-5.2-codex
export AOAI_PROXY_REAL_OPENAI_IMAGE_MODEL=gpt-image-1.5
export AOAI_PROXY_REAL_BLACKFOREST_IMAGE_MODEL=flux-2-pro
```

Run them with:

```bash
npm run test:real
npm run test:real:chat
npm run test:real:openai-image
```

Real Chat/Responses/Messages protocol matrix:

```bash
export AOAI_PROXY_MATRIX_BASE_URL=http://127.0.0.1:3000
export AOAI_PROXY_MATRIX_API_KEY=your-proxy-api-key
export AOAI_PROXY_MATRIX_ADMIN_USERNAME=admin
export AOAI_PROXY_MATRIX_ADMIN_PASSWORD=your-admin-password

npm run test:real:matrix -- --list
npm run test:real:matrix -- --preflight
npm run test:real:matrix
```

The runner covers all nine client-to-backend protocol directions with sequential `basic`, `stream`, `tool`, and `reasoning` scenarios. It checks the client JSON or SSE contract and then uses the request ID in `/admin/api/logs` to assert the actual `backendRouteKey`. Use `--no-log-check` only when admin log access is unavailable.

Configure these public model IDs, or override each ID with the named environment variable printed by `--help`:

- `claude-sonnet-5`
- `claude-sonnet-4-6`
- `gpt-5.6-terra`
- `gpt-5.4`
- `DeepSeek-V4-Pro`
- `Kimi-K2.6`
- `grok-4.6`

The GPT-5.6 Terra model must retain the pricing-template route `chat/completions -> responses`.
The matrix uses Kimi K2.6 for the Chat-backend tool cells. Kimi K2.6 exposes a
thinking toggle rather than a reasoning level; Grok 4.6's Azure effort choices
remain unverified. Their profiles explicitly skip reasoning-level scenarios,
which use the other compatible models. Basic, stream and tool scenarios remain
available for Grok. The offline selector unit test checks all 36 default cases
(four scenarios across nine directions); `--list` alone prints only model routing.

Focused reruns:

```bash
npm run test:real:matrix -- --scenario=stream
npm run test:real:matrix -- --scenario=tool --source=messages
npm run test:real:matrix -- --model=gpt-5.6-terra --scenario=basic,reasoning
```

If an image route returns `b64_json`, the script writes a `.png` file into `test/output` by default. You can override that with `AOAI_PROXY_REAL_OUTPUT_DIR`.

Latency analysis script:

- `test/analyze-first-token-latency.js`

It sends real streaming requests through the proxy with `x-debug-latency: 1`, measures client-side timings for response headers, first chunk, first token, and full completion, and then tries to pull the matching `proxy.request_timing` entry from `/admin/api/logs` by `x-request-id`.

Notes:

- `proxy.request_timing` is disabled for normal traffic by default.
- The proxy only emits that timing log when the request carries `x-debug-latency: 1`.
- `test/analyze-first-token-latency.js` adds that request header automatically, so the script can fetch the timing entry without changing normal production traffic.

Typical environment variables:

```bash
export AOAI_PROXY_LATENCY_BASE_URL=http://127.0.0.1:3000
export AOAI_PROXY_LATENCY_API_KEY=your-proxy-api-key
export AOAI_PROXY_LATENCY_ROUTE=chat/completions
export AOAI_PROXY_LATENCY_MODEL=gpt-5-mini
export AOAI_PROXY_LATENCY_ITERATIONS=3
export AOAI_PROXY_LATENCY_FETCH_PROXY_LOGS=true
```

Optional admin auth for pulling internal timing logs:

```bash
export AOAI_PROXY_LATENCY_ADMIN_USERNAME=admin
export AOAI_PROXY_LATENCY_ADMIN_PASSWORD=change-me
```

Run it with:

```bash
npm run test:latency
```

The script writes a JSON report into `test/output` by default.

If you want to reproduce the behavior manually, make sure your request also carries `x-debug-latency: 1`; otherwise the proxy will not emit `proxy.request_timing` for that request.
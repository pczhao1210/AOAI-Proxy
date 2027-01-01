# Admin console

[English](admin-console.en.md) | [简体中文](admin-console.zh-CN.md) | [Docs index](../README.md)

Open `/admin` (or `server.adminPath`) to manage configuration. Admin login is controlled by `server.adminAuth`; when enabled, it protects `/admin` and `/admin/api/*` with HTTP Basic auth.

## Navigation and drafts

The console uses task-based navigation: overview, channels, exposed models, client access, Catalog, API Keys, usage, logs, health, Playground, diagnostics, settings, and configuration history/sync. Deep links such as `/admin/keys?edit=team-a&tab=access` and `/admin/settings/persistence` survive refresh. The server supplies the effective base path to both the router and API client; `/admin/...` compatibility links redirect to the configured path. Unknown API paths still return API errors.

It also provides:

- Status cards for proxy health, AAD verification, config state, and runtime state
- Config dirty-state badges, basic structure reminders, and a local diff preview before save
- A pricing library sync panel that pulls the latest pricing JSON files from GitHub into the persistent data volume ([pricing sync](../configuration/model-catalog.en.md#pricing-sync))
- Caddy dial, response header, and keepalive timeouts
- A runtime persistence summary showing the active config mode and data directory mode
- Read-only statistics snapshots and recent logs

Key/channel/model Sheets edit complete local copies. **Apply to draft** merges the copy into the global configuration draft, not the running service, and closes the Sheet. **Cancel** discards that copy; closing or browser Back retains it in memory. Pending copies are accessible from the configuration status menu. Apply or cancel them before **Review & Save**.

Navigation preserves drafts. Reloading/leaving the application prompts when changes would be lost; drafts are not stored in the browser or recovered after a full reload. Saves retain revision/CSRF protection and report proxy, Caddy, and persistence application separately. Stage retry does not replace the draft. See [configuration history and application](../configuration/persistence.en.md#configuration-history-and-application).

- Theme defaults to the system preference. Light/dark overrides and language selection are retained locally. Unknown budgets, usage, and application state are not displayed as successful zero values.
- Tables support sorting, column visibility, selection, and draft-only bulk enable/disable. Exposed models are listed by public ID. Narrow screens keep horizontal scrolling inside tables; complex editing is intended for a wider screen.
- Settings support path/label search, modified-only filtering, and read-only environment/profile source badges. Selected settings tabs display their form directly, without a second accordion that can remain collapsed on return. Configuration history is an inline list with grouped differences; restore creates a new revision and preserves current credentials and persistence settings.
- **Settings → Configuration JSON** is the only full-configuration fallback editor entry; old `/admin/config/json` links redirect there. Raw edits remain separate from forms until **Review & replace configuration → Confirm replacement and save**. This replaces the stored configuration, rather than merging individual properties. Invalid input and failed/conflicting saves retain the text. Other saves are blocked while JSON edits are pending. The editor exposes the complete editable, secret-masked configuration, not unredacted file bytes; server validation, revision checks, normalization, masked-secret restoration, environment-managed settings and restart requirements still apply.

See the [UI implementation status](../development/admin-ui-enhancement-plan.zh-CN.md#15-实施状态与验收记录) for the progressive migration boundaries and remaining work.

## Channels

**Channels → Add channel** supports Azure, Azure Speech, GitHub Copilot, OpenAI Compatible, or Anthropic. Azure Speech channels carry only the `audio/speech` and `audio/transcriptions` Speech routes and use the Speech resource key; MAI Voice (regional `https://REGION.tts.speech.microsoft.com`) and MAI Transcribe (the Speech resource endpoint) normally need one channel each. Copilot opens its device-login controls instead of API-key authentication; use **Models & mappings** to fetch and explicitly approve discovered models. The choices are UI templates, not a new backend provider allowlist, and do not rewrite existing channel routes or remove legacy provider values.

Each channel row has a **Models & mappings** action. It shows the upstream deployment IDs, Catalog mappings, and links to already exposed models. Add **Channel model IDs** by typing exact Model Card IDs (comma-separated for multiple IDs) or selecting suggestions. When upstream and target model IDs match, mapping is optional; explicit same-name mappings are also accepted. For other deployment names, configure **deployment ID → Model Card ID**, then add all mapped IDs to the list in one action. Deployment names remain arbitrary; channel model IDs and mapping targets must match the Catalog. These controls use the existing `modelMappings`/`enabled` binding format. Legacy direct bindings use the same controls when the Catalog resolves them; the first edit migrates only the draft, retaining public identities/overrides. Mapping/enablement does not publish a model or grant Key access. Publish here or under **Exposed models**, then manage permissions under **API Keys**.

A saved API-key channel for `openai` at `https://api.openai.com` or `https://api.openai.com/v1` can **Fetch available IDs** through the server. Select and map exact IDs to add disabled rows to the draft; nothing is published. Enter deployment names manually for Azure and other ordinary channels.

## Exposed models and key access

Channels map real deployment IDs to exact Catalog IDs. A public model binds one public calling ID to one channel and deployment. An enabled mapping is available for selection, not automatically published. There is no automatic failover. Start on either page:

- **Exposed models → Publish model**: search the Catalog or existing mappings, then select a deployment. You can explicitly enable a disabled mapping, add a deployment to an existing ordinary channel or create an ordinary channel inline. A missing selection never creates a channel. Disabled channels link to configuration; GitHub Copilot requires current discovery and approved routes. Legacy direct bindings remain under **Advanced**; use **Enable channel mappings in draft** to migrate. Loading a configuration does not migrate it.
- **Channels → Models & mappings**: use **Add to channel only**, **Add and publish**, or publish an individual row. Select rows and **Publish selected** for a batch scoped to this channel. From **Exposed models → Batch model exposure**, choose across channels. A sole available deployment is preselected, not published. Multiple candidates require an explicit choice, including two deployments on the same channel.
- **Review settings**: choose a unique public ID or, for an existing publication, switch its binding, create an alias or configure a new deployment only. Switching retains the public ID, Key permissions and client memberships, but clears binding-specific Harness confirmations. Compare route overrides, prices, capabilities and static client eligibility; reconfirm client routing as needed. Price import is opt-in and never overwrites an existing entry or imports a card with `pricingCatalogEntry: null`.
- **Apply to draft** merges the entire operation, including edits from the originating editor. Cancel returns without merging the wizard's changes. Use **Review & Save** to persist and apply the draft.

Removing a bound channel or deployment is blocked: switch or unpublish its public models first. Renaming, retargeting or disabling a mapping flags unresolved bindings; the warning links apply the channel draft before opening each affected model. Saving rejects unresolved bindings. **Unpublish** keeps the mapping unless you explicitly remove an unshared mapping. Removing references or pruning a mapping requires typing the public ID. Check the listed Key, Harness and default-model references; emptied Key allowlists remain restricted. Batch removal does not cascade through references or multiple aliases.

The **Exposed models** table shows the public ID, current channel and deployment, available deployment count, default route, client access and Catalog ID. Search by ID, channel or deployment, or filter for a channel or broken bindings. Expand the name to compare deployments, including disabled ones. Expanding alone changes nothing; use **Switch here**, **Add deployment** or **New public alias** to open the wizard. Legacy cross-channel matches require Catalog evidence.

Grant access only in **Key Governance**. New keys default to **Selected public models only**, with no models selected. **All** includes future publications. Legacy keys without a mode retain their previous permissions. Anonymous access is a separate identity: require API keys for isolation. Review and save the draft once. See the [schema, migration and downgrade notes (Chinese)](../configuration/feature-flags.zh-CN.md#普通渠道映射暴露与-key-权限).

Client catalog membership (Claude Code / Codex) is managed in the [Harness tab](clients.en.md#harness-administration).

## GitHub Copilot channels

GitHub uses Device Flow and server-local credential storage. Its admin APIs separately require authenticated admin access: `COPILOT_ADMIN_AUTH_REQUIRED` means configure the admin username/password and enable authentication under **Settings → Service & security**, not supply GitHub credentials to the proxy.

For an authorized GitHub Copilot deployment, choose **Add GitHub Copilot channel**, select the authorized profile and sign in on GitHub's device page. **Check status** reads the cached state; **Refresh model list** requests discovery. The form never asks for a token. Only select exact discovered deployment IDs and match them to Catalog IDs. Refreshing does not change approvals; stale or failed discovery cannot approve a new mapping or binding. Save the draft using the usual review flow. Local disconnect is a separate operation: move any bound public models first. To revoke the application on GitHub, use [authorized OAuth apps](https://github.com/settings/applications).

Selecting a Copilot identity supplies its reference OAuth application; optional environment overrides remain available. Admin Basic Auth and private credential storage are required, but there is no Copilot-specific encryption key requirement. Credentials currently use plaintext private storage, like secrets stored in ordinary configuration; they are never returned to the browser or included in configuration/history/logs. Legacy encrypted credentials report `COPILOT_LEGACY_ENCRYPTION_UNSUPPORTED` and require reauthorization rather than automatic decryption or deletion. See [deployment prerequisites and trust boundaries (Chinese)](../configuration/feature-flags.zh-CN.md#aoai-proxy-启用-copilot-渠道的部署前提), [credential storage/recovery](../development/copilot-credential-store.md), and the [deferred global encryption design](../development/encryption-design.zh-CN.md). Offline provider fixtures test the integration; they do not establish that a GitHub subscription permits consumer traffic or that a model accepts a particular native protocol.

## Diagnostics

- **Diagnostics** loads enabled, published models from the **applied** configuration, not the editor draft or the entire Catalog. Loading or refreshing the list runs static checks only. No model is selected by default. Select rows (the header checkbox affects filtered rows only), start a batch, or test one row directly. Hidden selections still run. A live probe tests **one representative route** per model and can incur charges, including image generation. It is not a test of end-user key permissions, consumer quotas, or every model interface. The browser runs at most three probes together, one per upstream and one image generation at a time, with no automatic retries. **Stop** cancels queued work and attempts to abort running probes; requests already sent can still be billed. The cards show the latest results, while progress and the JSON report cover the current batch. Retesting keeps other rows' results. Navigation within the console preserves the session; a browser reload does not restart or persist it.
- **MAI Transcribe 2 / 2.5 diagnostics** require `media.http.enabled`, the transcription route and an Azure Speech Fast Transcription binding. A selected probe sends the [bundled synthetic female voice](../../src/assets/transcription-health-check.wav) (“Hello, this is a test.”, CMU Flite SLT, 2 seconds, 16 kHz mono PCM16) with the configured target model. No user recording, runtime synthesizer or external audio URL is used. A recognized nonempty transcript passes; empty speech warns; malformed responses fail. A disabled gate or unsupported adapter skips the online probe. Expand the row for details and the recognized text.
- The authenticated admin client posts `{"probe":false}` to `models/validate` under the admin API base, then `{"modelId":"…","revision":"…"}` to `models/validate/one` using the returned `diagnostics.revision`. A stale list returns `409 DIAGNOSTICS_STALE`; refresh before continuing. Older servers lacking `diagnostics.singleModel` are list-only in the new UI. **Do not omit `probe:false` when listing**: the legacy endpoint still defaults to live full-list checks, without the new audio probe.

## Usage statistics

- `usage` is collected from non-stream JSON responses and streaming SSE usage events; cached token fields from upstream are counted when present.
- In-memory counters are process-local and reset on restart. Durable history exists only when the PostgreSQL runtime store is active.
- Runtime model tables show four token metrics, a derived cache-read ratio, final estimated cost, and request-time billing-tier breakdowns. Confirmed model-only resets preserve global/key usage and quotas; see [statistics semantics (Chinese)](../configuration/feature-flags.zh-CN.md#持久化与访问治理).
- Statistics snapshots show capture time and partial/fallback status. At most two dedicated reader connections keep slow dashboards off the event-writer/admission queue; cold dashboard reads never mark live budgets hydrated. Request admission still performs strict recovery. Background writes/rollups can lag; **Sync Now** requests a flush. Event inserts take a shared PostgreSQL advisory lock that excludes an in-flight rollup batch, so instances sharing a schema cannot commit events behind the rollup cursor; upgrade every instance that shares the schema, because older writers do not take the lock. Events skipped by earlier versions are not backfilled. Unavailable storage shows process-local counters, never a sum of memory and database history.
- Usage filters are URL-backed, for example `/admin/usage?key=team-a&group=canonical`. Usage tabs show their selected content directly; the shared overview is expandable, filters stay visible, and target-model grouping stays within the Models tab. Charts and historical rollups appear under Trends.

**Runtime → Usage by canonical model and channel** groups recorded inference, not the current configuration. Expand a canonical model for channel subtotals and a channel for public alias, source deployment, actual model, route, usage source and pricing tier. A switch, upstream rename or tariff update does not move earlier traffic. For example, channels with 12,000/3,000 and 8,000/2,000 input/output tokens make one parent with 20,000/5,000. Do not add detail rows or cache tokens again. Known costs are subtotals by currency; missing prices, counts and unobserved cache writes are not zero.

`GET /admin/api/stats` adds `canonicalModels[].channels[].details`, with nullable IDs for missing evidence, and `canonicalFilters`. Existing `perModel` remains keyed by public ID. All-time database statistics use daily rollups; Key/time filters read retained events (`canonicalDetailRetentionDays`). Writers add nullable `channel_detail` and `channel_settlements` rollup columns without rebuilding old rows; GETs do not migrate the database. Pre-upgrade model rollups without matching detail remain under **Not recorded** without backfill. Model reset clears both model views, not global/Key totals. The memory channel table supports all-time per-Key counters and exact time filtering over the last 8,192 process-local inference events; `canonicalWindowTruncated` warns when earlier events in the selected window were evicted. Other memory counters remain cumulative. Storage fallback and process restarts do not imply that durable history was loaded.

## Logs and request lookup

- Admin logs are an in-memory ring buffer for recent troubleshooting, not long-term audit retention; restart clears them. It keeps `observability.logs.bufferSize` entries (default `100`, maximum `5000`) within `observability.logs.maxBufferBytes` (default 16 MiB).
- Log records are sanitized for common sensitive keys and large strings are truncated before entering the buffer.
- Filters cover levels (`warn`, `error`, optional `info`), keywords, and request ID, with copy-summary actions. The toolbar is always visible and advanced filters are collapsible.
- Log filters are URL-backed, for example `/admin/logs?key=team-a`. Key filtering only covers retained records with an unredacted recorded identity; it cannot recover redacted identities or evicted history.

`GET /admin/api/logs` accepts exact `canonicalModelId`, `channelId`, `sourceModelId` and `configRevision` filters on inference events or grouped requests. These fields come from the applied configuration selected for the request, including deferred streaming settlement. An authorization failure has no serving channel. Historical logs without these fields are not reclassified.

In **Request logs → Requests**, look up an exact, case-sensitive client, APIM, Azure, provider or response ID. `GET /admin/api/logs?view=requests&lookupId=...` returns matching requests with retained events and upstream attempts, including retries. Use the proxy-generated `traceId` to isolate one call when a client reuses an ID.

In request details, **Copy Foundry KQL** uses the selected attempt's `apim-request-id` to match `AzureDiagnostics.CorrelationId` in the workspace receiving [Foundry diagnostic logs](https://learn.microsoft.com/azure/foundry/how-to/diagnostic-logging). This requires no proxy DCE configuration. Only deployments exporting proxy logs through a DCE need to [upgrade their table and DCR to schema v3](../observability/log-analytics-dce.en.md#initialize-from-the-admin-ui).

For channel changes and failures, follow the [channel operations runbook](../observability/channel-operations.md).

## Latency diagnostics

The proxy emits `proxy.request_timing` only for requests carrying `x-debug-latency: 1`, so normal traffic produces no timing logs. `npm run test:latency` sends real streaming requests with that header; see the [test guide](../../test/README.md) for its variables.

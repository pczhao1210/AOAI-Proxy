# Runtime settings

[English](runtime-settings.en.md) | [简体中文](runtime-settings.zh-CN.md) | [Docs index](../README.md)

Setting defaults and reload/restart requirements are listed in the [feature flag and configuration guide (Chinese)](feature-flags.zh-CN.md). Persistence settings are covered in [persistence and configuration history](persistence.en.md).

## Distribution profiles

`nextgen` and `minimum` are runtime scope profiles on the same source and container image, selected with `distribution.profile` or `AOAI_PROXY_PROFILE`. The default is `nextgen`.

- Both profiles keep Chat Completions, Responses, Messages, the complete $3 \times 3$ native/conversion matrix, protocol-native utility endpoints, images, routing, authentication, SSE, retries, and cancellation.
- Both profiles include the bundled Model Catalog, in-memory lookup, and remote atomic catalog updates, so model facts can be maintained without rebuilding the image.
- `minimum` disables budgets, the PostgreSQL runtime event store, Log Analytics ingestion/initialization, and database diagnostic APIs. Model Catalog and basic in-memory administration remain available.
- Profile limits apply only to the runtime clone. Persisted nextgen settings are retained, so switching back from `minimum` restores them.
- `/admin/api/runtime` exposes the effective profile and capability manifest. `/version` exposes the profile in `X-AOAI-Proxy-Profile` without changing its JSON contract.

New media transports are disabled by default in both profiles. WebRTC media/data channels go directly to the provider; call ownership is in-process and requires a single instance or affinity. Client-secret export is a separate administrator opt-in. Complete observed media usage with supported rates is priced and recorded; missing usage/rates or incomplete sessions retain unknown/partial totals, not zero. See [media pricing](../../pricing/README.md#media-usage-pricing) for units, provider isolation and persistence limits. Post-hoc accounting is not a hard cap: TPM/budget-constrained keys remain rejected before upstream work. Local acceptance does not establish live provider, browser audio, billing or deployment acceptance.

## Environment variables

- `CONFIG_PATH`: local cached config path, default `./config/config.json`
- `BODY_LIMIT`: process-wide Fastify request-body hard ceiling in bytes, default `52428800`; read at startup and requires a restart to change
- `SERVER_BODY_LIMIT`: legacy alias for `BODY_LIMIT`, used when `BODY_LIMIT` is absent or not a positive integer
- `CADDY_BIN`: optional Caddy binary path override
- `SHUTDOWN_TIMEOUT_MS`: optional graceful-shutdown deadline override; otherwise `server.gracefulShutdownMs` is used
- `ADMIN_LOG_BUFFER_SIZE`: initial in-memory log buffer size only; once configuration loads, `observability.logs.bufferSize` applies (default `100`, maximum `5000`)
- `PRICING_DIR`: optional pricing library directory override. By default the app reads from `/app/data/pricing` when synced files exist, otherwise it falls back to the bundled `pricing/` directory inside the image.
- `AOAI_PROXY_PROFILE`: runtime scope profile, either `nextgen` (default) or `minimum`
- `AOAI_PROXY_ADMIN_USERNAME`: admin Basic Auth username, defaulting to the configured username
- `AOAI_PROXY_ADMIN_PASSWORD`: admin Basic Auth password; setting it also enables admin authentication unless explicitly disabled
- `AOAI_PROXY_API_KEY`: replaces the configured default client API key
- `AOAI_PROXY_UPSTREAM_API_KEY`: overrides `auth.apiKey` for upstream API-key authentication
- `AOAI_PROXY_CADDY_ENABLED`, `AOAI_PROXY_CADDY_DOMAIN`, `AOAI_PROXY_CADDY_EMAIL`: Caddy HTTPS overrides
- `AOAI_PROXY_TRUST_PROXY`: trust proxy-appended forwarding headers; enable only when Node is reachable exclusively through the trusted reverse proxy
- `ALLOW_INSECURE_PUBLIC_ADMIN`: explicit opt-out from non-loopback credential checks; avoid in production

Persistence selection (`PERSISTENCE_MODE`, `CONFIG_DB_CONNECTION_STRING`) is described in [persistence](persistence.en.md#persistence-selection), and pricing sync variables in the [Model Catalog guide](model-catalog.en.md#pricing-sync).

### Request and response size limits

The effective limit for a public proxy request is the smaller of `BODY_LIMIT` and `proxy.guards.maxRequestBodyBytes`. The process limit applies to every parsed request, including admin APIs, and is fixed when Fastify starts. The config guard applies to public proxy routes, can be changed through config reload or the admin API without a restart, and counts the raw request stream before JSON normalization, including chunked bodies. Both values must be positive integers. `proxy.guards.maxResponseBodyBytes` bounds buffered upstream JSON responses; streaming SSE is instead bounded by per-event buffering and stream timeout policies, not by a total response-byte limit.

### Optional upstream pool overrides

Config file values under `server.upstream.pool` are primary. These environment variables can still override them when needed:

- `UPSTREAM_MAX_CONNECTIONS`
- `UPSTREAM_KEEPALIVE_TIMEOUT_MS`
- `UPSTREAM_KEEPALIVE_MAX_TIMEOUT_MS`
- `UPSTREAM_HEADERS_TIMEOUT_MS`
- `UPSTREAM_BODY_TIMEOUT_MS`
- `UPSTREAM_PIPELINING`

## Upstream auth modes

### `servicePrincipal`

- Default mode
- Uses a client secret when `tenantId`, `clientId`, and `clientSecret` are provided
- Otherwise falls back to `DefaultAzureCredential`, including managed identity when available
- Requires `auth.scope`

### `apiKey`

- Sends requests to Azure AI Foundry / Azure OpenAI with the `api-key` header
- Requires `auth.apiKey`
- Does not acquire AAD tokens or use `auth.scope`

Each upstream can override the global mode with `upstreams[].auth`; see [getting started](../guides/getting-started.en.md).

## Timeout model

The proxy uses a conservative long-response baseline suited to tool-calling and MCP-style workflows.

```json
{
  "server": {
    "gracefulShutdownMs": 30000,
    "caddy": {
      "transport": {
        "dialTimeoutMs": 5000,
        "responseHeaderTimeoutMs": 1260000,
        "keepAliveTimeoutMs": 120000
      }
    }
  },
  "proxy": {
    "timeouts": {
      "connectMs": 10000,
      "requestMs": 900000,
      "firstByteMs": 300000,
      "idleMs": 300000,
      "maxStreamDurationMs": 3600000
    },
    "retries": {
      "maxRetries": 0,
      "baseDelayMs": 800,
      "maxDelayMs": 8000
    },
    "httpClient": {
      "connections": 32,
      "keepAliveTimeoutMs": 60000,
      "keepAliveMaxTimeoutMs": 300000,
      "headersTimeoutMs": 330000,
      "bodyTimeoutMs": 0,
      "pipelining": 1
    }
  },
  "access": {
    "rateLimits": {
      "windowSeconds": 60,
      "defaultRpm": 60,
      "defaultTpm": 0,
      "defaultConcurrency": 8
    }
  }
}
```

Guidance:

- `connectMs` limits upstream TCP/TLS connection establishment; Caddy `dialTimeoutMs` covers only the local Caddy-to-Node hop.
- `firstByteMs` bounds upstream response headers and the initial stream chunk. `headersTimeoutMs` includes a small margin above it.
- `requestMs` bounds reading/parsing a non-stream response body after upstream headers arrive. `idleMs` bounds the gap between streaming chunks.
- `bodyTimeoutMs` is `0` so Undici does not preempt the proxy's route-aware request and idle timers.
- Caddy waits for Node to produce downstream headers. Its `responseHeaderTimeoutMs` covers `firstByteMs + requestMs` plus margin.
- `maxStreamDurationMs` is a hard one-hour ceiling. Set it to `0` only when deliberately allowing unbounded streams.
- Keep `maxRetries` at `0` for tool-calling or other potentially side-effecting requests; a positive value can replay a request before output starts.
- Per-key rate-limit values of `0` inherit `access.rateLimits` defaults. A global value of `0` means unlimited for that dimension.

## Caddy TLS

Use the admin page to configure domain, email, upstream, and transport timeouts. Saving config regenerates the Caddyfile and attempts a hot reload.

When Caddy is already enabled and the container restarts, the app treats the early boot period as `starting` instead of an error and retries the local `caddy reload` probe in the background until the Caddy process is ready.

If active health checks are enabled and `/healthz` is API-key protected, add a health header in Caddy or disable `health_uri` to avoid false 401/503 failures.

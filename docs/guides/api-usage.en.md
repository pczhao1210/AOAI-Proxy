# API usage and protocol routing

[English](api-usage.en.md) | [简体中文](api-usage.zh-CN.md) | [Docs index](../README.md)

The canonical protocol contract is [protocol support (Chinese)](../protocols/protocol-support.md).

## Endpoints and authentication

- `/v1/chat/completions`, `/v1/responses`, `/v1/responses/compact`, `/v1/messages`, `/v1/messages/count_tokens`, `/v1/images/generations`, `/v1/models`
- Opt-in HTTP audio/image edits, native MAI Speech, Realtime WebSocket, and WebRTC setup/control; MAI Image and Thinking use dedicated Foundry routes. See [media protocol contracts](../protocols/protocol-support.md#25-mai音频与实时传输) and [media switches and limits](../configuration/feature-flags.zh-CN.md#音频与实时连接限额).
- Clients authenticate with `Authorization: Bearer` or `x-api-key`. The proxy authenticates upstream with AAD tokens or protocol-appropriate `api-key` / `x-api-key` headers ([auth modes](../configuration/runtime-settings.en.md#upstream-auth-modes)).

## curl examples

Replace the key and model IDs with your own.

List models:

```bash
curl -sS http://127.0.0.1:3000/v1/models \
  -H "authorization: Bearer $AOAI_PROXY_API_KEY" | jq .
```

Chat request:

```bash
curl -sS http://127.0.0.1:3000/v1/chat/completions \
  -H 'content-type: application/json' \
  -H "authorization: Bearer $AOAI_PROXY_API_KEY" \
  -d '{"model":"gpt-5-mini","messages":[{"role":"user","content":"ping"}]}' | jq .
```

Anthropic Messages request:

```bash
curl -sS http://127.0.0.1:3000/v1/messages \
  -H 'content-type: application/json' \
  -H 'anthropic-version: 2023-06-01' \
  -H "x-api-key: $AOAI_PROXY_API_KEY" \
  -d '{"model":"claude-sonnet-4-6","max_tokens":256,"messages":[{"role":"user","content":"ping"}]}' | jq .
```

## Protocol routing

The selected model route determines the upstream protocol. Matching protocol pairs use near-passthrough; mismatched pairs use explicit request, JSON response, and SSE conversion.

| Client protocol | Chat backend | Responses backend | Messages backend |
| --- | --- | --- | --- |
| Chat Completions | near-passthrough | convert | convert |
| Responses | convert | near-passthrough | convert |
| Anthropic Messages | convert | convert | near-passthrough |

Near-passthrough is semantic rather than byte-for-byte. The proxy still maps the model ID, applies request policy and media handling, replaces authentication headers, observes usage, and enforces stream timeouts. Native Responses preserves Responses items and events. Native Messages preserves ordered Anthropic blocks and SSE events, including tool use/results and thinking signatures present in the body.

Cross-protocol conversion covers text, input images, function tools, tool calls/results, token limits, stop reasons, usage, and streaming lifecycle events. Responses `reasoning.encrypted_content` is mapped to Anthropic thinking signatures in both directions, including streaming continuations. Protocol-unrepresentable core state is always rejected; other non-core fields without a safe equivalent follow the configured strict or best-effort loss policy.

`compatibility.protocolShim.rejectLossyRequests` and `rejectLossyResponses` both default to `false`. Best-effort conversions emit `proxy.protocol_shim_lossy_conversion` with the phase, field path, source/target protocols, and loss reason. Enable either strict switch only when rejecting a non-lossless conversion is preferable to continuing. The response switch applies to both JSON and SSE responses.

```json
{
  "compatibility": {
    "protocolShim": {
      "rejectLossyRequests": false,
      "rejectLossyResponses": false
    }
  }
}
```

Upstream errors use the proxy's normalized error envelope by default. Set `upstreams[].errorPolicy.nativePassthrough` or a route profile's `nativeErrorPassthrough` to `true` only when a native protocol client needs provider-specific error bodies. This opt-in is limited to native routes and preserves safe response metadata such as `Content-Type`, `Retry-After`, and the proxy request ID; protocol shims and network failures remain normalized.

Config normalization upgrades version 2 files to version 3. For GPT-5.6 Luna, Sol, and Terra only, the exact legacy template route `{ "*": "responses" }` is removed during that upgrade so Chat and Responses requests use their native interfaces. Other version 3 route overrides are preserved only when their targets remain allowed by the matched Catalog definition.

### Claude on Microsoft Foundry

Configure the upstream route as `messages: "/anthropic/v1/messages"`. The proxy automatically switches an Azure OpenAI resource host to `*.services.ai.azure.com`, injects `anthropic-version: 2023-06-01` when absent, uses `x-api-key` for key authentication, and uses the `https://ai.azure.com/.default` scope for AAD authentication.

Set `models[].hostingMode` to `azure` or `anthropic` when the matched Claude pricing template offers both hosting modes. This records the deployment infrastructure for region, data-handling, and capability metadata; it is not evidence of Responses support. The currently documented Azure-hosted and Anthropic-hosted Claude deployments both use Messages. Incoming Responses `reasoning.effort` is therefore converted to `output_config.effort` with `thinking.type="adaptive"`. A route override may select only an interface or transport target allowed by that hosting-resolved Catalog descriptor.

## Streaming, errors, and cancellation

Streaming input accepts LF or CRLF SSE framing, multiple `data:` fields, and a terminal event without a trailing newline. A stream completes only after the source protocol supplies matching terminal evidence: Chat `[DONE]` or a final `finish_reason` at EOF, Responses `response.completed` or `response.incomplete`, and Anthropic `message_stop`. Responses `response.failed` and provider error events are terminal failures. The Responses rule is invariant and is not weakened when the Codex catalog is disabled. Premature EOF is reported as `UPSTREAM_INCOMPLETE_STREAM` and is never turned into a successful target terminator.

Parallel tool calls retain their indexes and stable call IDs across protocol conversion. Consecutive Responses function calls become one Chat assistant tool-call turn, argument deltas are buffered until the tool identity is known, and tool controls are omitted when no valid tools remain. HTTP 200 payloads that carry a provider-level failed status remain failures rather than empty successful completions.

Client cancellation propagates through upstream header waits, retry backoff, streaming reads, and non-stream response-body reads. Non-success error bodies are bounded and cancellation-aware, so a disconnected client does not leave an upstream request or retry loop running.

## Foundry v1 notes

- Data plane path is `/openai/v1/*`
- `api-version` is optional; default behavior is v1
- Request `model` must be the deployment identifier

### Modern model compatibility

For models with the compiled `reasoning` capability, plus requests that explicitly carry protocol reasoning fields, the proxy applies a small set of request normalizations before forwarding to Foundry:

- `max_tokens` is upgraded to `max_completion_tokens` for reasoning `chat/completions` requests
- `top_logprobs` implies `logprobs: true` when the client omits it
- `reasoning_effort` and `reasoning.effort` are normalized to lowercase; model-specific aliases such as `xhigh` to `max` come from the Model Catalog, and unknown levels are left for the upstream to judge
- `serviceTier` is normalized to `service_tier`; `service_tier`, `verbosity`, and `top_k` are preserved by default instead of being guessed from the model name
- Providers that reject optional fields can list them in `upstreams[].requestPolicy.blockedParams`; set `dropUnsupportedParams: true` to remove them, or leave it false to reject the request explicitly
- `web_search_preview` tool spellings are normalized to `web_search`; the upstream decides support unless an explicit request policy blocks the field

The proxy keeps `stream_options` on compatible native routes (`chat/completions` and `responses`) and strips it for other routes where Foundry v1 may reject it. When Chat is converted to Responses or Messages, it consumes `stream_options.include_usage` and emits the requested Chat usage chunk before `[DONE]`; unknown stream options follow the protocol-shim loss policy.

## Model route overrides

Use `models[].routes` when the client-facing route and backend-supported route differ; upstream URL paths are mapped with `upstreams[].routes`.

The model must first bind to a [Catalog definition](../configuration/model-catalog.en.md). Source keys are `"*"` or Catalog interface names, and target values are limited to that model's hosting-resolved interfaces plus explicit Catalog transport targets. Direct paths and administrator-invented aliases are invalid; configure their concrete URL templates under `upstreams[].routes`.

```json
{
  "models": [
    {
      "id": "my-public-model",
      "upstream": "foundry",
      "targetModel": "my-deployment",
      "pricingRef": "gpt-5.6-luna",
      "routes": {
        "chat/completions": "responses"
      }
    }
  ]
}
```

Route a Claude deployment to its native Messages backend:

```json
{
  "models": [
    {
      "id": "claude-sonnet-4-6",
      "upstream": "foundry",
      "targetModel": "claude-sonnet-4-6",
      "clientCompatibility": {
        "claudeCode": true
      },
      "routes": {
        "*": "messages"
      }
    }
  ]
}
```

### Microsoft Model Router

The bundled `model-router` Catalog definition supports native Chat Completions and native Responses. Existing persisted model entries are not rewritten by a Catalog update. Remove any legacy wildcard such as `"*": "chat/completions"`; otherwise Responses requests will still be forced through the Chat shim.

For the complete Chat/Responses/Messages matrix, keep only the explicit Messages fallback:

```json
{
  "id": "model-router",
  "upstream": "foundry",
  "targetModel": "model-router",
  "pricingRef": "model-router",
  "routes": {
    "messages": "chat/completions"
  }
}
```

If Messages is not exposed, `"routes": {}` is sufficient for native Chat and Responses. The selected upstream must define both `chat/completions` and `responses` paths. Saving through the admin UI applies the change immediately. After editing the active `CONFIG_PATH` file directly, use the admin Reload action or restart the process. Container deployments default to `/app/data/config.json`; an existing persistent file is intentionally not replaced from the image default during startup.

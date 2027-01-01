# Claude Code and Codex

[English](clients.en.md) | [简体中文](clients.zh-CN.md) | [Docs index](../README.md)

Eligibility requirements are detailed in [Claude Code / Codex requirements (Chinese)](../development/claude-code-codex-requirements.md).

## Harness administration

The admin **Harness** tab manages Claude Code and Codex catalog membership without changing protocol routing. Its **Select models** dialog is a multi-select: current members appear checked, the status filter offers All models / Selectable - native protocol (default) / Selectable - needs conversion / Not selectable, and the dialog is searchable, with blocking reasons (non-text models such as image, video, speech/TTS, transcription/ASR, realtime and embedding models are always Not selectable, for both clients), and links to the relevant settings. Confirming applies all additions and removals together. Eligibility is static configuration validation, not a live connectivity or CLI compatibility test. Failed, loading or obsolete previews cannot authorize additions.

A model whose Model Catalog card has no native `responses` (Codex) or `messages` (Claude Code) interface, such as DeepSeek V4.1 Flash, can still be used when its upstream has that route configured: switching the member to native enables a Harness-owned native route override (`models[].clientNativeRoute.codex` / `.claudeCode`). While the model is a member, that route key resolves natively, ahead of `models[].routes` and the card's interface list; removing the model deletes the flag and the configured routes apply again. To connect such a model to Codex natively, add a `responses` route to its upstream (for example `/openai/v1/responses`), select the model in the Codex section (it is listed under **Selectable - needs conversion**, because an upstream route alone is not evidence that the provider supports it), click **Switch to native route** on the member card and save. The override is listed under **Selectable - native protocol** only when conversion is unavailable. The override applies to every caller of that public route for the model, and `models[].routes`, `upstreams[].routes` and the card are never rewritten. The admin form does not edit `upstreams[].routes`; add the route in the **Advanced JSON** tab. Connectivity with the real provider is not verified by the static check.

Native routing is preferred and recommended. When the upstream has no native endpoint (for example DeepSeek has no `/responses`), the model is listed under **Selectable - needs conversion**: selecting it writes `models[].clientConversion.<client>`, and `responses` / `messages` requests are converted by the protocol shim to the final route's protocol (for example Chat). Conversion keeps the shim's existing limits: Codex does not forward `prompt_cache_key`, `include`, `reasoning.summary`, `previous_response_id` or `custom` / `web_search` tools; Claude Code does not forward `thinking`, `metadata` or `cache_control`; `responses/compact` and `messages/count_tokens` are unavailable; dropped fields log `proxy.protocol_shim_lossy_conversion`. The category is unavailable while `compatibility.protocolShim.rejectLossyRequests` is enabled (reason `CONVERSION_BLOCKED_BY_POLICY`), and a converted member can be switched to the native route override once the upstream declares the route. The two categories follow configuration evidence: **native protocol** means the configured route already resolves to the client's protocol (Model Catalog interface or an active override), **needs conversion** means it does not but conversion is possible. Removing the model deletes the flag.

Draft additions/removals, saved members and the active publication state are shown separately. Use the normal **Review & Save** workflow; closing a catalog retains its members. Actual model visibility still depends on the caller's API key permissions. The diagnostics link checks the active configuration through the existing operations page, not the unsaved draft.

Each client has a connection guide: explicitly enter the public proxy root or `/v1` address, choose a selected eligible model, and copy the Bash/Zsh or Codex TOML template. Templates use a credential placeholder, never retrieve keys or make upstream calls, and should be merged rather than overwrite existing client settings.

Selected Codex models also expose draft/active catalog JSON and metadata sources. The advanced fields edit existing `models[].codex` overrides for context window, supported/default reasoning efforts, priority, description and base instructions. Blank fields inherit existing behavior; clearing displayed overrides preserves other fields. Comma-separated effort edits apply on blur. Default priority is the index after consumer filtering, so it may differ for restricted API keys. These controls change discovery metadata, not provider capability or request policy.

## Claude Code

The model endpoint negotiates Anthropic's model-list shape when the request contains `Anthropic-Version`, uses `format=anthropic` / `format=messages`, or has a Claude/Anthropic user agent. When the Claude Code catalog is enabled, a Claude Code User-Agent or `format=claude-code` returns only models explicitly selected in the Harness settings that resolve to native Messages; generic Anthropic SDK discovery retains the broader accessible model list. An explicit `format` takes precedence over User-Agent. Requests for a disabled client catalog return `ClientCatalogDisabled` instead of falling back to another format. Claude Code gateway model discovery can therefore be enabled:

```bash
export ANTHROPIC_BASE_URL="https://proxy.example.com"
export ANTHROPIC_AUTH_TOKEN="your-proxy-api-key"
export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1
claude
```

`compatibility.claudeCode.enabled` defaults to `true` and controls only publication of the Claude Code catalog. Messages header behavior is configured independently: `compatibility.anthropic.forwardSdkMetadataHeaders` safely forwards Claude/Anthropic and Stainless metadata prefixes while client credentials remain blocked, and `compatibility.anthropic.unknownBetaPolicy` controls whether direct Anthropic upstreams preserve unknown `anthropic-beta` values. Azure/Foundry upstreams use the reviewed allowlist; filtered values are recorded under `proxy.anthropic_betas_filtered`.

Select each production Claude Code model in the admin Harness tab and keep it on native Messages. Config load/save rejects a selected model whenever it is disabled, its upstream or public Messages route is disabled, or it no longer resolves to native Messages, even when catalog publication is disabled:

```json
{
  "clientCompatibility": { "claudeCode": true },
  "routes": { "*": "messages" }
}
```

Model IDs must be unique. This prevents discovery metadata and runtime routing from resolving the same public ID to different model entries.

### Anthropic compatibility policies

Under `compatibility.anthropic`:

- `unknownBetaPolicy`: the default `allow-direct-anthropic` passes unknown betas only to direct Anthropic upstreams and applies the allowlist elsewhere; `allowlist` always applies it; `passthrough` forwards everything. The legacy `betaAllowlistEnabled: false` migrates to `passthrough`. The default allowlist includes fine-grained tool streaming, interleaved thinking, and context management.
- `normalizeManualThinkingToolChoice`: changes forced `any` / named-tool choice to `auto` only for manual `thinking.type="enabled"`; adaptive thinking is unchanged.
- `sanitizeCacheControl`: retains valid ephemeral cache controls and the Foundry-supported `5m` / `1h` TTL values while removing unsupported fields or placements.
- `validateThinkingByModel`: the Model Catalog supplies Claude thinking types, defaults and aliases, with passthrough by default; add deployment-specific strict lists under `thinkingTypesByModel`. Thinking values not covered by an explicit strict policy pass through.
- `effortLevelsByModel`: an explicit strict administrator override. When unset, the Model Catalog normalizes without local rejection; when set, unsupported levels fail before the upstream call.

These settings are request compatibility controls, not protocol selectors. A protocol change requires the matched Catalog definition and hosting mode to declare the target interface; compatibility switches cannot bypass that boundary.

## Codex

`compatibility.codex.enabled` also defaults to `true` and controls only publication of the Codex catalog. A `/v1/models` request using `format=codex`, carrying Codex's `client_version` query parameter, or coming from a Codex User-Agent receives Codex's `{ "models": [...] }` catalog rather than the standard OpenAI list. User-Agent detection is case-insensitive and based on normalized client keywords, so it does not depend on an exact header string, separator style, or client version. Explicit `format` takes precedence over the other signals. The catalog includes only models selected in the Harness settings that resolve natively to Responses and are text-generation models:

```json
{
  "clientCompatibility": { "codex": true },
  "routes": {},
  "codex": {
    "supportedReasoningEfforts": ["low", "medium", "high"],
    "baseInstructions": "You are a coding agent working in the user's current workspace."
  }
}
```

Codex context metadata resolves in this order: `models[].codex.contextWindow`, `models[].contextWindow`, the matched Model Catalog `contextWindow`, `maxInputTokens` when no total is known, then the legacy `128000` fallback. Models with configured or catalog token-limit metadata publish the complete context window, including input and output capacity, as both the current and maximum window with a 100 percent effective window. Set `models[].codex.contextWindow` only when a deployment-specific limit must replace the catalog value; values must be positive safe integers. Models without any configured or catalog limit retain the historical 128,000-token, 95-percent fallback.

Codex `0.153.2` requests `<base_url>/models?client_version=0.153.2` and requires each model entry to contain an instruction source. The proxy emits a concise default `base_instructions`; set `models[].codex.baseInstructions` to replace it with deployment-specific instructions. The query parameter selects only the response representation and never bypasses model access or Harness eligibility.

Configure Codex with a custom provider whose `base_url` ends in `/v1`, `wire_api = "responses"`, and `supports_websockets = false`. Marked Codex models are rejected by config validation if their Responses entry resolves through Chat or Messages conversion (unless the model carries the `clientConversion.codex` acknowledgement described above). Dual-protocol models should leave the wildcard route empty so non-Codex Chat clients retain native Chat Completions.

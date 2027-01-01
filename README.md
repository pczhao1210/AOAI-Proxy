# AOAI Foundry Proxy

> OpenAI- and Anthropic-compatible reverse proxy for Azure AI Foundry / Azure OpenAI with SSE streaming, a web admin console, configurable Caddy TLS, and deployment-selectable persistence.

[English](README.md) | [简体中文](docs/README.zh-CN.md) | [Documentation index](docs/README.md)

## Introduction

AOAI Foundry Proxy gives clients one API endpoint and their own proxy keys, and forwards requests to your Foundry / Azure OpenAI deployments with public model names mapped to upstream targets. Upstream credentials stay on the server.

## Features

- `chat/completions`, `responses` (including `responses/compact`), `messages` (including `messages/count_tokens`), `images/generations`, and `models`
- Proxy API keys (`Authorization: Bearer` or `x-api-key`) inbound; AAD tokens or `api-key` / `x-api-key` upstream
- Native passthrough when protocols match; best-effort cross-protocol shims with structured loss warnings, plus strict rejection switches
- Admin console for channels, exposed models, key access, usage and cost statistics, logs, and latency diagnostics
- Model Catalog with pricing, capability and route metadata, updatable without rebuilding the image
- Claude Code and Codex support
- Opt-in HTTP audio/image edits, Realtime WebSocket, and WebRTC (disabled by default)
- File, database, or combined persistence; optional Log Analytics export

## Screenshots

The admin console with the sample configuration.

![Channels page](docs/assets/screenshots/channels.png)

*Channels: upstream connections configured in the proxy.*

![Exposed models page](docs/assets/screenshots/exposed-models.png)

*Exposed models: the public model names offered to clients.*

## Documentation

| Task | Guide |
| --- | --- |
| Run locally | [Getting started](docs/guides/getting-started.en.md) |
| Call the API | [API usage and protocol routing](docs/guides/api-usage.en.md) |
| Connect coding tools | [Claude Code and Codex](docs/guides/clients.en.md) |
| Manage the proxy | [Admin console](docs/guides/admin-console.en.md) |
| Configure | [Runtime settings](docs/configuration/runtime-settings.en.md), [persistence](docs/configuration/persistence.en.md), [Model Catalog and pricing](docs/configuration/model-catalog.en.md) |
| Deploy | [Azure](docs/deployment/azure.en.md), [Docker](docs/deployment/docker.en.md), [ACI persistence](docs/deployment/aci-persistence.en.md) |
| Observe | [Log Analytics](docs/observability/log-analytics-dce.en.md), [channel operations](docs/observability/channel-operations.md) |
| Reference | [Protocol support (中文)](docs/protocols/protocol-support.md), [model cards](pricing/README.md), [tests](test/README.md) |

The [documentation index](docs/README.md) lists everything, including contributor material.

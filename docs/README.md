# Documentation index

[Project overview](../README.md) | [中文概览](README.zh-CN.md) | [中文文档索引](index.zh-CN.md)

## Get started

- [Getting started (local run)](guides/getting-started.en.md)
- [Admin console](guides/admin-console.en.md)

## Call the API and connect clients

- [API usage and protocol routing](guides/api-usage.en.md)
- [Claude Code and Codex](guides/clients.en.md)

## Configure

- [Runtime settings](configuration/runtime-settings.en.md): profiles, environment variables, upstream auth, timeouts, Caddy TLS
- [Persistence and configuration history](configuration/persistence.en.md)
- [Model Catalog, pricing sync, and billing](configuration/model-catalog.en.md)
- [Feature flag and boolean switch catalog (中文)](configuration/feature-flags.zh-CN.md)

## Deploy

- [Azure deployment](deployment/azure.en.md)
- [Azure Managed Application package](../infra/azure_deployment_with_UI/README.md)
- [Docker](deployment/docker.en.md)
- [ACI persistence](deployment/aci-persistence.en.md)
- Templates: [Bicep](../infra/main.bicep), [ARM](../infra/azuredeploy.json), [portal UI definition](../infra/createUiDefinition.json), [managed app template](../infra/azure_deployment_with_UI/mainTemplate.json), [managed app UI definition](../infra/azure_deployment_with_UI/createUiDefinition.json)
- Parameters: [dev](../infra/parameters/dev.json), [prod](../infra/parameters/prod.json)

## Operate and observe

- [Log Analytics through DCE](observability/log-analytics-dce.en.md)
- [Channel operation history, correlation, and alerts](observability/channel-operations.md)

## Reference contracts

- [Protocol support: Chat / Responses / Messages matrix (中文)](protocols/protocol-support.md), including [MAI, audio, and Realtime/WebRTC](protocols/protocol-support.md#25-mai音频与实时传输)
- [Model card and pricing guide](../pricing/README.md)

## Contributors only

- [Repository maintenance](development/repository-maintenance.en.md)
- [Git workflow (中文)](development/git-workflow.zh-CN.md)
- [Test guide](../test/README.md)
- [Project guidelines](../AGENTS.md)

Development records are not user documentation and may describe work that is planned, paused, or superseded.

- Requirements: [Claude Code / Codex](development/claude-code-codex-requirements.md)
- Plans and implementation status: [admin UI](development/admin-ui-enhancement-plan.zh-CN.md), [Harness administration](development/harness-admin-optimization-plan.zh-CN.md), [GitHub Copilot channels](development/github-copilot-channel-plan.zh-CN.md), [MAI, voice, and Realtime](development/mai-voice-realtime-plan.md), [optimization](development/optimization-plan.md)
- Designs: [Copilot credential store](development/copilot-credential-store.md), [configuration encryption (paused)](development/encryption-design.zh-CN.md)
- Baselines: [image optimization](development/image-optimization-baseline.md)

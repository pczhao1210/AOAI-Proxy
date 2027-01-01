# 文档索引

[中文概览](README.zh-CN.md) | [Project overview](../README.md) | [English documentation index](README.md)

## 快速开始

- [快速开始（本地运行）](guides/getting-started.zh-CN.md)
- [管理后台](guides/admin-console.zh-CN.md)

## 调用 API 与接入客户端

- [API 使用与协议路由](guides/api-usage.zh-CN.md)
- [Claude Code 与 Codex](guides/clients.zh-CN.md)

## 配置

- [运行配置](configuration/runtime-settings.zh-CN.md)：Profile、环境变量、上游认证、超时、Caddy TLS
- [持久化与配置历史](configuration/persistence.zh-CN.md)
- [Model Catalog、价格同步与计费](configuration/model-catalog.zh-CN.md)
- [Feature Flag 与布尔开关目录](configuration/feature-flags.zh-CN.md)

## 部署

- [Azure 部署](deployment/azure.zh-CN.md)
- [Azure 托管应用程序包](../infra/azure_deployment_with_UI/README.zh-CN.md)
- [Docker](deployment/docker.zh-CN.md)
- [ACI 持久化](deployment/aci-persistence.zh-CN.md)
- 模板：[Bicep](../infra/main.bicep)、[ARM](../infra/azuredeploy.json)、[门户 UI 定义](../infra/createUiDefinition.json)、[托管应用模板](../infra/azure_deployment_with_UI/mainTemplate.json)、[托管应用 UI 定义](../infra/azure_deployment_with_UI/createUiDefinition.json)
- 参数：[dev](../infra/parameters/dev.json)、[prod](../infra/parameters/prod.json)

## 运维与观测

- [通过 DCE 写入 Log Analytics](observability/log-analytics-dce.zh-CN.md)
- [渠道操作历史、关联与告警（English）](observability/channel-operations.md)

## 参考契约

- [协议支持：Chat / Responses / Messages 矩阵](protocols/protocol-support.md)，含 [MAI、音频与 Realtime/WebRTC](protocols/protocol-support.md#25-mai音频与实时传输)
- [模型卡与价格指南（English）](../pricing/README.md)

## 仅面向贡献者

- [仓库维护](development/repository-maintenance.zh-CN.md)
- [Git 协作指南](development/git-workflow.zh-CN.md)
- [测试指南（English）](../test/README.md)
- [项目约定（English）](../AGENTS.md)

开发记录不是用户文档，内容可能是计划中、已暂停或已被取代的工作。

- 需求：[Claude Code / Codex（English）](development/claude-code-codex-requirements.md)
- 计划与实施状态：[管理后台 UI](development/admin-ui-enhancement-plan.zh-CN.md)、[Harness 管理](development/harness-admin-optimization-plan.zh-CN.md)、[GitHub Copilot 渠道](development/github-copilot-channel-plan.zh-CN.md)、[MAI、语音与 Realtime](development/mai-voice-realtime-plan.md)、[优化计划](development/optimization-plan.md)
- 设计：[Copilot 凭据存储](development/copilot-credential-store.md)、[配置加密（暂停）](development/encryption-design.zh-CN.md)
- 基线：[镜像优化](development/image-optimization-baseline.md)

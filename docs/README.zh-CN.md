# AOAI Foundry Proxy

> 面向 Azure AI Foundry / Azure OpenAI 的 OpenAI 与 Anthropic 兼容反向代理，支持 SSE 流式、Web 管理后台、可配置的 Caddy TLS 以及部署时可选的持久化方式。

[English](../README.md) | [简体中文](README.zh-CN.md) | [文档索引](index.zh-CN.md)

## 项目简介

AOAI Foundry Proxy 为客户端提供统一的 API 端点和独立的代理 key，将对外模型名映射到上游目标后转发给你的 Foundry / Azure OpenAI 部署。上游凭据只保存在服务端。

## 功能特性

- `chat/completions`、`responses`（含 `responses/compact`）、`messages`（含 `messages/count_tokens`）、`images/generations` 和 `models`
- 入站使用代理 API key（`Authorization: Bearer` 或 `x-api-key`）；上游使用 AAD token 或 `api-key` / `x-api-key`
- 协议一致时原生透传；跨协议默认尽力转换（best-effort）并记录结构化有损告警，另提供严格拒绝开关
- 管理后台支持渠道、对外模型、Key 授权、用量与费用统计、日志和延迟诊断
- Model Catalog 提供价格、能力与路由元数据，更新无需重建镜像
- 支持 Claude Code 与 Codex
- HTTP 音频/图像编辑、Realtime WebSocket 与 WebRTC 需显式开启（默认关闭）
- 文件、数据库或组合持久化；可选导出到 Log Analytics

## 界面截图

使用示例配置的管理后台。

![渠道页面](assets/screenshots/channels.png)

*渠道：代理中配置的上游连接。*

![对外模型页面](assets/screenshots/exposed-models.png)

*对外模型：向客户端提供的公开模型名。*

## 文档导航

| 任务 | 指南 |
| --- | --- |
| 本地运行 | [快速开始](guides/getting-started.zh-CN.md) |
| 调用 API | [API 使用与协议路由](guides/api-usage.zh-CN.md) |
| 接入编码工具 | [Claude Code 与 Codex](guides/clients.zh-CN.md) |
| 管理代理 | [管理后台](guides/admin-console.zh-CN.md) |
| 配置 | [运行配置](configuration/runtime-settings.zh-CN.md)、[持久化](configuration/persistence.zh-CN.md)、[Model Catalog 与价格](configuration/model-catalog.zh-CN.md) |
| 部署 | [Azure](deployment/azure.zh-CN.md)、[Docker](deployment/docker.zh-CN.md)、[ACI 持久化](deployment/aci-persistence.zh-CN.md) |
| 观测 | [Log Analytics](observability/log-analytics-dce.zh-CN.md)、[渠道运维（English）](observability/channel-operations.md) |
| 参考 | [协议支持](protocols/protocol-support.md)、[模型卡（English）](../pricing/README.md)、[测试（English）](../test/README.md) |

全部文档（含贡献者资料）见[文档索引](index.zh-CN.md)。

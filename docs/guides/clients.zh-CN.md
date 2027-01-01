# Claude Code 与 Codex

[English](clients.en.md) | [简体中文](clients.zh-CN.md) | [文档索引](../index.zh-CN.md)

资格要求详见 [Claude Code / Codex 接入要求](../development/claude-code-codex-requirements.md)。

## Harness 管理

管理端 **Harness** 页管理 Claude Code 与 Codex 的目录成员，不改变协议路由。**Select models** 对话框支持多选：现有成员默认勾选；状态过滤器提供全部模型 / 可选择 - 原生协议（默认）/ 可选择 - 需转换 / 不可选择；支持搜索，并显示阻断原因（图片、视频、语音/TTS、转写/ASR、实时、embedding 等非文本模型对两个客户端一律不可选择）及相关设置链接。确认时一次性应用全部增删。资格是静态配置校验，不是在线连通性或 CLI 兼容测试。失败、加载中或过期的预览不能授权新增。

模型卡没有原生 `responses`（Codex）或 `messages`（Claude Code）接口的模型（例如 DeepSeek V4.1 Flash），在上游配置了该路由时仍可使用：把成员切换为原生会启用由 Harness 持有的原生路由覆盖（`models[].clientNativeRoute.codex` / `.claudeCode`）。模型为成员期间，该路由键原生解析，优先于 `models[].routes` 和卡的接口列表；移除模型会删除标记，恢复原配置路由。要让此类模型原生接入 Codex：为其上游添加 `responses` 路由（如 `/openai/v1/responses`），在 Codex 区域选择该模型（列在**可选择 - 需转换**下，因为仅有上游路由并不能证明服务商支持），在成员卡片点击**切换为原生路由**并保存。只有当转换不可用时，覆盖才列在**可选择 - 原生协议**下。覆盖作用于该模型此公共路由的所有调用方，`models[].routes`、`upstreams[].routes` 和模型卡不会被改写。管理表单不编辑 `upstreams[].routes`，请在 **Advanced JSON** 页添加。静态检查不验证与真实服务商的连通性。

优先推荐原生路由。上游没有原生端点时（例如 DeepSeek 没有 `/responses`），模型列在**可选择 - 需转换**下：选择后写入 `models[].clientConversion.<client>`，`responses` / `messages` 请求由协议 shim 转换为最终路由的协议（如 Chat）。转换沿用 shim 既有限制：Codex 不转发 `prompt_cache_key`、`include`、`reasoning.summary`、`previous_response_id` 及 `custom` / `web_search` 工具；Claude Code 不转发 `thinking`、`metadata`、`cache_control`；`responses/compact` 与 `messages/count_tokens` 不可用；丢弃字段记录 `proxy.protocol_shim_lossy_conversion`。开启 `compatibility.protocolShim.rejectLossyRequests` 时该类别不可用（原因 `CONVERSION_BLOCKED_BY_POLICY`）；上游声明路由后，转换成员可切换为原生路由覆盖。两个类别依据配置证据：**原生协议**指已配置路由本身就解析为客户端协议（Catalog 接口或生效覆盖），**需转换**指并非如此但可以转换。移除模型会删除标记。

草稿增删、已保存成员和当前发布状态分开显示。使用常规 **Review & Save** 流程；关闭目录仍保留成员。实际可见性还取决于调用方 API Key 权限。诊断链接通过运维页检查当前生效配置，而非未保存草稿。

每个客户端都有接入指引：显式填写代理公网根地址或 `/v1` 地址，选择已选中的合格模型，复制 Bash/Zsh 或 Codex TOML 模板。模板使用凭据占位符，不读取 Key、不调用上游；应合并到现有客户端设置而非覆盖。

已选中的 Codex 模型还展示草稿/生效目录 JSON 和元数据来源。高级字段编辑现有 `models[].codex` 覆盖项：上下文窗口、支持/默认推理档位、优先级、描述和基础指令。留空沿用现有行为；清除显示的覆盖不影响其他字段。逗号分隔的档位编辑在失焦时应用。默认优先级是按调用方过滤后的序号，受限 API Key 下可能不同。这些控件只改变发现元数据，不改变 provider 能力或请求策略。

## Claude Code

当请求包含 `Anthropic-Version`、使用 `format=anthropic` / `format=messages`，或 User-Agent 含 Claude/Anthropic 时，模型端点返回 Anthropic Models 格式。Claude Code 目录开启时，Claude Code User-Agent 或 `format=claude-code` 只返回在 Harness 设置中选中且原生解析到 Messages 的模型；普通 Anthropic SDK 发现仍保留更广的可访问模型列表。显式 `format` 优先于 User-Agent；请求已关闭的客户端目录返回 `ClientCatalogDisabled`，不回退为其他格式。因此可以开启 Claude Code 的网关模型发现：

```bash
export ANTHROPIC_BASE_URL="https://proxy.example.com"
export ANTHROPIC_AUTH_TOKEN="your-proxy-api-key"
export CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY=1
claude
```

`compatibility.claudeCode.enabled` 默认开启，只控制 Claude Code 目录是否发布。Messages header 行为独立配置：`compatibility.anthropic.forwardSdkMetadataHeaders` 安全转发 Claude/Anthropic 与 Stainless 元数据前缀，同时继续阻断客户端凭据；`compatibility.anthropic.unknownBetaPolicy` 控制直连 Anthropic 上游是否保留未知 `anthropic-beta`。Azure/Foundry 上游使用已审查的 allowlist，被过滤值记录在 `proxy.anthropic_betas_filtered`。

用于 Claude Code 的生产模型须在 Harness 页中选择并保持原生 Messages。若已选模型、上游或公共 Messages route 被禁用，或不再解析为原生 Messages，配置加载或保存都会失败，即使目录发布已关闭：

```json
{
  "clientCompatibility": { "claudeCode": true },
  "routes": { "*": "messages" }
}
```

模型 ID 必须唯一，避免发现元数据与运行时路由把同一公开 ID 解析到不同配置项。

### Anthropic 兼容策略

位于 `compatibility.anthropic` 下：

- `unknownBetaPolicy`：默认 `allow-direct-anthropic` 只对直连 Anthropic 放行未知 beta，其他上游执行白名单；`allowlist` 始终执行白名单；`passthrough` 全部透传。旧 `betaAllowlistEnabled: false` 迁移为 `passthrough`。默认白名单包含细粒度工具流、交错 thinking 与上下文管理。
- `normalizeManualThinkingToolChoice`：仅当 `thinking.type="enabled"`（手动模式）时，把强制 `any` / 指定工具改为 `auto`；adaptive thinking 不受影响。
- `sanitizeCacheControl`：保留合法 ephemeral cache control 及 Foundry 支持的 `5m` / `1h` TTL，移除不支持的字段和位置。
- `validateThinkingByModel`：Model Catalog 提供 Claude thinking 类型、默认值和别名，默认 passthrough；可在 `thinkingTypesByModel` 添加部署专属严格列表。未被显式严格策略覆盖的值继续透传。
- `effortLevelsByModel`：管理员显式严格 override。未配置时由 Model Catalog 归一化但不本地拒绝；配置后，不支持的 level 在调用上游前返回错误。

这些设置只控制请求兼容性，不选择 wire protocol。协议变更要求匹配的 Catalog 定义与 hosting mode 声明目标 interface，兼容开关不能绕过。

## Codex

`compatibility.codex.enabled` 也默认开启，只控制 Codex 目录是否发布。带 `format=codex`、Codex `client_version` query 或来自 Codex User-Agent 的 `/v1/models` 请求收到 Codex 专用 `{ "models": [...] }` 目录，而非标准 OpenAI 列表。User-Agent 识别不区分大小写并基于归一化关键词，不依赖完整 header 文本、分隔符风格或版本；显式 `format` 优先级最高。目录只包含在 Harness 设置中选中、原生解析到 Responses 的文本生成模型：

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

Codex 上下文元数据依次取 `models[].codex.contextWindow`、`models[].contextWindow`、匹配 Model Catalog 的 `contextWindow`，总窗口未知时取 `maxInputTokens`，最后使用旧版 `128000` 回退。有配置或目录 token 限制的模型把包含输入与输出容量的完整上下文作为当前及最大窗口，以 100% 有效窗口发布；仅当部署需要覆盖目录值时设置 `models[].codex.contextWindow`（须为正安全整数）。没有任何限制元数据的模型保留 128,000 token、95% 的旧版回退。

Codex `0.153.2` 请求 `<base_url>/models?client_version=0.153.2`，并要求每个条目提供指令来源。代理输出简短默认 `base_instructions`，可用 `models[].codex.baseInstructions` 替换。该 query 只选择响应表示，不绕过模型访问控制或 Harness 资格。

Codex 自定义 provider 的 `base_url` 应以 `/v1` 结尾，并设置 `wire_api = "responses"`、`supports_websockets = false`。已标记模型的 Responses 入口若解析到 Chat 或 Messages 转换路径，配置校验会拒绝（除非模型带有上述 `clientConversion.codex` 确认）。双协议模型应保持 wildcard route 为空，使非 Codex Chat 客户端继续使用原生 Chat Completions。

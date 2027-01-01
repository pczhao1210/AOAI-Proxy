# API 调用与协议路由

[English](api-usage.en.md) | [简体中文](api-usage.zh-CN.md) | [文档索引](../index.zh-CN.md)

协议契约的权威参考是[协议支持](../protocols/protocol-support.md)。

## 端点与鉴权

- `/v1/chat/completions`、`/v1/responses`、`/v1/responses/compact`、`/v1/messages`、`/v1/messages/count_tokens`、`/v1/images/generations`、`/v1/models`
- 独立音频、图片编辑、原生 MAI Speech、Realtime WebSocket 和 WebRTC 建连/控制均需显式启用；MAI Image/Thinking 使用专用 Foundry 路径。见[媒体协议说明](../protocols/protocol-support.md#25-mai音频与实时传输)与[媒体开关与限额](../configuration/feature-flags.zh-CN.md#音频与实时连接限额)。
- 客户端用 `Authorization: Bearer` 或 `x-api-key` 鉴权；代理对上游使用 AAD token 或按协议选择的 `api-key` / `x-api-key` 头（[认证模式](../configuration/runtime-settings.zh-CN.md#上游认证模式)）。

## curl 示例

请替换为自己的 Key 和模型 ID。

列出模型：

```bash
curl -sS http://127.0.0.1:3000/v1/models \
  -H "authorization: Bearer $AOAI_PROXY_API_KEY" | jq .
```

调用 Chat：

```bash
curl -sS http://127.0.0.1:3000/v1/chat/completions \
  -H 'content-type: application/json' \
  -H "authorization: Bearer $AOAI_PROXY_API_KEY" \
  -d '{"model":"gpt-5-mini","messages":[{"role":"user","content":"ping"}]}' | jq .
```

Anthropic Messages 请求：

```bash
curl -sS http://127.0.0.1:3000/v1/messages \
  -H 'content-type: application/json' \
  -H 'anthropic-version: 2023-06-01' \
  -H "x-api-key: $AOAI_PROXY_API_KEY" \
  -d '{"model":"claude-sonnet-4-6","max_tokens":256,"messages":[{"role":"user","content":"ping"}]}' | jq .
```

## 协议路由

模型路由决定上游协议。同协议组合使用近似透传，不同协议组合执行显式的请求、JSON 响应和 SSE 转换。

| 客户端协议 | Chat 上游 | Responses 上游 | Messages 上游 |
| --- | --- | --- | --- |
| Chat Completions | 近似透传 | 转换 | 转换 |
| Responses | 转换 | 近似透传 | 转换 |
| Anthropic Messages | 转换 | 转换 | 近似透传 |

近似透传指语义保真，不是原始字节透传。代理仍会映射模型 ID、执行请求策略和媒体处理、替换认证 header、采集 usage，并实施流超时。原生 Responses 保留 Responses item 和事件；原生 Messages 保留有序 Anthropic block 与 SSE 事件，包括 body 中的工具调用/结果和 thinking signature。

跨协议转换覆盖文本、输入图片、函数工具、工具调用/结果、token 上限、停止原因、usage 与流式生命周期。Responses `reasoning.encrypted_content` 与 Anthropic thinking signature 双向映射，包括流式续接。协议无法表达的核心状态一律拒绝；其他缺少安全等价表达的非核心字段按配置的严格或尽力转换策略处理。

`compatibility.protocolShim.rejectLossyRequests` 与 `rejectLossyResponses` 默认均为 `false`。尽力转换会记录 `proxy.protocol_shim_lossy_conversion` 结构化告警，包含转换阶段、字段路径、源/目标协议和丢失原因。只有明确要求拒绝有损转换时才开启相应严格开关。响应开关同时作用于 JSON 与 SSE。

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

上游错误默认使用代理统一错误结构。只有原生协议客户端确实依赖 provider 错误体时，才应将 `upstreams[].errorPolicy.nativePassthrough` 或 route profile 的 `nativeErrorPassthrough` 设为 `true`。该选项仅作用于原生路由，并保留安全的 `Content-Type`、`Retry-After` 和代理 request ID；协议 shim 与网络错误仍保持统一包装。

配置归一化会把版本 2 升级为版本 3。仅对 GPT-5.6 Luna、Sol 和 Terra，升级时删除旧模板生成的精确路由 `{ "*": "responses" }`，使 Chat 与 Responses 请求恢复使用各自的原生接口；其他版本 3 路由覆盖只有在目标仍被匹配的 Catalog 定义允许时才保留生效。

### Microsoft Foundry 上的 Claude

上游路由应配置为 `messages: "/anthropic/v1/messages"`。代理会自动把 Azure OpenAI resource host 切换为 `*.services.ai.azure.com`，缺省注入 `anthropic-version: 2023-06-01`，API key 模式使用 `x-api-key`，AAD 模式使用 `https://ai.azure.com/.default` scope。

当匹配的 Claude 模板同时提供两种托管模式时，用 `models[].hostingMode`（`azure` 或 `anthropic`）记录实际托管基础设施，用于区域、数据处理与能力元数据，不能据此推断 Responses 支持。当前有文档依据的两类 Claude deployment 都使用 Messages，因此客户端 Responses 的 `reasoning.effort` 会转换为 `output_config.effort` 并设置 `thinking.type="adaptive"`。路由覆盖只能选择该 hosting-resolved Catalog descriptor 允许的 interface 或 transport target。

## 流式、错误与取消

流输入支持 LF/CRLF、多条 `data:` 字段和末尾无换行的终态事件。只有源协议提供匹配的终态证据才视为完整：Chat 使用 `[DONE]` 或 EOF 前的最终 `finish_reason`，Responses 使用 `response.completed` 或 `response.incomplete`，Anthropic 必须有 `message_stop`；Responses `response.failed` 和 provider error 事件属于失败终态。Responses 规则是协议不变量，不会因 Codex 目录关闭而放宽。提前 EOF 返回 `UPSTREAM_INCOMPLETE_STREAM`，不会伪造成目标协议的成功终止。

并行工具调用在跨协议转换时保留 index 和稳定 call ID。连续 Responses function call 合并成一个 Chat assistant 工具调用轮次；参数 delta 等工具 identity 确定后再输出；没有有效工具时移除工具控制字段。HTTP 200 中携带 provider failed 状态的 payload 仍按失败处理。

客户端取消会贯穿上游响应头等待、重试退避、流读取和非流 body 读取。非成功 error body 有大小与时间限制并可被取消，客户端断开后不会继续占用上游请求或重试循环。

## Foundry v1 说明

- 数据面路径前缀为 `/openai/v1/*`
- `api-version` 可省略，默认按 v1 行为处理
- 请求体里的 `model` 必须是 deployment identifier

### 现代模型兼容处理

针对 Model Catalog 声明了 `reasoning` capability 的模型，以及显式携带协议推理字段的请求，代理在转发到 Foundry 前做一小组兼容处理：

- 推理型 `chat/completions` 请求的 `max_tokens` 升级为 `max_completion_tokens`
- 客户端只传 `top_logprobs` 时自动补 `logprobs: true`
- `reasoning_effort` 和 `reasoning.effort` 规范化为小写；`xhigh` 到 `max` 等模型特定别名来自 Model Catalog，未知档位交给真实上游判断
- `serviceTier` 规范化为 `service_tier`；`service_tier`、`verbosity`、`top_k` 默认保留，不根据模型名猜测是否支持
- 会拒绝可选字段的 provider 可在 `upstreams[].requestPolicy.blockedParams` 中列出；`dropUnsupportedParams: true` 表示删除，否则明确返回请求错误
- `web_search_preview` 工具写法规范化为 `web_search`；除非显式请求策略阻止，否则由上游判断是否支持

代理在兼容的原生路由（`chat/completions` 与 `responses`）上保留 `stream_options`，在 Foundry v1 可能拒绝的其他路由上移除。Chat 转换到 Responses 或 Messages 时，代理消费 `stream_options.include_usage`，并在 `[DONE]` 前生成客户端要求的 Chat usage chunk；未知 stream option 按协议 shim 有损策略处理。

## 模型级路由覆盖

当客户端请求路由与后端能力不一致时使用 `models[].routes`；上游 URL 路径通过 `upstreams[].routes` 映射。

模型必须先绑定到一个 [Catalog 定义](../configuration/model-catalog.zh-CN.md)。source key 只能是 `"*"` 或 Catalog interface 名称；target value 只能来自该模型按 hosting mode 解析后的 interfaces，或 Catalog 显式声明的 transport target。直接路径和管理员自造别名无效，具体 URL 模板应配置在 `upstreams[].routes`。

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

把 Claude deployment 路由到原生 Messages 上游：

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

内置 `model-router` Catalog 定义同时支持原生 Chat Completions 和原生 Responses。Catalog 更新不会改写已持久化的模型条目。须删除旧的 `"*": "chat/completions"` wildcard，否则 Responses 请求仍会被强制送入 Chat shim。

如果需要完整的 Chat/Responses/Messages 矩阵，只保留显式 Messages fallback：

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

如果不开放 Messages，`"routes": {}` 即可让 Chat 和 Responses 保持原生协议。对应 upstream 必须同时定义 `chat/completions` 与 `responses` 路径。通过管理界面保存会立即生效；直接修改活动 `CONFIG_PATH` 文件后，需在管理界面执行 Reload 或重启进程。容器默认路径为 `/app/data/config.json`；已有持久化文件在启动时不会被镜像默认配置覆盖。

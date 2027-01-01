# 协议支持、转换与客户端适配说明

## 1. 文档定位

本文档描述当前网关在协议层面的能力边界、转换原则、客户端适配逻辑和异常语义，并给出一套可供其他项目直接采用的设计与改造方法。

本文只讨论协议、数据语义和运行逻辑，不讨论具体编程语言、框架、源码结构或部署代码。

适用读者：

- 需要把单一 OpenAI 接口改造成多协议 AI 网关的架构师和开发者；
- 需要同时接入 OpenAI SDK、Anthropic SDK、Claude Code、Codex CLI 的平台团队；
- 需要在 Azure OpenAI、Azure AI Foundry、Claude、GPT Image、Black Forest Labs 等上游之间做统一路由的团队；
- 需要评估跨协议转换是否会丢失工具调用、推理、流式事件或多模态语义的测试与运维人员。

本文所称“支持”分为四个等级：

| 等级 | 含义 |
| --- | --- |
| 原生支持 | 客户端协议与上游协议相同，协议对象和事件尽量原样保留 |
| 可转换 | 客户端协议与上游协议不同，但当前语义存在明确映射 |
| 受策略限制 | 协议能够承载，但是否放行还取决于模型、上游、字段白名单或能力声明 |
| 明确不支持 | 无法保证语义等价，必须在请求阶段或响应阶段拒绝，不能静默降级 |

“原生支持”不等于字节级透明代理。即使协议相同，网关仍可能替换模型名、重建认证头、清理无效值、应用参数策略、压缩输入图片、统计用量以及执行超时和重试控制。

### 1.1 阅读边界

Copilot 渠道只承接经连接发现并勾选的文本协议。已识别的 `/chat/completions`、`/v1/responses`、`/v1/messages` 分别复用原有原生/转换链路，不根据通用模型卡猜测该连接的原生接口。未核实的 `count_tokens`、`compact`、媒体和 Realtime/WebRTC 不对该渠道开放。身份头由服务端生成，不能从客户端转发。代理不会因 401、403、429 或流式中断自动改投其他渠道。

- 第 2 至 29 节以当前网关的实际协议行为为主；其中使用“推荐”或“应”时，表示由当前经验归纳出的设计原则，不表示所有建议都已在当前行为中完整实现。
- 第 30 至 35 节是供另一项目采用的目标架构、实施阶段和验收门禁。
- 文中会直接标出当前已知的不对称行为或缺口。迁移项目应把这些内容视为需要修正的边界，而不是需要照搬的兼容特性。
- 端点、字段和事件名属于 wire protocol 契约；错误 code 和策略名称用于准确描述当前外部行为，另一项目可以采用不同命名。

---

## 2. 总体能力概览

### 2.1 对外协议面

当前对外提供以下公共协议端点：

| 方法与路径 | 客户端协议 | 主要用途 | 后端要求 |
| --- | --- | --- | --- |
| `GET /v1/models` | OpenAI、Anthropic、Claude Code 或 Codex 协商格式 | 模型发现 | 不调用模型推理协议 |
| `POST /v1/chat/completions` | OpenAI Chat Completions | 对话补全 | 可路由到 Chat、Responses 或 Messages |
| `POST /v1/responses` | OpenAI Responses | 现代 item 化生成 | 可路由到 Responses、Chat 或 Messages |
| `POST /v1/responses/compact` | OpenAI Responses | 服务端上下文压缩 | 必须路由到原生 Responses |
| `POST /v1/messages` | Anthropic Messages | Claude 消息生成 | 可路由到 Messages、Chat 或 Responses |
| `POST /v1/messages/count_tokens` | Anthropic Messages | 精确输入 token 计数 | 必须路由到原生 Messages |
| `POST /v1/images/generations` | OpenAI Images | 文生图 | GPT Image、MAI Image 或 Black Forest Labs 类上游 |
| `POST /v1/images/edits` | OpenAI Images multipart | 文件图片编辑 | 原生 edits，包括 MAI；需开启 HTTP 媒体 |
| `POST /v1/audio/speech` | OpenAI Audio JSON | 独立语音合成 | 原生 Audio 或显式 MAI Speech 适配 |
| `POST /v1/audio/transcriptions`、`/v1/audio/translations` | OpenAI Audio multipart | 文件转写、翻译 | 原生端点；MAI 仅同步转写适配 |
| `POST /v1/providers/azure-speech/{model}/speech`、`/transcriptions` | Azure Speech | 原生 SSML、原生转写 | 路径使用授权公开模型；原生内容保留 |
| WebSocket `/v1/realtime` | Realtime | 对话或 `intent=transcription` 转写 | 原生 WebSocket，无跨协议 shim |
| WebSocket `/v1/realtime/translations` | Realtime Translation | 独立实时翻译会话 | 原生翻译端点与终态 |
| `POST /v1/realtime/calls`、`/v1/realtime/translations/calls` | multipart SDP + session | 服务端代建 WebRTC | 返回原生 SDP 与代理 Location；媒体直连 provider |
| `POST /v1/realtime/client_secrets`、`/v1/realtime/translations/client_secrets` | Realtime JSON | 导出短期上游凭证 | 独立管理员 opt-in，默认关闭 |
| WebSocket `/v1/realtime?call_id=...`、`/v1/realtime/translations?call_id=...` | Realtime sideband | 已登记调用的观察/控制 | 同一 key 所有权及创建时上游绑定 |
| `POST /v1/realtime/calls/{call_id}/hangup`、`/v1/realtime/translations/calls/{call_id}/hangup` | Realtime Control | 挂断已登记调用 | provider 挂断确认后释放调用租约 |

健康检查、版本信息和管理接口不属于模型协议面，本文不展开。

### 2.2 文本协议路由矩阵

三种文本协议形成一个 $3 \times 3$ 路由矩阵：

| 客户端协议 | Chat 后端 | Responses 后端 | Messages 后端 |
| --- | --- | --- | --- |
| Chat Completions | 原生近透明 | 显式转换 | 显式转换 |
| Responses | 显式转换 | 原生近透明 | 显式转换 |
| Anthropic Messages | 显式转换 | 显式转换 | 原生近透明 |

因此共有三条原生路径和六条跨协议路径。

对支持 Messages 的 Anthropic 模型，默认让三个文本入口都走 Messages；因此 Chat 和 Responses 客户端使用的仍是上表中的转换路径。普通渠道依据模型卡和托管模式，显式路由优先；GitHub Copilot 依据该型号实际公布的端点生成映射，已有映射不会随清单刷新自动修改。详见[渠道配置](../configuration/feature-flags.zh-CN.md#copilot-型号为什么不能勾选)。

### 2.3 核心结论

1. 原生路径是完整能力的首选路径。
2. 跨协议路径只承诺文本、常见输入图片、普通 function tool、普通工具调用与结果、基础 token 限制、基础终止原因和 usage 的交集。
3. Responses 的现代 item、服务端状态和内置工具，以及 Messages 的 thinking、document、cache control 等高级语义，不能视为可跨协议等价转换。
4. 协议不可表达的核心状态必须明确拒绝。非核心字段默认按尽力模式转换并记录结构化丢失告警；运维方可开启对应 shim 严格开关，把这类损失也改为拒绝。
5. Claude Code 优先且推荐绑定原生 Messages，Codex 优先且推荐绑定原生 Responses。上游没有原生端点时，管理员可在 Harness 中显式选择“协议转换”（`models[].clientConversion.<client>`），转换仅承诺公共交集并有已知损失（见 18.3），因此原生路径始终排在前面。
6. `responses/compact` 和 `messages/count_tokens` 是协议专属能力，不能由其他协议模拟。
7. 请求控制字段的转换不是完全对称的。尤其是停止序列、采样控制和供应商扩展字段，必须按具体源协议和目标协议逐方向判断。

### 2.4 当前已知边界

- 请求发往上游时会把公开模型 ID 替换为目标部署名；成功 JSON 与 SSE 响应会把 `model`、`response.model` 或 `message.model` 恢复为公开模型 ID，上游模型名只用于日志、usage 与计价观测。
- 路由和模型的嵌套默认参数按请求复制，单次归一化不修改后续请求的默认值。跨协议 JSON 转换要求有效的源结果结构：Chat 必须有首个结果消息和结束原因，Messages 必须有内容数组和结束原因，Responses 必须有输出数组。缺失时即使宽松模式也返回 502；显式空数组与缺失字段不同。
- Chat 转 Messages 时，`stop` 映射为 `stop_sequences`（单个字符串规范化为单元素数组），`top_p` 与 `top_k` 保留为同名控制字段；Messages 转 Chat 时执行反向 stop 映射。Responses 请求中的 `stop` 扩展字段转 Messages 时同样规范化为数组。
- Chat 的 `parallel_tool_calls: false` 与 Responses 的 `parallel_tool_calls: false` 转 Messages 时映射为 `tool_choice.disable_parallel_tool_use: true`：未显式提供 `tool_choice` 且存在工具时补 `{ "type": "auto" }`；`tool_choice` 为 `none` 或没有工具时不生成；`true` 为 Messages 默认行为，不转发。`parallel_tool_calls` 本身不会出现在 Messages 请求体中。Messages 转 Chat 时 `disable_parallel_tool_use` 仍按有损字段处理。
- Chat 转 Responses 时保留 `top_p`；`stop`、`top_k` 等 Responses 无对应字段的控制项仍按有损策略处理。
- Chat 与 Messages function tool 默认非严格；转 Responses 时，缺失或为 `null` 的 `strict` 会写入 `strict: false`，避免省略字段触发 Responses 的严格 schema 归一化。显式值原样保留，包括交由上游校验的非布尔值，不将非法值静默改成 `false`；原生 Responses 请求不受影响。
- Messages 的 `stop_sequences` 转 Responses 时映射为 `stop`。它是目标上游扩展兼容字段，不应被解释为所有 Responses 服务都原生支持；最终能力由真实上游判断。
- Responses 转 Chat 时，`service_tier`、`verbosity`、`top_k` 等字段当前会作为顶层扩展字段继续传递；这不代表标准 Chat 语义与其等价，最终是否接受由字段策略和上游决定。
- Responses 严格流终止是协议不变量：所有 Responses 源流都必须出现 `response.completed` 或 `response.incomplete`，不受目录开关或 User-Agent 影响。
- `compatibility.protocolShim.rejectLossyRequests` 和 `rejectLossyResponses` 默认均为 `false`；兼容模式允许有损尽力转换并记录 `proxy.protocol_shim_lossy_conversion`，需要无损边界时可显式开启严格拒绝；后者同时控制 JSON 与 SSE 响应。
- 配置版本 2 升级到版本 3 时，会删除 GPT-5.6 Luna/Sol/Terra 的精确旧模板 wildcard `{ "*": "responses" }`；其他显式路由覆盖仍必须通过匹配 Catalog 定义的 target allowlist。
- Chat 跨协议流支持代理侧模拟 `stream_options.include_usage`；代理会在 `[DONE]` 前生成 Chat usage chunk，其他未知 stream option 仍按有损策略处理。
- 请求策略不允许 `stream: true` 时，即使开启丢弃不支持参数也会在上游调用前返回 400，避免把普通 JSON 当成 SSE。转换生成的流 ID 在同一请求内稳定，不依赖秒级时间戳。
- Responses 转 Chat/Messages 对每个输出项的文本分片分别记录已输出长度，按 `done` 和最终快照补齐未发送的文本，不重复输出。单独的 `done` 仍不是成功终态。Messages 工具块若未产生参数增量，则使用起始 `input`（包括 `{}`）。
- Messages 转 Chat/Responses 的 JSON 和流式用量均计入缓存写入；没有写入总数时使用完整的 5 分钟和 1 小时明细。Responses 回放只有密文而无可见摘要的推理项时，保留为 `redacted_thinking`。
- 跨协议 SSE 当前只解释 `data:` 内容；`event`、`id`、`retry` 等字段只会在原生流的原始 frame 中被保留，不参与 shim 状态机。

---

### 2.5 MAI、音频与实时传输

这些新增传输已有本地 mock 契约，但不等于 provider、SDK、浏览器音轨或部署验收。HTTP 媒体、WebSocket、WebRTC 与凭证导出分别默认关闭；限额和开关见 [配置指南](../configuration/feature-flags.zh-CN.md#音频与实时连接限额)。两种 distribution profile 均可启用，不要求新增数据库。

#### 上游绑定与认证

| 能力 | 上游路径及绑定 | 当前边界 |
| --- | --- | --- |
| MAI Image / Thinking | `https://{resource}.services.ai.azure.com/mai/v1/images/generations`、`/images/edits`、`/chat/completions`；别名 `mai-image`、`mai-image-edits`、`mai-chat` | 模型映射为 deployment；Thinking 原生 Chat 保留整个含 `reasoning.encrypted_content` 的消息及空值，日志强制脱敏 |
| MAI Voice | 显式 Speech `baseUrl` + `/cognitiveservices/v1`，别名 `azure-speech-tts` | `Ocp-Apim-Subscription-Key`；voice 例如 `en-US-Harper:MAI-Voice-2`，必须属于授权模型 |
| MAI Transcribe | 显式 Speech `baseUrl` + `/speechtotext/transcriptions:transcribe?api-version=2025-10-15`，别名 `azure-speech-transcribe` | `audio` 文件 + JSON 字符串 `definition`；`enhancedMode.enabled=true`，model 必须匹配授权目标 |
| OpenAI Audio | `https://api.openai.com/v1/audio/{speech,transcriptions,translations}` | 上游 Bearer；文件翻译使用支持该接口的模型，例如 Whisper，不能靠转写加 LLM 模拟 |
| Azure OpenAI Audio | 显式 `/openai/deployments/{deployment}/audio/{operation}?api-version=...` | 转写/翻译有 `2024-10-21` GA 文档；speech 需逐版本验证，不能宣称 `/openai/v1/audio/speech` 已获 GA 验收 |
| OpenAI Realtime | `/v1/realtime`、`/v1/realtime/translations` | 上游 Bearer；不默认注入 `OpenAI-Beta` |
| Azure OpenAI Realtime | `/openai/v1/realtime`、`/openai/v1/realtime/translations` | 部署模型与 OpenAI 官方模型名独立；api-key 或 Realtime Entra scope `https://ai.azure.com/.default` |

配置步骤：从模型模板建立上游及公开模型绑定；设置真实 `upstreams[].baseUrl`、独立上游认证与必要的 `upstreams[].routes`；客户端只发送公开模型 ID；最后开启所需传输。Speech 必须填写实际区域/资源 endpoint，不能从 MAI Foundry endpoint 推导 `/mai/v1/audio/*`。入站凭据与上游凭据隔离，不能通过 headersTemplate 填入 Speech 订阅密钥绕过认证配置。

Azure API 版本、区域、部署、Speech Entra 认证以及专用转写/翻译 WebRTC control 仍需分别验证。不自动迁移已弃用的 Azure Realtime preview URL，也不因 provider 猜测建立全局字段拒绝表。

MAI 转写排障：若上游返回 HTTP 400、`InvalidRequest` / `Enhanced mode with model is currently not supported yet.`，先检查 Speech 资源区域及最终 URL，而不是延长客户端超时。截至 2026-11-03，[官方区域表的 LLM speech 栏](https://learn.microsoft.com/azure/ai-services/speech-service/regions?tabs=llmspeech)列出 `centralindia`、`eastus`、`northeurope`、`southeastasia`、`westus`、`westus2`，不包括 `japaneast`；以最新区域表和真实上游响应为准。[官方 MAI 示例](https://learn.microsoft.com/azure/ai-services/speech-service/mai-transcribe)使用 `2025-10-15` 及 `enhancedMode.enabled=true`、`enhancedMode.model=MAI-Transcribe-2`。应绑定支持区域的 Speech endpoint 和对应凭据，不能通过删除 model 或关闭 enhanced mode 静默改用其他转写模型。兼容入口和原生入口均保留上游错误状态及 body；客户端必须结束等待并展示非 2xx 错误。GPT 转写使用不同的 Azure OpenAI/OpenAI 路径，其成功不能证明 MAI Speech 的区域可用性。

#### HTTP 媒体契约

multipart 保留文件字节、名称、MIME、字段重复顺序以及 JSON 字符串精度；允许文件在 `model` 前，但重复 model 属于授权歧义，调用上游前拒绝。代理不转码、不重采样、不自动分片长文件。响应按真实 Content-Type 保留二进制、JSON、文本/SRT/VTT 或原生 SSE；chunked audio 不等于 SSE，也不要求 `stream=true`。

TTS/转写 SSE 分别观察 `speech.audio.done`、`transcript.text.done` 或 provider error；支持 LF、CRLF、CR 行尾，并在 EOF 处理解析器剩余事件。缺少成功终态不当作完整响应。断开取消上游；响应超限或输出后失败中止传输，不往音频追加 JSON，不重试不可重放的媒体请求。

MAI Voice 兼容入口把 `input` 当纯文本安全编码成 SSML；不把 `alloy` 猜成 Azure voice。已映射 `mp3`、`wav`、`pcm` 输出格式，不做本地转码。原生入口接收 `application/ssml+xml` 和 `X-Microsoft-OutputFormat`，验证每个 voice、拒绝外部实体后保留 SSML。MAI 转写兼容入口只映射同步 `json`/`text`，不伪造时间戳、SSE 或翻译；原生入口保留完整 definition/结果。无法映射的兼容字段使用现有 strict/loss 策略。

<a id="responses-speech-profile"></a>
#### Responses Speech 代理适配

MAI-Transcribe-2、MAI-Voice-2 和 MAI-Voice-2-Flash 可通过 `POST /v1/responses` 调用。模型卡的 `proxyAdapters.responses` 显式选择转写或合成操作；原生 `interfaces` 不增加 Responses。不是按 `mai-*` 名字猜测，也不调用第二个 LLM、MCP 或通用 Agent。Foundry Tools 中的 Speech 能力不会自动变成 OpenAI 内置工具，代理直接调用已配置的 Speech REST endpoint。Thinking、Image 和原生音频入口保持不变。

配置示例是合并到现有配置的片段；真实区域、资源 endpoint 和订阅密钥须来自自己的 Speech 资源，入站 key 另行授权公开模型。不要将上游密钥放入客户端或 headersTemplate。管理界面“新增上游”选择 Azure Speech 会生成同样只含 Speech 路由的渠道（`audio/speech`、`audio/transcriptions`），后端不会再合并 Azure OpenAI 的文本/图片默认路由；既有 `provider: "microsoft"` 等自定义值继续按最终 URL 工作：

```json
{
    "media": { "http": { "enabled": true } },
    "upstreams": [{
        "name": "mai-speech", "provider": "azure-speech",
        "baseUrl": "https://RESOURCE.cognitiveservices.azure.com",
        "auth": { "mode": "apiKey", "apiKey": "SPEECH_RESOURCE_KEY" },
        "routes": {
            "audio/transcriptions": "/speechtotext/transcriptions:transcribe?api-version=2025-10-15"
        }
    }],
    "models": [{
        "id": "mai-transcribe", "targetModel": "MAI-Transcribe-2",
        "pricingRef": "mai-transcribe-2", "hostingMode": "azure", "upstream": "mai-speech",
        "routes": { "audio/transcriptions": "azure-speech-transcribe" }
    }]
}
```

Voice 通常需要另一个 Azure Speech 渠道，设置实际 TTS endpoint（例如资源所在区域的 `https://REGION.tts.speech.microsoft.com`）、Speech 认证及 `audio/speech: /cognitiveservices/v1`。`mai-voice-2.1`、`mai-voice-2.1-flash` 模板的 Catalog 路由是 `audio/speech -> azure-speech-tts`；旧 `mai-voice-2`、`mai-voice-2-flash` 卡没有代理模板，只允许 `audio/speech` 目标，因此依赖渠道上的 `audio/speech` 路径。可在模型 `defaultParams.voice` 设置完整 voice 名称，例如 `en-US-Harper:MAI-Voice-2`；请求覆盖仍需匹配同一个授权模型。缺少真实 MAI 单价时保留未知费用，不填假价格。

转写请求包含一个 user 消息及一个 `input_file`。下面的 `BASE64_AUDIO` 必须替换为真实文件的标准 base64；也可直接使用不带 data URL 前缀的 base64。仅接受 WAV、MP3、FLAC 文件名，不下载 `file_url`、不解析 `file_id`、不读客户端本地路径：

```json
{
    "model": "mai-transcribe", "store": false,
    "aoai_speech": { "language": "zh" },
    "input": [{ "role": "user", "content": [{
        "type": "input_file", "filename": "clip.wav",
        "file_data": "data:audio/wav;base64,BASE64_AUDIO"
    }] }]
}
```

`aoai_speech.language` 映射为 `definition.locales`；模型固定映射为 `enhancedMode.enabled=true` 和授权目标 `enhancedMode.model`。成功返回 `object=response`、公开模型名、`status=completed`、`store=false` 和一个 assistant `output_text` 消息，文本来自真实 Speech 结果。不伪造 token usage 或时间戳；真实时长只进入内部计价。完整 diarization/timestamps/options 应使用原生 Speech 入口。

Voice 请求可使用字符串，或单个 user 消息的有序 `input_text` 块，按原顺序直接连接，不解析自然语言指令：

```json
{
    "model": "mai-voice", "input": "Read this text aloud.",
    "aoai_speech": { "voice": "en-US-Harper:MAI-Voice-2", "response_format": "mp3" }
}
```

输出为已经执行完成的 `function_call`（name=`mai_speech_synthesize`）和共享 `call_id` 的 `function_call_output`，两项均为 `completed`。结果的 `output` 数组中包含 `input_file`、`filename=speech.mp3` 与音频 `file_data` data URL；支持 `mp3`（默认）、`wav`、`pcm`，没有本地转码。它不是等待客户端执行的工具调用，也不是 `output_audio`；客户端不得重放合成操作。可这样取回原始字节：

```js
const result = response.output.find(item => item.type === "function_call_output");
const file = result.output.find(item => item.type === "input_file");
const audioBytes = Buffer.from(file.file_data.slice(file.file_data.indexOf(",") + 1), "base64");
```

首次版本仅同步 JSON：`stream`、`store`、`background` 省略或 false；非空指令、历史/系统消息、`previous_response_id`、`conversation`、reasoning 状态、输出 token 限制、客户端工具执行要求和结构化输出不能无损表示，调用上游前拒绝。非核心字段沿用定向 strict/loss 策略并记录 `proxy.protocol_shim_lossy_conversion`。`aoai_speech` 由适配器消费，不作为扩展字段透传上游。上游内容/格式错误保持其状态和错误 body，不包装为 completed。

调用受 HTTP 媒体开关、Responses/物理路由策略、模型授权、共享缓冲、取消和超时控制；每个请求只有一次媒体准入和结算，内部 `routeKey=responses`、`backendRouteKey=audio/speech` 或 `audio/transcriptions`。限额见[配置指南](../configuration/feature-flags.zh-CN.md#音频与实时连接限额)。本地 wire 契约不代表所有 SDK 能解析或所有客户端能播放文件结果；真实 Speech/Entra、定价、格式和客户端播放需独立验收。

#### WebSocket 与 WebRTC 生命周期

WS 入站使用服务端 Bearer/key 认证，不使用含长期密钥的浏览器 subprotocol。对话、翻译用 `?model={publicModel}`；转写用 `?intent=transcription&model={publicModel}`，发送上游时删除 model query，并在配置事件的 `session.audio.input.transcription.model` 中映射部署。也接受无 query model 的转写：先完成身份/连接准入，101 后在有界期限内接收首个配置、授权模型，再连上游。先等待 `session.created` 的客户端必须用带 model 的形式；代理不伪造该事件。

未知事件原样透传，只有必要的模型字段局部替换，不重序列化音频或无关数值。配置不能切换到未授权模型/其他上游。`response.done`、转写 item completed、翻译 `session.closed` 分别观察；一次 response 完成不是整个连接完成。101 后不重连、不重放；存在消息、缓冲、空闲和最长会话边界。

WebRTC 推荐由应用后端调用代理 calls，multipart 字段为 `sdp` 和 JSON 字符串 `session`。普通对话 `session.model` 使用公开 ID；转写设置 `session.type=transcription` 及 `session.audio.input.transcription.model`；翻译使用独立 translations 路径。OpenAI 普通调用透传 multipart；Azure 和翻译先由代理申请内部短期凭证，再发送 SDP，该内部凭证不会返回浏览器。只接受可信上游 Location，返回代理路径，并把 opaque call ID 绑定到当前 key 和创建时上游。

媒体及 data channel 直连 provider；sideband 不等于逐事件内联拦截。sideband 随 WebRTC 开关启用，仍受 WS 连接和消息限额约束。关闭 sideband 不结束 call，未知/其他 key 的 ID 不开放控制。所有权是进程内 TTL 状态：要求单实例/亲和，reload 不改既有上游，重启不保证恢复。到期尝试 hangup；未获确认保留容量，所有者可以重试。关闭功能开关并不代替主动挂断。

媒体计价只使用上游提供的通道/缓存 token、时长或字符，保留原生 usage 和显式零，不从音频字节或转写文本猜计数；未上报通道明细时，剩余 token 只归入路由原生通道，归属不明则保持未知。重复 ID 去重，累计快照只计增量；主模型与辅助转写按各自绑定及价格快照计算。单价和预算数字统一按 USD 单位维护，旧币种标签不影响金额相加，配置字段仍可编辑；不做汇率转换或历史回填。完整计数和价格可得到 `priced`；不完整或缺价总额保持 `null`，已知 USD 小计单独保存，详见[媒体计价](../../pricing/README.md#media-usage-pricing)。

HTTP/WS/WebRTC 结束时共享治理、统计和 runtime store 入账；sideband 不另计一笔。WebRTC 未观察到完整终态时，即使 hangup 成功也不宣称完整计价。数据库重建可恢复已结算的已知金额和保留期内的媒体摘要；不保存原始媒体、转写或 SDP，也不承诺活动会话崩溃恢复及 provider 级恰好一次账单。事后计价不解决硬限额，带 TPM/预算 key 仍前置拒绝。WebRTC 另拒绝模型白名单 key，导出凭证还拒绝并发受限 key。导出的凭证可能多次建会话和改配置，TTL 不结束已有会话；外部创建的 call 不能自行向代理登记。

不在此范围：GPT-Live、SIP/电话、自定义声音创建、媒体中继、实时跨协议转换、跨实例恢复与精确媒体账单。验证命令、真实上游前置条件见 [测试指南](../../test/README.md)；阶段证据见 [实施计划](../development/mai-voice-realtime-plan.md)。

---

## 3. 总体架构原理

### 3.1 控制面与数据面分离

协议网关应把两类信息分开：

- 控制面：公开模型 ID、上游部署、路由覆盖、客户端兼容标记、字段策略、限流、预算、超时和错误策略；
- 数据面：实际请求体、响应体、SSE 事件、认证头和 usage。

公开模型 ID 是面向客户端的稳定别名，上游模型名或部署名是供应商侧标识。当前网关会在请求发往上游前完成公开 ID 到部署名的映射，并在成功的原生 JSON、shim JSON 与 SSE 事件中统一恢复公开模型 ID；部署名只进入上游请求和内部观测。

### 3.2 两层协议模型

推荐使用两层协议模型，而不是把所有请求一开始就压成一个最低公分母：

1. 原生通道：同协议时保留完整原生对象，仅执行必要策略；
2. 交集通道：跨协议时才投影到受控的公共语义集合。

公共语义集合至少包括：

- 模型；
- system/developer 指令；
- user/assistant/tool 轮次；
- 文本内容；
- URL 或内联图片；
- function tool 定义；
- tool call 与 tool result；
- 输出 token 上限；
- 可映射的采样和推理参数；
- 流式开关；
- usage；
- 可映射的结束原因。

以下内容不应强行纳入公共交集：

- Responses 的 conversation、previous response、store、background 和 cache state；
- Responses 的 reasoning、compaction、MCP、computer、shell、custom tool 等专用 item；
- Anthropic 的 thinking signature、redacted thinking、document、server tool 和 cache control；
- Chat 的多 choice、音频输出、复杂 logprobs 和供应商扩展字段；
- 任一协议中的 citations、annotations 或无法验证等价性的 metadata。

### 3.3 先验证，后转换

跨协议处理必须遵循以下顺序：

```mermaid
flowchart LR
    A[接收客户端请求] --> B[识别客户端协议]
    B --> C[解析公开模型和实际后端协议]
    C --> D{协议相同?}
    D -- 是 --> E[原生策略处理]
    D -- 否 --> F[请求兼容性验证]
    F -->|可表达| G[请求转换]
    F -->|不可表达| H[400 明确拒绝]
    E --> I[调用上游]
    G --> I
    I --> J{响应类型}
    J -->|JSON| K[响应兼容性验证]
    J -->|SSE| L[逐事件兼容性验证]
    K -->|可表达| M[响应转换]
    K -->|不可表达| N[502 明确拒绝]
    L -->|可表达| O[目标协议事件状态机]
    L -->|不可表达| P[目标协议流式错误]
```

请求转换前验证可以避免把客户端语义悄悄丢掉；响应转换前验证可以避免把供应商的失败、高级 item 或安全终止原因伪装成普通文本成功。

### 3.4 路由结果必须由最终地址校验

模型只能从匹配 Catalog descriptor 的 hosting-resolved interfaces 或 `proxyTemplate.routes` 显式 transport target 中选择后端 route key；任意 alias 与直接路径在配置阶段拒绝。具体路径只由 `upstreams[].routes` 声明。普通生成和图片请求仍会根据实际上游 URL 再次推断协议：

- 以 `/chat/completions` 结束，视为 Chat；
- 以 `/responses` 结束，视为 Responses；
- 以 `/messages` 结束，视为 Messages；
- 以 `/images/generations` 或供应商图片路径结束，视为图片协议；
- 无法识别时拒绝为未知后端协议。

`/responses/compact` 和 `/messages/count_tokens` 不进入上述普通分类器。网关先确认基础路由分别是原生 Responses 或原生 Messages，再由专用逻辑派生或读取 utility URL，并单独校验最终路径后缀。

这两类检查共同防止“配置名写的是 Responses，但实际地址指向 Chat”或“utility 路径指向普通生成端点”一类危险错配。

### 3.5 运行时 Model Catalog

`pricing/*.json` 同时是模型事实的来源。除价格外，定义可声明模型别名、默认接口，以及 Chat、Responses、Messages 各自的 reasoning 参数路径、档位、默认值、别名和 thinking 类型。配置加载、配置保存和远程目录更新都会先编译不可变 snapshot；编译失败时不得替换当前 generation。

每个 active 配置模型必须先通过 `pricingRef`、公开 ID 或 target model 命中 Catalog 定义，candidate config 或远程 Catalog 才能激活。一次请求解析公开模型 ID 后只复用这一个 immutable descriptor；管理员策略可以收紧行为，但 `models[].routes` 不能超出该 descriptor 的 route target 集合。

Catalog route target 是配置与协议选择边界，但 Catalog capability、字段和档位默认不是上游能力拒绝器。`validation: passthrough` 下，Catalog 未列出的新字段或新档位继续发往真实上游；只有安全边界、协议不可表达核心状态、显式管理员策略或真实上游错误可以拒绝。

---

## 4. 一次请求的完整逻辑

### 4.1 入站阶段

1. 识别公共路径和客户端协议；
2. 校验请求体大小；
3. 从 Bearer 或约定的 API key header 中提取客户端凭据；
4. 校验客户端 key、允许模型、路由权限和治理限制；
5. 清理只供网关使用的控制字段，不把它们传给上游；
6. 解析公开模型、目标部署和后端协议；
7. 合并路由默认值、模型默认值和客户端参数，客户端显式值优先；
8. 执行请求字段白名单、黑名单和规范化；
9. 原生路径执行近透明处理，跨协议路径先验证再转换；
10. 用上游专用凭据重建认证头；
11. 调用上游，并在允许的阶段重试。

### 4.2 出站阶段

1. 判断上游返回的是 JSON、SSE 还是错误；
2. 原生成功响应尽量保留协议对象；
3. 跨协议 JSON 响应先验证再转换；
4. 跨协议 SSE 逐事件解析并驱动目标协议状态机；
5. 提取或合并 usage，避免流式事件重复计量；
6. 观察并记录上游实际模型；当前返回体中的 `model` 通常沿用上游值，不保证改回公开模型 ID；
7. 标准化错误，或在满足条件时透传原生错误；
8. 记录请求 ID、延迟、token、成本和终止状态。

### 4.3 客户端取消

客户端断开连接后，应立即取消：

- 等待上游响应头；
- 重试退避；
- SSE 读取；
- 非流式响应体读取；
- 仍在等待的上游请求。

不能因为下游已经断开而让上游生成继续占用额度和并发。

---

## 5. 入站认证与 Header 边界

### 5.1 两套凭据必须隔离

客户端访问网关的凭据和网关访问上游的凭据是两个安全域：

- 入站凭据只用于确认调用者身份和权限；
- 出站凭据由目标上游配置独立生成；
- 任何客户端 `Authorization`、`x-api-key` 或 `api-key` 都不能直接转发给上游；
- 上游返回的 cookie、认证信息和不安全 hop-by-hop header 也不能转发给客户端。

### 5.2 默认阻断的 Header 类型

至少应阻断：

- `authorization`；
- `x-api-key`；
- `api-key`；
- cookie 类 header；
- `host`、`content-length`；
- connection、transfer-encoding 等逐跳 header；
- 名称含 credential、token、secret、password 等敏感模式的 header。

### 5.3 可转发的客户端元数据

Claude Code 和 Anthropic SDK 会发送版本、运行时和 Stainless 生成器元数据。可以按受控前缀转发，例如：

- `x-claude-*`；
- `x-anthropic-*`；
- `x-stainless-*`。

即使匹配允许前缀，只要 header 名表现为凭据或 secret，仍必须拒绝。

请求关联标识可以单独白名单，例如 `x-request-id`、`x-conversation-id`、`x-session-id`。它们用于链路观测，不应参与模型会话状态语义。

---

## 6. 请求清理与参数策略

### 6.1 基础清理

请求体进入协议处理前会进行基础规范化：

- 清理可选控制参数中 JavaScript `undefined`、字符串 `"undefined"` / `"[undefined]"` 等客户端占位值；正文、instructions、工具参数/结果和 JSON Schema 的 enum/default/const 值不按占位值清理；
- 非 Responses 路径仍清理无意义的控制参数 `null`，但保留正文、工具数据和 Schema 中的 `null`；Responses 的其他显式 `null` 状态继续保留；
- 删除网关自己的超时、重试等控制字段；
- 没有有效工具时，删除孤立的 `tool_choice`、`function_call`、`parallel_tool_calls` 等控制项；
- 修复或删除无法与 assistant tool call 对应的 Chat tool message，避免把破损工具历史送到上游；
- 将客户端模型别名替换为目标部署名。

### 6.2 参数策略优先级

字段策略可来自公共路由、模型和上游三个层次：

- 多个非空 allowlist 取交集；
- 任意层的 blocked field 都拥有最高优先级；
- 默认应在遇到不支持参数时返回明确的 `400`；
- 只有显式启用“删除不支持参数”时，才允许静默删除；
- 客户端显式参数应覆盖默认参数，但不能绕过 allowlist 或 blocked field。

推荐默认采用“拒绝”而不是“删除”。删除适合已知无副作用的兼容字段，不适合 reasoning、tools、response format、stop 或状态型字段。

### 6.3 现代模型规范化

常见规范化包括：

- 最终上游为 Chat 时，优先按模型卡 `protocolProfiles` 中的 `request.outputTokenParameter` 选择 `max_tokens` 或 `max_completion_tokens`，目标字段已存在时优先保留它；显式规则不依赖 capability 标签，也不注入推理档位。尚未声明该规则的旧卡保留由 `reasoning` 标签或显式 `reasoning_effort` 触发的 token 参数兼容逻辑；
- `top_logprobs` 存在而 `logprobs` 缺失时，补充 `logprobs: true`；
- `serviceTier` 统一为 `service_tier`；
- Chat 的 `reasoning_effort` 与 Responses 的 `reasoning.effort` 互相映射；
- 某些上游不接受 `xhigh` 时可按明确策略降为 `high`，但不能假设所有模型都允许该降级；
- Responses function/custom/namespace tool 缺少 description 时补充非空描述；
- 原生 Responses 请求中的 `web_search_preview` 及带日期后缀的旧类型可规范化为 Microsoft Foundry Responses 使用的 `web_search`；只按最终上游 URL 是否为 Responses 协议决定是否可发送，不按客户端身份或静态模型 capability 增加门禁；
- `stream_options` 仅在流式 Chat 或 Responses 且上游能够识别时保留。

Chat web search 的路由提升逻辑只在模型没有显式 route override、descriptor 声明 Responses interface 且最终可构造原生 Responses URL 时，把 Chat 请求提升到 Responses，并将 preview 工具名规范化为 `web_search`。模型的显式 route override 始终优先，例如 `* -> chat/completions` 不会被自动提升覆盖。该行为只提供协议兼容，不增加客户端专属门禁，也不预判具体供应商版本是否支持 Web Search；规范化后由真实上游接受或拒绝。

---

## 7. 原生协议能力

### 7.1 原生 Chat Completions

原生 Chat 路径适合：

- 传统 role/message 对话；
- 字符串或数组化文本内容；
- URL 和 data URL 图片；
- function tools、assistant tool calls、tool results；
- `response_format`；
- `reasoning_effort`；
- 上游支持的 logprobs、refusal、audio、reasoning 扩展；
- 多 choice 和供应商自定义 finish reason；
- Chat SSE chunk 与 `[DONE]`。

上述字段是协议层可承载能力，不代表每个模型都接受。模型和上游字段策略仍可收窄能力。

### 7.2 原生 Responses

原生 Responses 是现代 OpenAI item 模型的完整承载路径，适合：

- `message` item；
- `function_call` 与 `function_call_output`；
- custom tool call；
- MCP、computer、local shell 等专用 item；
- web search item；
- reasoning item；
- compaction item；
- namespace、tool search 和 additional tools；
- `previous_response_id`、conversation、store、background 等服务端状态；
- `input_image`、`input_file` 等现代输入；
- `response.created`、item/content part 生命周期、`response.completed`、`response.incomplete` 和失败事件。

这些高级能力只有在上游原生支持且字段策略放行时才成立。尤其是 Azure 上游的内置工具集合可能比 OpenAI 公共接口更窄。

### 7.3 原生 Anthropic Messages

原生 Messages 适合：

- 有序的 `text` content block；
- base64 或 URL `image` block；
- `document`；
- `thinking` 与 `redacted_thinking`；
- `tool_use` 与 `tool_result`；
- `server_tool_use`；
- cache control；
- Anthropic beta；
- `message_start`、`content_block_*`、`message_delta`、`message_stop` 等完整事件序列。

原生不表示完全不改动。Messages 请求仍可能经过 thinking 模式校验、tool choice 规范化、cache control 清洗和 beta allowlist。

---

## 8. Chat Completions 与 Responses 转换

### 8.1 Chat 请求转 Responses

#### 可映射内容

| Chat 语义 | Responses 语义 |
| --- | --- |
| system/developer message | `instructions` |
| user/assistant message | `input` 中的 message item |
| 文本 content part | `input_text` 或对应文本 part |
| `image_url` | `input_image` |
| function tool | Responses function tool |
| assistant `tool_calls` | `function_call` item |
| tool message | `function_call_output` item；content 为字符串或纯文本 part 数组（字符串 part 及 `text`、`input_text`、`output_text` 按原顺序无分隔符拼接为文本，不序列化为 JSON；非文本或带注解的 part 视为有损内容） |
| `max_tokens` / `max_completion_tokens` | `max_output_tokens` |
| `reasoning_effort` | `reasoning.effort` |
| assistant `reasoning_content` | reasoning item 的 `summary_text` |
| `response_format.json_object` | `text.format` JSON object |
| `response_format.json_schema` | `text.format` JSON schema |
| `serviceTier` | `service_tier` |

图片 URL、data URL 和可表达的 `detail` 可以保留到 Responses。

Chat 数组化 content 中的 `input_file` 还有一个单向兼容行为：目标为 Responses 时当前会把该 content part 原样透传。这不是 Chat 标准语义，也不是双向转换；只有目标 Responses 上游本身理解该结构时才可能生效。

#### 不能安全映射的内容

以下字段或结构应拒绝，或仅在有明确策略时删除：

- `n` 或 `best_of` 不为 1；
- legacy message-level `function_call`；
- 非 function 类型的 Chat tool call；
- 音频或混合输出 modality；
- assistant 的 `refusal`、audio；
- 带 citations、annotations、logprobs、cache metadata 的内容；
- 无法在 Responses 中保持语义的 stop、penalty、seed、logit bias 等控制项。

不能把 Chat 多 choice 合并成一个 Responses output，也不能只取第一项而假装无损。

### 8.2 Responses 响应转 Chat

#### 可映射内容

- Responses message 文本转为一个 assistant message；
- `function_call` 转为 Chat `tool_calls`；
- usage 的 `input_tokens`、`output_tokens` 转为 `prompt_tokens`、`completion_tokens`；
- `incomplete.reason = max_output_tokens` 转为 Chat `finish_reason = length`；
- 存在 function call 时结束原因为 `tool_calls`；
- 普通完成转为 `stop`。
- reasoning item 中的 `summary_text` 拼接为 Chat `reasoning_content`。

#### 必须拒绝的内容

- 没有可见 summary 的 reasoning、compaction、web search output；
- reasoning `encrypted_content` 无法进入 Chat；宽松策略可保留 summary 并记录 continuation state 损失，严格策略拒绝；
- custom tool、MCP、computer、shell 等专用 item；
- Tool Search call/output 和位置敏感的 `additional_tools`；
- citations、annotations、logprobs；
- 无法映射的 incomplete reason；
- 需要保留服务端 conversation/cache/store 状态的响应；
- 目标需要多个 choice 的场景；
- `content_filter` 或未知终止原因。

### 8.3 Responses 请求转 Chat

#### 可映射内容

- `instructions` 转为 system/developer 指令；
- 普通 input message 转为 Chat message；
- `function_call` 转为 assistant tool call；
- `function_call_output` 转为 tool message；
- Responses function tool 转为 Chat function tool；
- `max_output_tokens` 转为 `max_completion_tokens`；
- `reasoning.effort` 转为 `reasoning_effort`；
- 受支持的 `text.format` 转为 `response_format`；
- URL 或 data URL 图片转为 `image_url`。
- `service_tier`、`verbosity`、`top_k` 等当前作为顶层扩展字段继续传给 Chat 后端；这属于兼容透传，不是协议等价映射，仍可能被 request policy 或上游拒绝。

#### 必须拒绝的内容

- `previous_response_id`、conversation、store、background、cache state；
- `max_tool_calls` 等 Chat 无等价语义的限制；
- custom tool、MCP、computer、shell、web search 等专用 item；
- `input_file` 或 file-backed image；
- Responses reasoning item 本身；
- compaction item；
- Tool Search 定义、选择、call/output，以及位置敏感的 `additional_tools`；
- orphan、错配、重复或缺失 output 的 function-call history；
- annotations、citations 和内容级 metadata；

注意：如果另一项目采用严格公共交集，应主动拒绝或显式映射上述兼容透传字段，而不是依赖 Chat 上游碰巧接受。

### 8.4 Chat 响应转 Responses

#### 可映射内容

- 第一个且唯一的 Chat choice 转为 Responses message；
- assistant 文本转为 output text；
- function tool call 转为 `function_call` item；
- Chat usage 转为 Responses usage；
- `stop`、`length`、`tool_calls` 转为可表达的 completed 或 incomplete 状态；
- `content_filter` 转为 `status = incomplete`、`incomplete_details.reason = content_filter`（JSON 与 SSE 一致，SSE 以 `response.incomplete` 终止）。
- assistant `reasoning_content` 转为 reasoning item 的 `summary_text`。

#### 限制

- 仅允许一个 choice；
- 数组化 assistant output、audio、refusal、未知 reasoning extension、复杂 logprobs 或供应商 finish reason 不应被静默简化；
- Chat 的 `content_filter` 不能伪装成 Responses 正常完成，必须映射为 incomplete（`content_filter`）。

---

## 9. Chat Completions 与 Anthropic Messages 转换

### 9.1 Chat 请求转 Messages

#### 可映射内容

| Chat 语义 | Messages 语义 |
| --- | --- |
| system/developer message | 顶层 `system` |
| user/assistant 文本 | 对应角色的 `text` block |
| data URL 图片 | base64 `image` block |
| HTTP(S) 图片 | URL `image` block |
| function tool | Anthropic tool definition |
| assistant tool call | `tool_use` block |
| tool message | `tool_result` block |
| `max_tokens` / `max_completion_tokens` | `max_tokens` |
| `stop` | `stop_sequences`（字符串规范化为数组） |
| `top_p` / `top_k` | 同名 Messages 控制字段 |
| `parallel_tool_calls: false` | `tool_choice.disable_parallel_tool_use: true` |

#### 必须拒绝的内容

- 图片 `detail`，因为 Messages 没有完全等价表达；
- `response_format`；
- audio、refusal；
- 只有 `reasoning_effort` 可按目标 Messages profile 转成 effort 并启用 thinking；其他 reasoning 扩展拒绝；
- 多 choice、best-of、seed、logprobs 和采样惩罚；
- 非布尔的 `parallel_tool_calls`；
- legacy `functions` / `function_call`；
- 非 function tool；
- 带结构化 metadata 的文本；
- 无法表示为纯文本的 tool result。

### 9.2 Messages 响应转 Chat

#### 可映射内容

- `text` block 拼接为 assistant 文本；
- `tool_use` block 转为 Chat tool call；
- usage 转为 Chat usage；
- `end_turn`、`stop_sequence` 转为 `stop`；
- `max_tokens` 转为 `length`；
- `tool_use` 转为 `tool_calls`。

thinking 文本可映射为 Chat `reasoning_content`。signature 或 `redacted_thinking` 是独立的 continuation state，不能进入 Chat；宽松策略可输出可见 thinking 并记录 state 损失，严格策略拒绝。

#### 必须拒绝的内容

- `document`；
- signed thinking 或 redacted thinking；
- citations、cache metadata；
- server-side tool block；
- 无法映射的 stop reason；
- 不能保留的 provider metadata。

### 9.3 Messages 请求转 Chat

#### 可映射内容

- 顶层 system 转为 Chat system message；
- user/assistant 文本转为 Chat messages；
- base64/URL image 转为 `image_url`；
- Anthropic tool 转为 Chat function tool；
- `tool_use` 转为 assistant tool call；
- 普通文本 `tool_result` 转为 Chat tool message；
- `max_tokens` 和 `stop_sequences` 转为对应 Chat 字段。

#### 必须拒绝的内容

- `document`；
- file-backed image；
- thinking 和 redacted thinking；
- cache control 与 citations；
- `tool_result.is_error = true`；
- 非文本或复杂 content block 的 tool result；
- `top_k`、output config、service tier、verbosity 等无等价控制；
- 带 `disable_parallel_tool_use` 的 tool choice；
- 非普通 function/custom tool；
- 需要保留的 Messages metadata。

### 9.4 Chat 响应转 Messages

#### 可映射内容

- assistant 文本转为一个或多个 `text` block；
- Chat tool calls 转为 `tool_use` blocks；
- Chat usage 转为 Messages usage；
- `stop` 转为 `end_turn`；
- `length` 转为 `max_tokens`；
- `tool_calls` 转为 `tool_use`。

#### 限制

- 只能处理单一 choice；
- audio、refusal、reasoning extension、annotations、citations、logprobs 不能伪装为普通 text；
- 未知 finish reason 必须拒绝。

---

## 10. Responses 与 Anthropic Messages 转换

Responses 与 Messages 的转换通过双方都能投影到的基础消息与 function calling 交集完成。其能力上限不会高于 Chat 这一中间语义层。

### 10.1 Responses 请求转 Messages

支持：

- `instructions` 和普通文本 input；
- URL/data URL 图片；
- function tool；
- function call 和 function call output；
- 输出 token 上限；
- `stop` 到 `stop_sequences`（字符串规范化为数组）；
- `parallel_tool_calls: false` 到 `tool_choice.disable_parallel_tool_use`；
- `reasoning.effort` 到 Catalog 声明的 Messages effort/thinking 控制；
- `include: ["reasoning.encrypted_content"]` 对应的 thinking signature 响应保留；
- 基础 tool choice 交集。

拒绝：

- 非 effort 的 Responses reasoning 配置与输入 reasoning item；
- structured output `text.format`；
- service tier、verbosity、top-k 等目标无法表达的控制；
- conversation、previous response、store、background、cache state；
- custom tool、MCP、computer、shell、web search item；
- input file；
- citations、annotations、logprobs；
- 非 `max_output_tokens` 的 incomplete reason。

### 10.2 Messages 响应转 Responses

支持：

- 普通 text block；
- `tool_use`；
- 可映射 usage；
- `end_turn`、`max_tokens`、`stop_sequence`、`tool_use` 的有限终止映射。

拒绝：

- document；
- thinking、redacted thinking 和 signature；
- server tool；
- cache control 和 citations；
- 未知 stop reason；
- 不能投影到 Responses 基础 item 的 content block。

### 10.3 Messages 请求转 Responses

支持：

- system 和普通文本 message；
- URL/data URL 图片；
- function tool、tool use 和普通文本 tool result；
- token 上限；
- `stop_sequences` 到 Responses `stop`；
- Catalog 可表达的 effort/thinking 控制。

拒绝范围与 Messages 转 Chat 基本一致，并额外拒绝任何无法在 Responses 中证明等价的 reasoning 或 metadata 语义。

Messages 的 `stop_sequences` 会作为 Responses `stop` 扩展字段保留并交由上游判定。该映射不等于标准 Responses 在所有供应商上都支持停止序列；要求供应商无关语义时应使用原生 Messages。

### 10.4 Responses 响应转 Messages

支持：

- 普通 message/output text；
- function call；
- usage；
- completed、`max_output_tokens` incomplete 和 tool call 的有限结束状态。

拒绝：

- reasoning、compaction、web search；
- custom/MCP/computer/shell item；
- citations、annotations、logprobs；
- conversation/cache/store 状态；
- 未知或不可映射的失败、incomplete reason。

---

## 11. 跨协议能力矩阵

图例：

- “原生”表示只有协议相同路径能完整保留；
- “支持”表示三协议公共交集内可转换；
- “有限”表示仅部分方向或部分形式可转换；
- “拒绝”表示跨协议必须明确报错。

| 能力 | 原生 Chat | 原生 Responses | 原生 Messages | 跨协议结论 |
| --- | --- | --- | --- | --- |
| 普通文本 | 支持 | 支持 | 支持 | 支持 |
| system/developer 指令 | 支持 | 支持 | 支持 | 支持，但角色细节可能归并 |
| URL 图片 | 支持 | 支持 | 支持 | 支持 |
| data URL/base64 图片 | 支持 | 支持 | 支持 | 支持，可能受压缩策略影响 |
| 图片 detail | 支持 | 支持 | 无等价 | Chat/Responses 间支持，转 Messages 拒绝 |
| file-backed image | 取决于扩展 | 支持 | 部分形态 | 跨协议拒绝 |
| input file | 非标准扩展 | 支持 | 无等价 | Chat→Responses 可单向透传；其他跨协议方向拒绝 |
| document block | 无等价 | 无完整等价 | 支持 | 跨协议拒绝 |
| 普通 function tool | 支持 | 支持 | 支持 | 支持 |
| 普通 tool call/result | 支持 | 支持 | 支持 | 支持，结果通常限文本 |
| 并行工具调用 | 支持 | 支持 | 支持 | 调用索引可保留；控制参数并非全方向可保留 |
| custom tool | 无完整等价 | 支持 | 部分 provider 形态 | 跨协议拒绝 |
| MCP | 无等价 | 支持 | 无完整等价 | 跨协议拒绝 |
| computer use | 无等价 | 支持 | provider 专用 | 跨协议拒绝 |
| shell/local shell | 无等价 | 支持 | 无等价 | 跨协议拒绝 |
| web search item | provider 扩展 | 支持 | provider 扩展 | 仅合适的原生路径；跨协议拒绝 |
| structured output | `response_format` | `text.format` | 无通用等价 | Chat 与 Responses 间有限支持 |
| reasoning effort | 支持扩展 | 支持 | thinking 不是同一语义 | Chat 与 Responses 间有限支持 |
| 可见 reasoning 文本 | `reasoning_content` 扩展 | reasoning `summary_text` | thinking 文本 | 有限支持双向投影 |
| reasoning continuation | 无完整等价 | `encrypted_content` | signature/redacted thinking | 仅 Responses/Messages 间按显式 loss policy 处理；Chat 无等价 |
| Anthropic thinking | `reasoning_content` 扩展 | reasoning summary | 支持 | 仅可见文本有限转换，模式与预算不等价 |
| thinking signature | 无等价 | 无等价 | 支持 | 跨协议拒绝 |
| cache control | provider 扩展 | provider 状态 | 支持 | 跨协议拒绝 |
| previous response/conversation | 无原生等价 | 支持 | 无原生等价 | 跨协议拒绝 |
| citations/annotations | 部分扩展 | 支持 | 支持 | 跨协议拒绝 |
| logprobs | 支持 | 部分内容事件 | 无通用等价 | 跨协议通常拒绝 |
| 多 choice | 支持 | 非同一模型 | 非同一模型 | 跨协议拒绝 |
| 音频输出 | Chat 扩展可承载 | 模型相关 | 无通用等价 | 跨协议拒绝 |
| token usage | 支持 | 支持 | 支持 | 支持基本字段映射 |
| 精确 token counting | 非专属端点 | 非专属端点 | `count_tokens` | 仅原生 Messages utility endpoint |
| context compaction | 无专属端点 | `responses/compact` | 无等价 | 仅原生 Responses utility endpoint |

---

## 12. Function Calling 统一语义

### 12.1 三协议公共交集

普通 function calling 是三种协议最可靠的交集：

| 公共概念 | Chat | Responses | Messages |
| --- | --- | --- | --- |
| 工具定义 | `tools[].function` | function tool | `tools[]` |
| 调用标识 | tool call ID | call ID / item ID | tool use ID |
| 工具名 | function name | name | name |
| 参数 | JSON arguments | arguments | input object |
| 工具结果 | tool role message | `function_call_output` | `tool_result` |

### 12.2 调用 ID 与索引

跨协议流式工具调用必须同时维护：

- output index；
- content block index；
- tool call index；
- source item ID；
- source call ID；
- 目标协议 call ID。

这些 ID 不能混为一谈。收到参数 delta 时，工具身份可能尚未出现，因此需要先缓冲参数，等名称和稳定 call ID 可确认后再输出目标事件。

并行调用必须保留稳定索引。连续的 Responses function call 可以聚合为同一个 Chat assistant tool-call turn，但每个 call 的 ID 和参数流必须独立。

### 12.3 工具控制项

只有存在有效工具时才保留 `tool_choice`、`parallel_tool_calls` 等控制项。不同协议的 tool choice 并非全等：

- `auto`、`none`、强制某个普通 function 通常可映射；
- Anthropic 的 `disable_parallel_tool_use` 与 `parallel_tool_calls: false` 在 Messages ↔ Responses、Chat/Responses → Messages 方向有明确映射（见 2.4）；Messages → Chat 方向没有稳定等价，仍按有损字段处理；
- thinking 开启时强制 `any` 或指定工具，某些 Foundry Claude 模型会拒绝，可规范化为 `auto`；
- custom、server、computer、MCP 和 shell tool 必须留在原生协议路径。

---

## 13. Structured Output、Reasoning 与 Metadata

### 13.1 Structured Output

- 原生 Chat 保留 `response_format`；
- 原生 Responses 保留 `text.format`；
- `json_object` 和 `json_schema` 可在 Chat 与 Responses 之间有限双向映射；
- Messages 没有通用等价字段，因此转入 Messages 时应拒绝 structured output；
- 不能把 schema 只放入自然语言提示后宣称协议等价。

### 13.2 Reasoning 与 Thinking 不是同一概念

必须区分：

- Chat `reasoning_effort`：生成控制参数；
- Responses `reasoning.effort`：生成控制参数；
- Responses reasoning item：输出生命周期中的专用 item；
- Anthropic thinking block：具有内容块、预算、模式和可能的 signature；
- redacted thinking：不能反向构造的受保护内容。

Chat `reasoning_effort`、Responses `reasoning.effort` 与目录声明的 Messages effort 属于有限控制交集。客户端显式请求 Messages thinking/effort 并路由到 Responses 时，代理会请求 `reasoning.summary="auto"` 和 `include: ["reasoning.encrypted_content"]`，以同时保留可见 summary 与可续传状态；上游仍可能只返回 summary、只返回 encrypted state，或两者均为空。

输出侧只投影上游实际返回的可见内容：Chat `reasoning_content`、Responses `summary_text` 与 Messages thinking 文本可以互转。`encrypted_content`、thinking signature 和 redacted thinking 属于 continuation state，不得伪造；目标协议无法承载时必须按严格/宽松 loss policy 处理。

### 13.3 Metadata

metadata 应按“默认不承诺跨协议无损”处理：

- 原生路径可以按字段策略保留；
- Messages metadata 在跨协议路径明确不支持；
- Chat 与 Responses 的不透明 metadata 即使能够被转发，也不代表响应阶段可还原；
- citations、annotations、cache metadata 和 provider metadata 必须经过专门映射，否则应拒绝；
- request ID、session ID 等链路 header 是观测信息，不是模型协议 metadata。

---

## 14. SSE 流式协议

### 14.1 SSE 解析要求

流处理器应支持：

- LF 和 CRLF 分隔；
- 一个事件包含多个 `data:` 行；
- UTF-8 多字节字符被网络 chunk 拆开；
- 最后一个事件没有尾随换行；
- 原生流保留完整原始 frame，包括未解释的 `event`、`id`、`retry` 等字段；
- 跨协议流只拼接并解释 `data:` 行，事件类型依赖 JSON payload 内的 `type`，不读取 SSE 的 `event`、`id` 或 `retry` 语义；
- 原生流和跨协议流统一按单事件原始字节数限制为 8 MiB（包含分隔符），在 UTF-8/JSON 解码前检查；
- backpressure，不能无限缓存慢客户端数据；
- 客户端断开后取消上游 reader。

网络 chunk 不是协议事件边界，不能按每次读取直接解析 JSON。
完整事件位于单个 chunk 时保留零拷贝视图；跨 chunk 的事件使用独立、按需指数扩容的字节缓冲，容量不超过事件上限，不逐个保留网络碎片。
事件输出后交出缓冲所有权，后续事件不得覆盖已输出的字节或长期复用旧的大缓冲。
8 MiB 是单事件原始字节限制，不是包含输出字符串、JSON 对象和下游写缓冲的进程总内存限制。

### 14.2 三种源协议的成功终态

| 源协议 | 合法成功或完整终态 |
| --- | --- |
| Chat | `[DONE]`，或至少一个 choice 出现非空最终 `finish_reason`；当前任一证据都可判定完整 |
| Responses | `response.completed` 或 `response.incomplete` |
| Messages | `message_stop` |

Responses 的 `response.failed` 和 provider error 是失败终态。Messages 收到 `[DONE]` 不能当作合法 `message_stop`。

终端标记之后的额外事件应忽略，避免重复 usage、重复 tool call 或二次完成。

### 14.3 原生流

协议相同时尽量保留原始 SSE frame，同时旁路观察：

- 首字节；
- idle timeout；
- 最大流持续时间；
- usage；
- provider error；
- 最终完成证据；
- 客户端取消。

Responses 原生错误透传启用时，对缺少 `type` 的嵌套错误或缺少有效 `sequence_number` 的 `error` / `response.failed` 事件，代理只补齐这些字段，保留错误内容及其他 SSE 字段；合法的原生错误帧仍按原始字节透传。补齐的序号接续已转发事件的最大有效序号；对于未带序号的事件按事件数量递增。其他原生事件不作此兼容处理。

只有在第一个上游 chunk 到达之前才允许自动重试。一旦向客户端写出任何流内容，就不能重放请求。

### 14.4 跨协议流

跨协议流不是文本替换，而是状态机转换：

#### 目标为 Chat

1. 生成 `chat.completion.chunk`；
2. 输出 role、content 或 tool call delta；
3. 输出带 `finish_reason` 的最终 chunk；
4. 输出 `data: [DONE]`。

#### 目标为 Responses

1. 生成 `response.created`；
2. 生成 `response.in_progress`；
3. 生成 output item added；
4. 生成 content part 或 function arguments delta；
5. 生成 item/content done；
6. 生成 `response.completed` 或 `response.incomplete`；
7. 按目标客户端约定结束数据流。

#### 目标为 Messages

1. 生成 `message_start`；
2. 生成 `content_block_start`；
3. 生成 text/tool/thinking 可支持类型的 delta；
4. 生成 `content_block_stop`；
5. 生成带 stop reason 和 usage 的 `message_delta`；
6. 生成 `message_stop`；
7. 不发送 `[DONE]`。

### 14.5 流式错误

如果错误发生在任何下游数据写出之前，可以返回正常 HTTP 错误状态。如果流已经开始，HTTP 状态通常已经是 `200`，此时必须用目标协议的错误事件结束：

- Chat：输出错误 SSE，并以 `[DONE]` 关闭；
- Responses：输出带接续 `sequence_number` 的 `event: error`；
- Messages：输出 Anthropic `event: error`，不能伪造 `message_stop`。

错误分类映射：

- Messages 客户端的 `error.type` 必须是 Anthropic 错误类型。已是 Anthropic 类型时原样保留；否则按 `code` 优先、`type` 其次映射：`no_capacity`/overload → `overloaded_error`，`insufficient_quota` → `billing_error`，`rate_limit_exceeded`/`too_many_requests` → `rate_limit_error`，超时 → `timeout_error`，认证/权限/未找到/无效请求类错误映射到对应类型，其余为 `api_error`。
- 上游流内 provider 错误没有 `code`（例如 Anthropic 只有 `error.type`）时，以该 type 作为 code，使 Chat/Responses 客户端仍能看到 `overloaded_error` 等原始分类。
- Chat 错误帧顶层 `code` 对流内 provider 错误为 `UPSTREAM_PROVIDER_STREAM_ERROR`；`retryable` 仅表示客户端是否可稍后重试（容量、限流、超时、服务端错误为 `true`）。代理不会在下游已开始输出后自动重试。

流提前 EOF、空流或缺失终态不能被转换为成功：

- 完全没有可写数据的流：根据原生或 shim 处理路径，当前可能表现为 `UPSTREAM_EMPTY_STREAM` 或 `UPSTREAM_INCOMPLETE_STREAM`；
- 缺失终态：`UPSTREAM_INCOMPLETE_STREAM`；
- 不可转换事件：`unsupported_protocol_shim_stream`。

所有 Responses 源流都必须提供 `response.completed` 或 `response.incomplete`，不只影响由 Codex 发起的请求。Codex 目录发布开关不会改变这条协议终态规则；output-done 事件或连接关闭不能单独证明 response 已完成。

---

## 15. Finish Reason 与 Stop Reason

### 15.1 可转换交集

| Chat | Responses | Messages | 含义 |
| --- | --- | --- | --- |
| `stop` | completed | `end_turn` 或 `stop_sequence` | 正常结束 |
| `length` | incomplete: `max_output_tokens` | `max_tokens` | 达到输出上限 |
| `tool_calls` | function call output lifecycle | `tool_use` | 等待工具结果 |
| `content_filter` | incomplete: `content_filter` | 不可安全转换 | 被内容过滤终止 |

`stop_sequence` 转到 Chat 后只能表示为 `stop`，精确触发序列和细分原因不一定保留。

### 15.2 不可安全转换

以下终止原因不应伪装成普通成功：

- Chat `content_filter`（目标为 Messages 时；转 Responses 时按 incomplete 表示）；
- Anthropic `pause_turn`；
- Anthropic `model_context_window_exceeded`；
- Responses 非 `max_output_tokens` 的未知 incomplete reason；
- 任一供应商自定义或未知 reason。

遇到这些情况应返回协议 shim 响应错误，或在流内发送目标协议错误事件。

---

## 16. Usage、Token 与成本语义

### 16.1 基本 usage 映射

| Chat | Responses | Messages |
| --- | --- | --- |
| `prompt_tokens` | `input_tokens` | `input_tokens` |
| `completion_tokens` | `output_tokens` | `output_tokens` |
| `total_tokens` | 输入加输出 | 输入加输出 |

Anthropic cache read/create token 在投影到其他协议时可合并到输入 token，并尽可能保留 cached token breakdown。不能在总量中遗漏 cache token，也不能重复相加。

### 16.2 流式 usage 去重

同一 usage 可能出现在：

- Messages `message_start`；
- 中间 delta；
- 最终 message/response event；
- Chat 最后一个 chunk。

网关必须合并同一请求的增量，并只记账一次。目标响应可按目标协议允许的形式输出 usage，但内部成本统计不能因多事件重复计费。

### 16.3 缺失 usage

如果上游不返回 usage：

- 不应伪造 usage 字段回传客户端；
- 可以为治理和成本做本地估算；
- 估算必须标记为估算值；
- 文本字节数除以固定系数只能用于近似统计，不能充当精确 tokenizer；
- base64、图片和音频数据应从普通文本估算中排除。

### 16.4 Anthropic Token Counting

`POST /v1/messages/count_tokens` 的语义是由原生 Messages 上游执行精确计数：

- 后端必须解析为 Messages；
- 可以使用显式 count 路径，也可以从原生 `/messages` 安全派生；
- 非 Messages 后端在调用上游前返回 `400`；
- 未配置且无法安全派生时返回 `501`；
- 上游必须返回非负整数 `input_tokens`；
- 错误响应结构返回 `502`；
- token counting 不计作一次普通生成 usage。

不能用 Chat/Responses shim 或字符估算模拟这个端点。

---

## 17. Responses Compaction

`POST /v1/responses/compact` 是 Responses 原生 utility endpoint：

- 后端必须解析为原生 Responses；
- 可以显式配置 compact 路径，也可以从 `/responses` 安全派生；
- 非 Responses 后端在调用前返回 `400`；
- 未配置且无法派生时返回 `501`；
- 响应必须表明它是 compaction 对象，并包含 output 数组和 usage 对象；
- 响应结构无效时返回 `502`；
- compaction item 原生保留，不能转换成普通 Chat messages 或 Anthropic Messages。

另一个项目如果要支持 Codex 的长上下文工作流，应把 compaction 作为独立协议能力实现，而不是在代理中自行摘要并冒充原生 compaction。

---

## 18. 模型发现与格式协商

显式 `format` 优先于 User-Agent。未知 `format` 返回 `UnsupportedModelCatalogFormat`；显式请求或客户端 User-Agent 命中已关闭的 Claude Code/Codex 目录时返回 `ClientCatalogDisabled`，不会静默回退成另一种目录格式。普通 Anthropic SDK 仍按 Anthropic 格式协商。

### 18.1 默认 OpenAI 模型目录

普通 OpenAI SDK 或没有特殊信号的客户端访问 `/v1/models` 时，返回 OpenAI 风格：

- 顶层 `object = list`；
- `data` 为模型数组；
- 模型至少包含稳定公开 ID；
- 只列出已启用且当前 API key 有权访问的模型。

### 18.2 Anthropic 模型目录

以下任一信号可请求 Anthropic 风格目录：

- `format=anthropic`；
- `format=messages`；
- 请求包含 `anthropic-version`；
- User-Agent 表明是 Anthropic SDK 或 Claude 类客户端。

Anthropic 目录使用 Anthropic 客户端可理解的模型对象形状。普通 Anthropic SDK 可以看到较广的可访问模型集合，不应被误识别为 Claude Code 专用模式。

### 18.3 Claude Code 模型目录

以下信号进入 Claude Code 协商：

- `format=claude-code`；
- User-Agent 中同时出现 `claude` 与 `code` / `cli` 关键词，或出现组合关键词 `claudecode` / `claudecli`。

目录只能包含同时满足以下条件的模型：

1. 模型已启用；
2. 当前 API key 有权访问；
3. 模型显式标记为 Claude Code 兼容；
4. 公共 Messages 路由已启用；
5. 模型最终解析为原生 Messages（推荐），或管理员已在 Harness 中显式选择协议转换；
6. 原生时上游最终路径确实是 Messages；转换时最终路径是已解析的目标协议路径（如 Chat）。

客户端识别只负责选择目录格式，不能把任意模型自动变成 Claude Code 兼容模型。

管理端 Harness 页使用后端对当前未保存配置的路由解析结果生成候选列表。目录成员必须始终是当前可路由模型的子集；已选模型若因模型、上游或公共 route 被禁用而失效，配置保存会被拒绝。

Harness 原生路由覆盖：Model Catalog 没有为模型声明原生 `messages` / `responses`（例如只声明 `chat/completions` 的 DeepSeek V4.1 Flash）时，选择该模型会写入 `models[].clientNativeRoute.claudeCode` / `.codex = true`。该标记只在模型同时是对应客户端的 Harness 成员时生效：Claude Code 覆盖 `messages`，Codex 覆盖 `responses`，两者都优先于 `models[].routes`，并跳过针对该路由的 Catalog 接口/路由目标检查；最终上游 URL 仍必须来自 `upstreams[].routes` 中的同名路由，协议仍由最终 URL 决定。`messages/count_tokens` 与 `responses/compact` 随各自协议一起覆盖。模型被移出 Harness 后标记不再生效（界面同时删除它），`models[].routes` 与 Catalog 路由规则恢复。该覆盖按公共路由和模型生效，并非只对 Codex / Claude Code 客户端生效；它不修改 `models[].routes`、`upstreams[].routes` 或 Model Catalog，也不放宽模型禁用、上游不可用、公共路由关闭或图片模型等其他资格检查。

Harness 协议转换：上游没有原生 `messages` / `responses` 路由、最终 URL 解析为其他文本协议（如 `chat/completions`）时，管理员可在 Harness 中把该模型选为“可选择 - 需转换”，写入 `models[].clientConversion.claudeCode` / `.codex = true`。该标记只在模型同时是对应客户端的成员时生效，且被 `clientNativeRoute` 压过；它不改变路由解析，只允许“最终协议不是原生”这一项资格检查通过，移出 Harness 后界面同时删除它。资格预览以 `compatibility.protocolShim.rejectLossyRequests` 为门禁：该开关开启（运行时 `!== false`）时，Claude Code / Codex 通常携带的有损字段会被 400 拒绝，所以预览返回 `CONVERSION_BLOCKED_BY_POLICY` 并拒绝保存。转换沿用 shim 的既有边界：Codex（Responses → Chat）不转发 `prompt_cache_key`、`include`、`reasoning.summary`、`previous_response_id`、`custom`/`web_search` 工具和 input 中的 reasoning item；Claude Code（Messages → Chat）不转发 `thinking`、`metadata`、`cache_control`；`responses/compact` 与 `messages/count_tokens` 保持协议专属，不可用。转换成员的 Codex 目录条目不声明 freeform `apply_patch` 与托管搜索。分类依据配置证据：“可选择 - 原生协议”仅包含已配置路由本身解析为原生协议的模型（含已启用的原生路由覆盖）；Catalog 未声明原生、但可转换的模型归入“可选择 - 需转换”，即使上游声明了原生路由（路由声明不证明服务商支持该模型），成员可一键切换为原生路由覆盖。仅当转换不可用时，覆盖才归入“原生协议”。

### 18.4 Codex 模型目录

以下信号进入 Codex 协商：

- `format=codex`；
- 非空 `client_version` query；
- User-Agent 含独立的 `codex` 或 `codexcli` 关键词。

返回 Codex 使用的 `{ "models": [...] }` 形状。目录只能包含：

1. 已启用且当前 key 可访问；
2. 显式标记为 Codex 兼容；
3. 公共 Responses 路由已启用；
4. 最终解析为原生 Responses（推荐），或管理员已在 Harness 中显式选择协议转换；
5. 是文本生成模型：Catalog 接口含 chat/completions、responses 或 messages，且输出含文本；文生图、文生视频、TTS、ASR/转写、Realtime、Embedding 等模型不可选择（Claude Code 同样适用）。

Codex 模型元数据可包括：

- `slug` 与展示名；
- context window；
- 默认 reasoning level；
- 支持的 reasoning levels；
- 是否支持 verbosity；
- 是否支持图片输入；
- 是否支持 web search；
- 是否支持并行工具；
- 是否使用 Responses lite。
- 非空 `base_instructions`，或等价的 `model_messages.instructions_template` 指令来源。

Codex `0.153.2` 严格反序列化顶层 `{ "models": [...] }`，并要求 `upgrade` 等无默认字段存在，同时要求每个模型提供上述指令来源。代理输出兼容的可空字段和简短默认指令；`models[].codex.baseInstructions` 可覆盖默认值。这些目录字段是客户端能力声明，不应替代请求阶段的实际上游能力校验。

输入模态优先取 Catalog 的显式 `inputModalities`，仅发布 Codex 支持的 text/image 类型；旧卡缺少或清空模态元数据时才回退到 `vision` 标签。推理档位优先使用显式 Codex 配置和 Responses profile，保留必要的客户端兼容默认值，但不将其写回模型卡当作供应商事实。并行工具、托管搜索和编码专用工具提示仍取有效能力标签；原生路由和媒体模型资格边界不变。

### 18.5 格式协商优先原则

建议采用以下优先级：

1. 显式 `format` 查询参数；
2. Codex `client_version` query；
3. 明确的专用客户端 User-Agent；
4. Anthropic 协议 header；
5. 默认 OpenAI 格式。

User-Agent 匹配不区分大小写，并按非字母数字字符拆分关键词；`-`、`_`、空格和任意版本后缀不会影响识别，也不会把 `mycodexproxy` 这类普通子串误判为 Codex。`client_version` 只要求非空，不绑定某个版本值。这些信号只选择目录表示，不能作为认证或授权依据，也不能绕过模型访问控制或 Harness 资格校验。

---

## 19. OpenAI SDK 与通用客户端适配

### 19.1 OpenAI SDK

OpenAI SDK 可以选择两条独立线路：

- `/v1/chat/completions`：适合传统消息与 function calling；
- `/v1/responses`：适合现代 item、reasoning、内置工具和会话状态。

最佳实践是让模型使用与其上游相同的原生协议：

- 原生 Chat 模型由 Chat 客户端调用；
- 原生 Responses 模型由 Responses 客户端调用；
- 只有在客户端无法升级时，才用 shim 提供基础兼容。

### 19.2 通用 OpenAI-compatible 客户端

通用客户端通常只关心：

- Base URL 以 `/v1` 结束；
- Bearer 或 API key 认证；
- `/v1/models`；
- Chat JSON/SSE；
- 标准错误状态。

网关不应根据模糊 User-Agent 猜测客户端想使用哪种生成协议。生成协议由客户端访问的公共 endpoint 决定，模型路由只决定上游协议。

### 19.3 兼容性提示

- 使用 Chat SDK 调 Responses 后端时，不要暴露 Responses-only model capability；
- 使用 Responses SDK 调 Chat 后端时，禁止发送 conversation、previous response、内置工具和现代 item；
- 客户端若依赖供应商原生错误体，应显式开启仅限原生路径的错误透传；
- 不要因为模型目录声明支持 vision 或 reasoning，就默认所有 shim 路径也支持。

---

## 20. Anthropic SDK 适配

Anthropic SDK 的完整路径是：

```text
Anthropic SDK -> /v1/messages -> 原生 Messages 上游
```

主要适配点：

- 接受 `x-api-key` 或网关定义的 Bearer 认证；
- 保留 `anthropic-version`；
- 按上游类型处理 `anthropic-beta`；
- 原生保留 ordered content blocks；
- 原生保留 Messages SSE 生命周期；
- `/v1/messages/count_tokens` 仅绑定原生 Messages；
- 客户端凭据不会被转发为上游凭据。

如果 Messages 路由到 Chat 或 Responses，普通文本和基础 function calling 可以转换，但 SDK 用户不应再期待 document、thinking、cache、server tool 或完整 stop reason。

---

## 21. Claude Code 适配

### 21.1 必须满足的生产路径

```text
Claude Code -> /v1/messages -> 原生 Anthropic Messages 上游
```

模型必须显式标记为 Claude Code 兼容，并在配置校验阶段证明最终路由是原生 Messages（推荐），或管理员已显式选择协议转换。只要目标模型、route key、上游路径或公共 route 中任一项不满足，就不应进入 Claude Code 专用目录。

### 21.2 客户端配置原则

- Base URL 指向网关根地址；
- 客户端认证 token 使用网关 API key；
- 可以启用 gateway model discovery；
- 模型目录通过 Claude Code User-Agent 或 `format=claude-code` 协商；
- 上游部署名由网关映射，客户端继续使用稳定公开模型 ID。

### 21.3 Header 兼容

Claude Code 会发送 `x-claude-*`、`x-anthropic-*`、`x-stainless-*` 等版本和运行时元数据。应允许安全元数据通过，同时继续屏蔽任何 credential-like header。

### 21.4 Anthropic Beta

Beta 策略应区分上游：

- 直连 Anthropic 时，为向前兼容可以保留未知 beta token；
- Azure/Foundry Claude 上游使用经过验证的 allowlist；
- allowlist 可包含 fine-grained tool streaming、interleaved thinking、context management 等已验证能力；
- 被过滤的 beta 应写入结构化观测信息，便于发现客户端升级带来的新需求。

### 21.5 为什么不能依赖 shim

Claude Code 不只是普通聊天客户端。它可能依赖：

- ordered content block；
- tool use/result 的精确顺序；
- thinking 与 signature；
- cache control；
- beta 能力；
- Messages 原生 stop reason；
- 严格的 `message_stop` 生命周期。

这些语义不能由 Chat 或 Responses 稳定重建。因此 shim 可以用于简单人工请求兼容，但不能作为 Claude Code 的生产能力声明。

---

## 22. Codex CLI 适配

### 22.1 必须满足的生产路径

```text
Codex CLI -> /v1/responses -> 原生 OpenAI Responses 上游
```

模型必须显式标记为 Codex 兼容，并证明最终 route 和上游路径都是原生 Responses。

### 22.2 客户端 provider 原则

Codex 自定义 provider 应满足：

- Base URL 以 `/v1` 结束；
- wire API 使用 `responses`；
- 使用网关 API key，而不是要求 OpenAI 官方认证；
- 当前能力不声明 WebSocket；
- 模型目录从 `/v1/models` 的 Codex 格式读取。

### 22.3 Codex 依赖的关键语义

- Responses item 生命周期；
- stable item/call ID；
- reasoning item；
- function call arguments 增量；
- agent message；
- `response.completed` 或 `response.incomplete`；
- provider failure 不能被伪装为正常完成；
- 长上下文场景可能使用原生 compaction。

### 22.4 严格流终止

Codex 客户端要求不能把连接 EOF 或只有 `output_item.done` 当作完整成功，必须看到 Responses 的明确终态。网关把这项要求作为 Responses 协议不变量，对所有 Responses 源流实施，不依赖 Codex 目录开关或单个请求的 User-Agent。当前会拒绝缺少完成事件或包含上游失败的流，但尚未额外验证完成事件之前必须出现 active output item；另一项目若把 item 生命周期完整性作为 Codex 契约，应补上这项状态机门禁。

### 22.5 不支持 WebSocket 的含义

当前兼容面是 HTTP JSON 与 SSE。客户端 provider 必须关闭 WebSocket 能力声明。不能因为 Responses HTTP 已支持，就自动宣称 Responses WebSocket 可用。

---

## 23. Anthropic on Azure / Foundry 适配

### 23.1 Endpoint 与 Host

Azure/Foundry 上的 Claude Messages 通常使用 `/anthropic/v1/messages` 数据面，并使用 `*.services.ai.azure.com` 主机。普通 Azure OpenAI Chat、Responses 和 GPT Image 通常使用 `*.openai.azure.com` 主机。

如果只提供 Azure resource name，网关可根据目标协议推导 host 类型；如果显式指定 host 类型，则以显式值为准。

### 23.2 认证差异

| 上游类型 | API key header | AAD scope |
| --- | --- | --- |
| Azure OpenAI Chat/Responses/Image | `api-key` | 上游配置的认知服务 scope |
| Foundry Claude Messages | `x-api-key` | `https://ai.azure.com/.default` |

Messages 请求缺少 `anthropic-version` 时，应补充稳定版本，例如 `2023-06-01`。

### 23.3 Thinking 模式校验

不同 Claude 模型接受的 thinking 类型不同，可能包括 manual enabled 或 adaptive。建议：

- 仅对已知模型能力执行严格校验；
- 未知部署别名保持透传，除非管理员显式声明允许类型；
- 手动 thinking 与强制工具选择冲突时，可按已验证策略把 `any` 或指定工具改为 `auto`；
- adaptive thinking 不应套用 manual thinking 的规则；
- 不得伪造或删除 thinking signature 后继续跨协议响应。

### 23.4 Cache Control 清洗

Foundry Claude 的 cache control 应只保留：

- 合法放置位置；
- `ephemeral` 类型；
- 上游支持的 TTL，例如 `5m` 或 `1h`；
- 明确支持的字段。

清洗只处理协议包裹层和内容块；工具 `input_schema` 和 `tool_use.input` 中即使有同名 `cache_control`，也作为业务数据保留。跨协议路径按有损转换策略处理无法表达的缓存控制。

---

## 24. 图片输入处理

### 24.1 支持的输入形态

协议转换共同支持的图片交集主要是：

- HTTP(S) URL；
- data URL；
- Anthropic base64 source；
- Chat `image_url`；
- Responses `input_image`。

### 24.2 内联图片策略

可以对内联 base64 图片执行：

- 最大字节数限制；
- 最大长边缩放；
- JPEG 或 WebP 重编码；
- quality 控制；
- 压缩失败时按策略保留原图或拒绝。

启用压缩后只能称为“协议语义保留”，不能称为“图片 payload 无损”。

### 24.3 远程图片策略

当前逻辑能确认的控制是：

- 是否允许远程图片；
- 允许的 host 列表。

即使配置中出现远程图片 MIME allowlist、最大下载量或下载超时，当前数据路径也不会主动下载远程资源，因而不会执行这些检查；它们不能被视为已生效的安全控制。

仅做 URL allowlist 不等于安全下载代理。另一个项目若要主动下载远程图片，还必须实现：

- DNS rebinding 防护；
- 私网、回环、link-local 和 metadata endpoint 拦截；
- 重定向次数与跨 host 校验；
- MIME sniffing；
- 下载字节上限；
- 超时；
- 解压炸弹与像素上限；
- 每次重定向后的地址重新校验。

当前协议能力不应宣称已经执行远程图片下载、MIME 或下载大小校验。

### 24.4 跨协议媒体限制

- file-backed image；
- Responses `input_file` 转向 Chat 或 Messages 时拒绝；Chat content 中的 `input_file` 仅在目标为 Responses 时按非标准扩展单向透传；
- Anthropic document；
- 音频输入/输出；
- 需要供应商文件 ID 的内容；
- 带专有 annotation 或 cache metadata 的图片。

---

## 25. 图片生成协议

### 25.1 公共入口

客户端使用 OpenAI 风格 `POST /v1/images/generations`。图片生成不进入三文本协议 shim，而是根据模型和最终上游路径选择图片 adapter。

### 25.2 GPT Image 类上游

典型适配：

- 目标 deployment 已在 URL 中时，删除 body 中的模型别名；
- `quality: standard` 映射为 `medium`；
- `quality: hd` 映射为 `high`；
- 删除上游不支持的 `style`；
- 删除不再由该接口接受的 `response_format`；
- 对 `n`、size、quality 执行模型和上游策略。

### 25.3 Black Forest Labs 类上游

典型适配：

- `size: WIDTHxHEIGHT` 拆为 `width` 和 `height`；
- 路由到 `/providers/blackforestlabs/v1/{deployment}` 类路径；
- 删除不支持的 background、input fidelity、moderation、output compression、partial images、response format、stream、style、user 等字段。

### 25.4 MAI Image 类上游

代理将 `model` 映射为部署名，把 `size: WIDTHxHEIGHT` 拆为 `width` 和 `height`，再转发到 `/mai/v1/images/generations`。

`MAI-Image-2.7` 和 `MAI-Image-2.7-Flash` 的生成请求不转发 `response_format`，以避免上游返回 `400 Invalid parameters: response_format`。[MAI 生成接口](https://learn.microsoft.com/azure/foundry/foundry-models/how-to/use-foundry-models-mai-image#api-endpoints) 在 `data[].b64_json` 中返回 Base64 编码的 PNG，即使客户端指定 `response_format: "url"` 也不返回图片链接。

### 25.5 数量与尺寸限制

图片策略应在调用前验证：

- `n` 为正整数；
- 不超过网关或模型允许的最大数量，当前默认上限为 4；
- size 属于允许集合；
- quality 属于允许集合。

不支持的图片字段默认应明确拒绝；只有确认无副作用时才可删除。

### 25.6 当前边界

当前没有公共的 image edit、variation、multipart upload 或图片流式生成协议。不能把文生图 endpoint 的存在扩展解释为完整 OpenAI Images API。

---

## 26. 错误模型

### 26.1 默认标准化错误

默认错误 envelope 应至少包含：

- 人类可读 message；
- type；
- code；
- 是否可重试；
- proxy request ID；
- 适用时的 upstream status；
- 安全的 detail。

### 26.2 关键错误分类

| 场景 | HTTP 或流语义 | 建议 code |
| --- | --- | --- |
| 缺少或无效客户端 key | `401` | 认证错误 |
| 模型无权访问 | `403` | 模型访问拒绝 |
| 模型或 route 不存在 | `404` | 模型不存在 / route disabled |
| 请求体过大 | `413` | 请求体限制 |
| 参数被策略禁止 | `400` | `UnsupportedParameter` |
| 后端协议无法识别 | `400` | `UNSUPPORTED_PROTOCOL_ROUTE` |
| shim 请求不可无损转换 | 严格模式为 `400`；兼容模式继续并告警 | `UnsupportedProtocolShim` |
| shim JSON 响应不可无损转换 | 严格模式为 `502`；兼容模式继续并告警 | `UnsupportedProtocolShimResponse` |
| shim SSE 事件不可转换 | 严格模式在已开流时发送目标协议错误事件；兼容模式继续并告警 | `unsupported_protocol_shim_stream` |
| token counting 非原生 Messages | `400` | `TokenCountingNotSupported` |
| compaction 非原生 Responses | `400` | `ResponseCompactionNotSupported` |
| utility route 未配置 | `501` | 对应 NotSupported |
| utility 响应结构错误 | `502` | Invalid upstream response |
| 上游 HTTP 失败 | 通常保留有意义的上游状态 | `UPSTREAM_*` |
| HTTP 200 但 payload 声明失败 | 默认标准化为 `502`；显式原生错误透传时可保留 `200` 和原始 body | `UPSTREAM_PROVIDER_RESPONSE_ERROR` 或原生错误体 |
| 完全无数据或无可识别事件的流 | `502` 或流错误 | 当前可能为 `UPSTREAM_EMPTY_STREAM` 或 `UPSTREAM_INCOMPLETE_STREAM` |
| 流提前结束 | `502` 或流错误 | `UPSTREAM_INCOMPLETE_STREAM` |

### 26.3 原生错误透传

只有同时满足以下条件时才可以透传供应商原生错误：

1. 客户端协议与上游协议相同；
2. 没有经过 shim；
3. route 或 upstream 显式启用 native error passthrough；
4. 响应 header 在安全 allowlist 中。

可保留 HTTP status、content type、retry-after、request ID 和原始错误 body。网络错误、代理自身错误和 shim 错误始终标准化。

跨协议不能透传原生错误，因为错误 body 本身也属于源协议，客户端可能无法解析。

---

## 27. 重试、超时与可靠性

上游 HTTP 重定向不属于自动跟随或重试范围。最终配置 URL 返回 3xx 时，文本/图片公共 HTTP 通道返回
`502 / UPSTREAM_REDIRECT_NOT_ALLOWED`，不把凭据或请求体转发到 Location 指定的位置，即使目标同源。

SSE 的 8 MiB 上限按单个原始事件的字节数计算（包含事件分隔符），在 UTF-8/JSON 解析前检查；
不把多个合法事件合并在一个网络 chunk 的总大小误当作单事件大小。观察到源协议终态后不再解释尾随内容。
正常终态、解析/写入异常和客户端取消都必须取消或结束上游读取并释放 reader。

### 27.1 可重试场景

典型可重试状态包括：

- `408`；
- `409`；
- `425`；
- `429`；
- `500`、`502`、`503`、`504`；
- DNS、连接重置、临时网络失败；
- 明确属于可重试阶段的 timeout。

退避应使用带 jitter 的指数策略，并受总时间和最大次数限制。

### 27.2 流式重试边界

流式请求只能在首个上游 chunk 到达前重试。首 chunk 到达后：

- 请求可能已经产生副作用或 token 消耗；
- 下游可能已看到部分文本或 tool call；
- 重放会造成重复输出、重复工具调用或重复计费。

因此首 chunk 后只能发送流错误或断开，不能自动重新请求。

### 27.3 超时层次

应分别控制：

- 等待响应头超时；
- 首字节超时；
- 流 idle timeout；
- 最大流持续时间；
- 非流式 body 读取超时；
- 重试总预算；
- 客户端可请求的超时上限。

这些网关控制值不能原样传给模型上游。

---

## 28. 治理对协议行为的影响

治理不改变协议转换本身，但会改变客户端看到的可用性和错误：

- API key 对模型的 allowlist；
- 并发限制；
- RPM；
- TPM；
- 按时间窗口的预算；
- soft limit 与 hard limit；
- usage 和成本持久化。

模型目录必须使用与实际请求相同的授权过滤，避免客户端看到无权调用的模型。

本地 token 估算只适合治理兜底，不得用于实现 Anthropic `count_tokens` 或向客户端承诺精确计费。

---

## 29. 当前明确不覆盖的协议

以下接口或能力当前不属于已支持公共协议面：

- Gemini 原生协议；
- embeddings；
- audio、speech、transcription 的独立端点；
- files 与 multipart upload；
- batches；
- assistants/threads/runs；
- fine-tuning；
- image edit 和 variation；
- Responses WebSocket；
- 跨协议 token counting；
- 跨协议 Responses compaction；
- 自动模型 fallback；
- 自动 cooldown 和主动健康路由；
- 远程图片下载代理；
- 所有模型统一的精确 tokenizer；
- 把 capability catalog 自动当作请求级强校验器。

存在配置字段或模型 metadata 不代表运行时已经实现对应能力。能力声明、路由可达性、请求策略和真实上游支持必须分别验证。

---

## 30. 供另一项目采用的目标架构

### 30.1 建议的逻辑组件

另一个项目至少应划分以下逻辑职责：

1. 客户端协议识别：由 endpoint 决定生成协议，由 query/header/User-Agent 协商模型目录格式；
2. 身份与权限：解析客户端 key、模型权限和治理额度；
3. 模型目录：公开 ID、部署映射、能力声明和客户端兼容标记；
4. 路由编译：把“客户端 route + 模型 + 上游”解析为唯一后端协议和 URL；
5. 原生策略层：同协议近透明处理；
6. shim 验证器：在转换前后识别不可表达语义；
7. 请求转换器：只处理已验证的公共交集；
8. JSON 响应转换器：重建目标 envelope 和 usage；
9. SSE 状态机：逐事件维护 item、block、call ID、usage 和终态；
10. Header/认证边界：彻底隔离入站和出站凭据；
11. 可靠性层：重试、超时、取消、body 上限和 error normalization；
12. 观测与计量：request ID、延迟、usage、成本、过滤字段和失败原因。

### 30.2 不要使用单一最低公分母对象处理原生流量

如果所有原生 Responses 或 Messages 请求都先转成简化 Chat 结构，会立即丢失：

- Responses item 和 server state；
- Anthropic block 顺序、thinking signature 和 cache control；
- 原生 SSE 生命周期；
- provider 扩展字段。

正确做法是：原生路径保留原对象，只有跨协议路径才进入公共交集。

### 30.3 建立“损失清单”

每个转换方向都应维护独立的损失清单，而不是一个笼统的 unsupported fields 列表。清单至少区分：

- 请求顶层字段；
- 输入 item/content part；
- tool definition；
- tool call/result；
- JSON 响应 item；
- stop/finish reason；
- usage；
- SSE event；
- header；
- provider error。

任何新增供应商字段默认进入“未知且拒绝”状态，经过语义评审和测试后再加入映射。

### 30.4 配置加载时做静态验证

在服务启动或配置保存时，应验证：

- 模型 ID 唯一；
- route key 与最终 URL 协议一致；
- Claude Code 模型最终为原生 Messages，或已显式选择协议转换；
- Codex 模型最终为原生 Responses，或已显式选择协议转换；
- utility endpoint 不指向 shim；
- route profile 已启用；
- allowlist、blocklist 和 drop policy 无冲突；
- 客户端目录不会发布不可达模型；
- placeholder URL 和缺失凭据被拒绝。

让配置错误在发布前失败，比等到真实客户端请求时失败更安全。

---

## 31. 推荐改造阶段

### 阶段 0：能力盘点

列出原项目已有的：

- 公共 endpoints；
- 客户端 SDK；
- 上游供应商；
- 模型 ID 与部署 ID；
- JSON 与 SSE；
- tools、images、reasoning、structured output；
- auth、quota、retry 和错误格式。

输出一张“客户端协议 × 上游协议 × 模型”的现状矩阵。

### 阶段 1：先完成三条原生路径

按顺序实现并验收：

1. Chat -> Chat；
2. Responses -> Responses；
3. Messages -> Messages。

原生路径先具备认证隔离、模型映射、JSON、SSE、取消、usage 和错误，再开始做 shim。

### 阶段 2：建立路由编译与配置校验

- 公开 route 与上游 route 分离；
- 模型 override 优先于默认 route；
- 最终 URL 反推协议；
- utility endpoint 原生门禁；
- Claude Code/Codex 原生绑定；
- 模型目录按权限过滤。

### 阶段 3：实现文本与图片基础交集

先支持：

- system/user/assistant 文本；
- URL/data URL 图片；
- max output tokens；
- 基础 usage；
- `stop`、`length`、`tool_calls` 终态。

此阶段明确拒绝所有高级 item、thinking、structured output 和工具。

### 阶段 4：实现普通 function calling

- 三协议 tool definition；
- tool call ID；
- arguments JSON；
- tool result；
- 多个并行调用；
- 多轮工具 transcript；
- JSON 与 SSE 的一致映射。

### 阶段 5：实现 SSE 状态机

不要把非流式转换器简单套到每个 delta 上。为每一源/目标协议对建立：

- lifecycle 状态；
- ID alias；
- index 管理；
- 参数缓冲；
- usage 合并；
- terminal evidence；
- 流中错误格式。

### 阶段 6：加入客户端适配

- `/v1/models` 多格式协商；
- Claude Code 模型过滤和 header 策略；
- Codex catalog 与严格 Responses 终态；
- Anthropic beta 策略；
- 固定版本真实 CLI smoke test。

### 阶段 7：加入高级原生能力

高级能力应优先保持原生，不要急于跨协议：

- Responses reasoning、MCP、computer、shell、web search；
- Anthropic thinking、document、cache；
- Responses compaction；
- Messages token counting；
- 图片 provider adapter。

### 阶段 8：灰度和回滚

- 每个公共 route 可独立启停；
- 每个模型可独立切换原生 route 或 shim；
- 记录 shim 使用率和拒绝原因；
- 客户端专用模型目录只发布已验证模型；
- 出现问题时按模型回退 route，不要全局关闭所有协议兼容策略。

---

## 32. 验收测试矩阵

### 32.1 最低协议矩阵

三种客户端协议到三种后端协议的九个组合都应测试：

- 非流式纯文本；
- 流式纯文本；
- 单一 function call；
- 并行 function calls；
- tool result 后续轮次；
- URL 图片；
- data URL 图片；
- usage；
- 正常结束；
- 达到 token 上限；
- 上游错误；
- 流提前 EOF；
- 客户端取消。

### 32.2 Losslessness 负向测试

每个 shim 方向至少测试拒绝：

- Responses custom/MCP/computer/shell/reasoning/compaction item；
- Responses previous response、conversation、store、background；
- Anthropic document、thinking signature、redacted thinking、cache control；
- Chat 多 choice、audio、复杂 logprobs；
- citations、annotations；
- file-backed media；
- 未知 stop reason；
- HTTP 200 但 provider payload 声明失败：默认标准化路径必须识别为失败；原生错误透传路径则应断言原始状态和错误体按显式契约保留。

负向测试必须断言请求没有被静默发往上游，或响应没有被静默伪装成成功。

### 32.3 SSE 解析测试

- LF；
- CRLF；
- 多个 `data:` 行；
- 无尾随换行；
- UTF-8 字符跨 chunk；
- event 跨多个网络 chunk；
- 多个 event 在一个网络 chunk；
- 8 MiB 边界；
- backpressure；
- terminal marker 后还有事件；
- 空流；
- 缺失终态；
- provider error；
- 首 chunk 前重试；
- 首 chunk 后禁止重试。

### 32.4 客户端契约测试

#### OpenAI SDK

- list models；
- Chat JSON/SSE；
- Responses JSON/SSE；
- structured output；
- function calling。

#### Anthropic SDK

- Anthropic 模型目录；
- Messages JSON/SSE；
- tool use/result；
- thinking 原生保留；
- count tokens；
- beta header。

#### Claude Code

- gateway model discovery；
- 只看到显式标记的原生 Messages 或已选择协议转换的模型；
- x-stainless/x-claude metadata；
- 流式工具调用；
- 客户端凭据不泄漏；
- 固定版本真实 CLI smoke test。

#### Codex

- Codex model catalog；
- 只看到显式标记的原生 Responses 模型；
- reasoning metadata；
- item/call ID；
- agent message；
- 严格 completion event；
- 固定版本真实 CLI smoke test。

### 32.5 Utility 与图片测试

- count_tokens 只接受原生 Messages；
- compact 只接受原生 Responses；
- utility 响应 schema 校验；
- GPT Image quality 映射；
- Black Forest size 映射；
- 图片数量、尺寸、质量限制；
- inline 图片大小与压缩；
- 远程图片 allow/host policy。

---

## 33. 上线门禁

另一个项目在宣称“支持某协议/客户端”前，至少满足以下条件。

### 33.1 宣称支持 Chat

- JSON 和 SSE 均通过；
- `[DONE]`、finish reason 和 usage 正确；
- function calling 多轮正确；
- 客户端取消可传播；
- 模型目录可发现模型。

### 33.2 宣称支持 Responses

- 原生 item 不先降级为 Chat；
- JSON 和完整 SSE lifecycle 正确；
- function call ID 稳定；
- completed、incomplete、failed 区分正确；
- 高级 item 要么原生保留，要么明确拒绝；
- compaction 若宣传支持，必须有原生端点测试。

### 33.3 宣称支持 Messages

- ordered blocks 保留；
- message/content block 生命周期正确；
- thinking signature 不被伪造；
- tool use/result 顺序正确；
- beta、cache、version header 策略明确；
- count_tokens 若宣传支持，必须由原生端点提供。

### 33.4 宣称支持 Claude Code

- 模型原生绑定 Messages；
- 专用模型目录过滤正确；
- 真实 Claude Code 固定版本通过；
- metadata header 与凭据隔离通过；
- 工具和终态通过；
- 不以普通 Messages curl 成功代替 Claude Code 验证。

### 33.5 宣称支持 Codex

- 模型原生绑定 Responses；
- Codex catalog 字段完整；
- 真实 Codex 固定版本通过；
- SSE 严格终态通过；
- WebSocket 未实现时明确关闭；
- 不以普通 Responses curl 成功代替 Codex 验证。

---

## 34. 常见错误设计

### 34.1 静默删除未知字段

问题：客户端以为 reasoning、schema、cache 或 stop 生效，实际已被删除。

正确做法：默认返回带字段名和转换方向的明确 `400`。

### 34.2 把协议兼容等同于 endpoint 名称兼容

问题：只实现 `/v1/responses` 路径，却把请求转成 Chat 并丢弃 Responses item。

正确做法：区分 endpoint 可访问、基础 shim 可用和原生 Responses 完整支持。

### 34.3 用 Chat 作为所有原生请求的内部格式

问题：Responses 和 Messages 高级语义在进入上游前已经不可逆丢失。

正确做法：原生通道保留原对象，公共交集仅用于跨协议。

### 34.4 把 EOF 当作流成功

问题：上游异常断开会被客户端当作正常完成，并可能触发错误的工具或持久化状态。

正确做法：每个源协议必须提供匹配的 terminal evidence。

### 34.5 首 chunk 后重试

问题：重复文本、重复 tool call、重复消费和重复计费。

正确做法：只在任何下游数据写出前重试。

### 34.6 用 User-Agent 授权

问题：User-Agent 可伪造。

正确做法：User-Agent 仅用于格式协商，权限由 API key 和模型 allowlist 决定。

### 34.7 把模型 catalog 当作运行时保证

问题：目录声称 vision/reasoning/web search，但 route、shim 或上游不支持。

正确做法：目录、路由、请求策略和真实 provider 测试四层一致后才发布能力。

### 34.8 混用入站和出站凭据

问题：泄漏客户 secret，或错误地用客户端 key 访问 Azure。

正确做法：入站身份与上游认证完全重建，header 默认拒绝转发。

---

## 35. 最终实施检查表

### 协议与路由

- [ ] 明确三种公共文本协议和图片协议；
- [ ] 为九个文本路由组合定义行为；
- [ ] 最终 URL 可反推出唯一后端协议；
- [ ] 原生路径不经过最低公分母转换；
- [ ] utility endpoint 只允许原生协议；
- [ ] 未知后端协议在调用前拒绝。

### 转换安全

- [ ] 每个方向有请求兼容性清单；
- [ ] 每个方向有响应兼容性清单；
- [ ] 每个方向有 SSE event 兼容性清单；
- [ ] 未知字段默认拒绝；
- [ ] stop reason 不被伪装；
- [ ] provider failure 不被伪装为成功；
- [ ] 多 choice 不被静默截断。

### 工具与流

- [ ] function tool 三协议映射；
- [ ] tool ID、call ID、item ID 独立管理；
- [ ] 并行 tool call 索引稳定；
- [ ] arguments delta 可缓冲；
- [ ] usage 只记账一次；
- [ ] 每种源协议都有严格终态；
- [ ] 首 chunk 后不重试；
- [ ] 客户端取消传播到上游。

### 客户端适配

- [ ] OpenAI 模型目录；
- [ ] Anthropic 模型目录；
- [ ] Claude Code 专用过滤；
- [ ] Codex 专用 catalog；
- [ ] Claude Code 优先绑定原生 Messages，转换须由管理员显式选择；
- [ ] Codex 优先绑定原生 Responses，转换须由管理员显式选择；
- [ ] WebSocket 能力声明与实际一致；
- [ ] 真实固定版本 CLI 测试。

### 安全与可靠性

- [ ] 入站和出站凭据隔离；
- [ ] credential-like headers 全面阻断；
- [ ] body 和 SSE event 有大小上限；
- [ ] 远程图片具备 SSRF 边界或默认禁用；
- [ ] 错误中不泄漏上游凭据；
- [ ] request ID 可关联上下游；
- [ ] 429/5xx/网络错误重试有预算和 jitter；
- [ ] 原生错误透传仅显式启用且只限原生路径。

### 发布与运维

- [ ] 模型 ID 唯一；
- [ ] 模型目录按 key 权限过滤；
- [ ] route 可按模型回滚；
- [ ] 记录 shim 使用率和拒绝原因；
- [ ] 记录 beta/字段过滤；
- [ ] 估算 usage 与 provider usage 可区分；
- [ ] 能力声明有对应契约测试；
- [ ] 未实现能力在文档和客户端 metadata 中关闭。

---

## 36. 术语表

| 术语 | 含义 |
| --- | --- |
| 客户端协议 | 客户端访问网关时使用的 Chat、Responses 或 Messages |
| 后端协议 | 网关最终向模型供应商发送的协议 |
| 原生路径 | 客户端协议与后端协议相同的路径 |
| shim | 在两个不同协议之间执行验证和语义转换的兼容层 |
| 近透明 | 保留原生协议语义，但仍执行认证、模型映射和策略处理 |
| 公共交集 | 三协议之间能够明确双向表达的有限语义集合 |
| item | Responses 中的消息、工具调用、推理等输出单位 |
| content block | Anthropic Messages 中有序的文本、图片、thinking、工具等内容单位 |
| tool call ID | 关联模型工具调用与客户端工具结果的稳定标识 |
| terminal evidence | 证明 SSE 流已按源协议完整结束的事件或标记 |
| utility endpoint | token counting、compaction 等不能由普通生成协议模拟的专属端点 |
| native error passthrough | 在原生路径显式保留供应商错误体和安全 header 的策略 |
| capability catalog | 模型目录中面向客户端发布的上下文、推理、视觉、工具等能力元数据 |

---

## 37. 总结

这套协议能力的本质不是“把三个 endpoint 接到同一个模型”，而是维护三类不同的语义系统：

- Chat Completions 以 role/message/choice 为核心；
- Responses 以 item、状态和完整事件生命周期为核心；
- Anthropic Messages 以有序 content block、thinking 和工具块为核心。

可靠的多协议网关需要同时做到：

1. 原生流量不降级；
2. 跨协议只转换经过证明的公共交集；
3. 对不可表达语义明确失败；
4. JSON 与 SSE 使用同一套语义边界；
5. Claude Code 和 Codex 优先使用各自原生协议；转换须由管理员显式选择；
6. 模型发现、认证、路由、能力声明和真实运行行为保持一致；
7. 用负向测试证明不会静默丢失，而不只是用成功请求证明“能通”。

另一项目按本文的阶段顺序实施，可以先获得可靠的三条原生路径，再逐步扩展六条 shim，而不会为了表面兼容牺牲现代协议能力和客户端正确性。
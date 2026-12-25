# 通过 DCE 写入 Log Analytics

AOAI Proxy 可以使用 Azure Monitor Logs Ingestion API，将代理请求、关联 ID、Prompt/输出摘要、Token 用量和估算成本写入 Log Analytics。本功能默认关闭，不会为未启用的部署创建 Azure Monitor 资源。

## 资源边界

开始前需要预先创建：

- 一个 Log Analytics Workspace。
- 一个启用公网访问的 Data Collection Endpoint（DCE）。
- 可获取 Azure token 的代理运行身份，例如 ACI 的 SystemAssigned 托管身份。

Workspace 和 DCE 必须位于同一 Azure 区域。初始化流程会在 DCE 所在订阅和资源组创建：

- 自定义表，默认 `AOAIProxyLogs_CL`。
- Direct DCR，默认 `aoai-proxy-logs`。

应用不会创建 Workspace、DCE 或 RBAC role assignment，也不会覆盖不带 AOAI Proxy 管理标记的现有 DCR。

## 权限

初始化涉及两组独立权限。

### 管理面

运行身份至少需要：

```text
Microsoft.OperationalInsights/workspaces/read
Microsoft.OperationalInsights/workspaces/tables/read
Microsoft.OperationalInsights/workspaces/tables/write
Microsoft.Insights/dataCollectionEndpoints/read
Microsoft.Insights/dataCollectionRules/read
Microsoft.Insights/dataCollectionRules/write
Microsoft.Authorization/permissions/read
```

快速配置可以在 Workspace scope 授予 `Log Analytics Contributor`，并在 DCE 资源组授予 `Monitoring Contributor`。生产环境也可以创建只包含上述 actions 的自定义角色。

### 数据写入

运行身份还必须具有：

```text
Microsoft.Insights/Telemetry/Write
```

推荐在 DCE 资源组预先授予内置角色 `Monitoring Metrics Publisher`，这样随后创建的 DCR 会继承权限：

```bash
az role assignment create \
  --assignee-object-id <managed-identity-principal-id> \
  --assignee-principal-type ServicePrincipal \
  --role "Monitoring Metrics Publisher" \
  --scope <dce-resource-group-resource-id>
```

该角色的定义 ID 是 `3913510d-42f4-4e42-8a64-420c390055eb`。也可以先初始化 DCR，在 probe 返回 `needs_ingestion_permission` 后，将角色直接授予返回的 DCR scope，再次点击初始化。

管理面 Contributor 权限不能替代 `Telemetry/Write`。RBAC 变更传播可能需要几分钟。

## 在管理页初始化

1. 打开管理页的 **配置工作台 > 日志与 Log Analytics**。
2. 填写 Workspace Resource ID 和 DCE Resource ID。
3. 根据需要修改 DCR、表和输入流名称。
4. 点击 **初始化并测试**。
5. 检查 `resources`、`management_permissions`、`table`、`dcr`、`ingestion_permission` 和 `probe` 阶段。
6. probe 成功后，派生的 Workspace ID、endpoint、DCR Resource ID 和 immutable ID 会回填到配置草稿。
7. 点击页面原有的 **保存配置**，正式启用 sink。

初始化是幂等的：已有表只补充缺失列；列类型冲突会停止，不会删除或重建表。只有带 AOAI Proxy 管理 tag 且目标 Workspace/DCE 一致的 DCR 才会更新。

**从旧版本升级后，请再次点击「初始化并测试」并保存配置。** Schema v3 保留 v2 的用量和关联列，补齐缺失的追踪列，并同步受管理 DCR 的输入流。无需重建表，不回填历史记录。自行管理 DCR 的部署需同时更新表和输入流，列名及类型见 [LOG_ANALYTICS_COLUMNS](../../src/logs.js)。

Logs Ingestion API 接受 probe 后，记录在查询中可见通常仍有短暂延迟。

## 日志详细程度

- `Partial`：默认模式。保存请求和输出的前 512 个脱敏字符，同时记录长度、项目数量、截断状态和 SHA-256。
- `Full`：保存受 `maxPayloadLogBytes` 限制的脱敏请求和模型输出 JSON。

以下内容在两种模式下都不会写入：Authorization、API key、密码、token、client secret、敏感 URL 参数、Base64、data URL、图片/音频二进制。流式响应只做有界语义内容聚合，不保存原始 SSE 帧。

## Usage 降级

Chat Completions 或 Responses 请求未收到上游 usage 时，代理会用已发生的语义输入和已观察到的输出字节数按约 4 UTF-8 bytes/token 做本地估算。这覆盖正常响应缺少 usage、部分流异常和客户端中途断开；Base64、data URL、图片、音频和文件内容不参与估算。

估算记录仍进入治理统计、runtime store 和 Log Analytics，但会明确设置：

- `UsageSource = "local_estimate"`
- `UsageEstimated = true`
- `UsageEstimationReason` 为触发原因

收到上游 usage 时使用 `UsageSource = "upstream"`，且同一请求只记录一次。估算值用于连接异常时的连续性统计，不等同于供应商账单；图片生成等非文本路由不会生成本地 token 估算。

## 性能与故障边界

Log Analytics 上传通过内存队列异步执行，请求和响应发送不会等待 DCE。成功响应的 usage、响应快照和完成日志在响应交付后处理；流式输出只追加有界语义文本。

默认保护参数：

| 配置 | 默认值 | 行为 |
| --- | ---: | --- |
| `observability.logs.maxBufferBytes` | 16777216 | Admin 内存日志字节上限；同时受 `bufferSize` 限制 |
| `maxQueueSize` | 5000 | 待上传记录条数上限 |
| `maxQueueBytes` | 67108864 | 待上传记录总字节上限 |
| `uploadTimeoutMs` | 30000 | 单次 SDK 上传 deadline，超时会 abort |
| `maxUploadRetries` | 3 | 可重试失败的最大重试次数；不含首次上传 |
| `retryBaseDelayMs` | 1000 | 指数退避初始延迟 |
| `retryMaxDelayMs` | 30000 | 指数退避最大延迟 |

队列先达到条数或字节上限时按最旧记录淘汰；单条记录超过字节上限时直接丢弃。HTTP 408/409/429、5xx、超时和常见网络错误会退避重试，永久错误不会无限重试。达到重试上限后丢弃该 batch，不会阻塞代理请求。如果底层 SDK 在 abort 后仍不结束，代理保持单个在途调用并暂停新上传，队列继续受上述边界约束；迟到成功会移除对应重试记录。此时 runtime 的 `uploadPendingAfterTimeout` 为 `true`。运行页可观察 queue bytes、丢弃数、连续失败、下次重试和最近错误。Admin 内存日志也按条数和字节数双重淘汰，避免 `Full` 模式长期推高堆内存。

## 关联 ID

在 **请求日志 → 请求** 中粘贴完整 ID，按 Enter 搜索。匹配区分大小写，不搜索正文。命中任意一次上游尝试即可查看该请求保留的全部事件。打开详情可以逐项复制 ID、点击 ID 反查，或复制全部关联信息。例如第一次返回 429、第二次返回 200 时，搜索第一次的 `apim-request-id` 也会看到第二次的响应和请求最终成功的结果。

| Log Analytics 列 | 来源 |
| --- | --- |
| `TraceId` | 代理为每次 HTTP 请求生成的 UUID，重试不变。客户端复用 ID 时，用它区分具体调用。 |
| `RequestId`、`ConversationId`、`SessionId` | 分别取客户端 `x-request-id`、`x-conversation-id`、`x-session-id`。请求 ID 缺省使用 Fastify ID；会话字段互相回退，再依次回退到 `x-correlation-id` 和请求 ID。 |
| `ClientMsRequestId` | 客户端传入的 `x-ms-client-request-id`，不等同于上游返回值。 |
| `ApimRequestId`、`MsRequestId`、`MsClientRequestId`、`MsCorrelationRequestId` | 上游响应头 `apim-request-id`、`x-ms-request-id`、`x-ms-client-request-id`、`x-ms-correlation-request-id`。 |
| `UpstreamRequestId`、`ProviderRequestId`、`AzureRequestId` | 上游的 `x-request-id`（缺省取 `request-id`）、原始 `request-id`、错误中的请求 ID。 |
| `UpstreamResponseId`、`ResponseId` | 上游响应 ID 和实际发给客户端的响应 ID，协议转换后可能不同。文本 SSE 只读取响应或消息级 ID，不用工具或输出项 ID。 |

`Attempt` 从 1 开始。`proxy.upstream_retry` 记录即将重试的尝试；`UpstreamStatus` 是实际收到的上游 HTTP 状态，`AttemptLatencyMs` 是单次尝试耗时，不含后续退避。`Status` 是该事件的状态。`MsRegion`（`x-ms-region`）、`ChannelId`、`CanonicalModelId`、`SourceModelId` 是辅助信息，不作为关联 ID。

追踪适用于文本 JSON、SSE 和 HTTP 媒体请求，无需开启全文或请求头日志，不改变协议转发。只采集上述白名单头，不批量保存 `x-ms-*`。新增 ID 最长 256 个字符；格式异常、疑似凭据或未观察到的值留空。错误 JSON 和媒体 JSON 的 ID 提取受大小限制，不为追踪缓存二进制或原始流。

### 本地反查与 Foundry 原生日志

- `GET /admin/api/logs?view=requests&lookupId=apim-example&since=2026-01-01T00:00:00Z` 按请求时间过滤，返回 `items[].traceId`、`attempts[]` 和 `events[]`；可叠加模型、Key、结果等条件。未分组的查询只匹配事件自身的 ID。默认查本实例的内存日志，重启、条数或字节上限可能使记录不完整。
- 在请求详情中选定一次上游尝试，点击 **复制 Foundry KQL**，将查询粘贴到接收 [Foundry 资源诊断日志](https://learn.microsoft.com/azure/foundry/how-to/diagnostic-logging) 的 Log Analytics 工作区 → **日志**。代理只复制查询，不打开 Portal、不读取工作区，也不依赖代理的 DCE 配置。
- 每次尝试只用自身响应头 `apim-request-id` 匹配 `CorrelationId`，未收到该头时不显示按钮，不用其他 ID 代替。查询沿用所选时间范围；本地选「全部保留日志」时默认查最近 7 天。结果取决于 Foundry 已启用的诊断类别（例如 `RequestResponse`、`AzureOpenAIRequestUsage`）、入库延迟和保留期。

```kusto
AzureDiagnostics
| where TimeGenerated > ago(7d)
| where ResourceProvider == "MICROSOFT.COGNITIVESERVICES"
| where CorrelationId == "<apim-request-id>"
| order by TimeGenerated asc
```

## 代理 DCE 导出日志的手动 KQL 示例

按会话汇总用量和成本：

```kusto
AOAIProxyLogs_CL
| where Event == "proxy.usage_recorded"
| where ConversationId == "<conversation-id>" or SessionId == "<session-id>"
| extend CallId = iff(isempty(TraceId), RequestId, TraceId)
| summarize Requests=dcount(CallId),
            EstimatedRequests=dcountif(CallId, UsageEstimated),
            PromptTokens=sum(PromptTokens),
            CompletionTokens=sum(CompletionTokens),
            EstimatedCost=sum(EstimatedCostAmount)
```

查询初始化 probe：

```kusto
AOAIProxyLogs_CL
| where Event == "loganalytics.initialization_probe"
| where RequestId == "<probe-request-id>"
```

## 手工接入

已有自定义表和 DCR 时，可以跳过初始化，直接填写 Logs Ingestion Endpoint、DCR Immutable ID、Stream Name 和 Workspace ID，再启用 Log Analytics sink。DCR 输入 schema 必须与当前应用的 Log Analytics 列契约一致。

# 管理台

[English](admin-console.en.md) | [简体中文](admin-console.zh-CN.md) | [文档索引](../index.zh-CN.md)

访问 `/admin`（或 `server.adminPath`）管理配置。管理登录由 `server.adminAuth` 控制，启用后以 HTTP Basic auth 保护 `/admin` 与 `/admin/api/*`。

## 导航与草稿

管理台按任务导航：总览、渠道、公开模型、客户端接入、Catalog、API Keys、用量、日志、健康、Playground、诊断、设置、配置历史/同步。`/admin/keys?edit=team-a&tab=access`、`/admin/settings/persistence` 等深链接刷新后仍有效。服务端把生效的基础路径提供给路由和 API 客户端；`/admin/...` 兼容链接重定向到配置的路径。未知 API 路径仍返回 API 错误。

管理台还提供：

- 代理健康、AAD 验证、配置和运行状态摘要卡片
- 配置脏状态标记、基础结构提醒，以及保存前本地差异预览
- 价格库同步面板，把 GitHub 上最新价格 JSON 拉取到持久数据卷（[价格同步](../configuration/model-catalog.zh-CN.md#价格同步)）
- Caddy 连接、响应头与 keepalive 超时
- 运行时持久化摘要，区分配置模式与数据目录模式
- 只读统计快照与最近日志

Key/渠道/模型抽屉编辑完整的本地副本。**应用到草稿**把副本合并到全局配置草稿（不影响运行中的服务）并关闭抽屉。**取消**丢弃副本；直接关闭或浏览器后退则在内存中保留。待处理副本可从配置状态菜单进入，**Review & Save** 之前须应用或取消。

页面间导航保留草稿。会丢失修改时，刷新/离开应用会提示；草稿不写入浏览器，整页重载后无法恢复。保存保留版本/CSRF 保护，并分别报告代理、Caddy 与持久化应用结果。阶段重试不会替换草稿。见[配置历史与应用](../configuration/persistence.zh-CN.md#配置历史与应用)。

- 主题默认跟随系统；浅色/深色覆盖与语言选择保存在本地。未知的预算、用量和应用状态不会显示为成功的零值。
- 表格支持排序、列显隐、选择，以及仅作用于草稿的批量启用/停用。公开模型按公开 ID 列出。窄屏时表格内部横向滚动；复杂编辑建议使用宽屏。
- 设置支持路径/标签搜索、仅看已修改，以及只读的环境变量/profile 来源标记。选中的设置页签直接显示表单。配置历史是带分组差异的内联列表；恢复会生成新版本，并保留当前凭据和持久化设置。
- **Settings → Configuration JSON** 是唯一的完整配置兜底编辑入口，旧 `/admin/config/json` 链接重定向到此。原始编辑与表单相互独立，直到执行 **Review & replace configuration → Confirm replacement and save**，该操作整体替换已存配置，而不是按属性合并。输入无效或保存失败/冲突时保留文本。JSON 编辑未处理时阻止其他保存。编辑器展示完整可编辑且秘密已掩码的配置，并非未脱敏的文件原文；服务端校验、版本检查、归一化、掩码秘密还原、环境变量托管项和重启要求仍然适用。

渐进迁移边界与剩余工作见 [UI 实施状态](../development/admin-ui-enhancement-plan.zh-CN.md#15-实施状态与验收记录)。

## 渠道

**Channels → Add channel** 支持 Azure、Azure Speech、GitHub Copilot、OpenAI Compatible 和 Anthropic。Azure Speech 渠道只承载 `audio/speech` 与 `audio/transcriptions` Speech 路由并使用 Speech 资源 key；MAI Voice（区域端点 `https://REGION.tts.speech.microsoft.com`）与 MAI Transcribe（Speech 资源端点）通常各需一个渠道。Copilot 以设备登录控件代替 API Key 认证，通过 **Models & mappings** 拉取并显式批准发现的模型。这些选项只是界面模板，不是新的后端 provider 白名单，不改写已有渠道路由，也不移除旧 provider 值。

每个渠道行都有 **Models & mappings** 操作，显示上游部署 ID、Catalog 映射和已公开模型链接。输入精确的模型卡 ID（多个以逗号分隔）或选择建议即可添加**渠道模型 ID**。上游与目标模型 ID 相同时映射可省略，也接受显式同名映射。部署名不同时配置 **部署 ID → 模型卡 ID**，再一次性把所有映射 ID 加入列表。部署名可任意；渠道模型 ID 与映射目标必须匹配 Catalog。这些控件使用现有 `modelMappings`/`enabled` 绑定格式。Catalog 能解析的旧直接绑定使用相同控件；首次编辑只迁移草稿，保留公开身份和覆盖项。映射/启用不会公开模型或授予 Key 权限；在此处或 **Exposed models** 公开后，在 **API Keys** 管理权限。

位于 `https://api.openai.com` 或 `https://api.openai.com/v1`、已保存的 `openai` API Key 渠道可通过服务端 **Fetch available IDs**。选择并映射精确 ID 会向草稿添加停用行，不公开任何模型。Azure 和其他普通渠道需手工输入部署名。

## 公开模型与 Key 权限

渠道把真实部署 ID 映射到精确的 Catalog ID；公开模型把一个对外调用 ID 绑定到一个渠道和部署。启用的映射只是可供选择，不会自动公开，也没有自动故障转移。可从任一页面开始：

- **Exposed models → Publish model**：搜索 Catalog 或现有映射后选择部署。可以显式启用停用的映射、向现有普通渠道添加部署或内联创建普通渠道；缺失选择不会创建渠道。停用渠道链接到配置；GitHub Copilot 需要当前发现结果和已批准路由。旧直接绑定保留在 **Advanced** 下，使用 **Enable channel mappings in draft** 迁移；仅加载配置不会迁移。
- **Channels → Models & mappings**：使用 **Add to channel only**、**Add and publish** 或单行公开；选择多行用 **Publish selected** 在本渠道内批量公开。**Exposed models → Batch model exposure** 可跨渠道选择。唯一可用部署只是预选而非公开；存在多个候选时必须显式选择，包括同一渠道上的两个部署。
- **Review settings**：选择唯一公开 ID；对已公开模型可切换绑定、创建别名或仅配置新部署。切换保留公开 ID、Key 权限和客户端成员关系，但清除与绑定相关的 Harness 确认。请比较路由覆盖、价格、能力和客户端静态资格，按需重新确认客户端路由。价格导入需主动选择，绝不覆盖现有条目，也不导入 `pricingCatalogEntry: null` 的卡。
- **Apply to draft** 合并整个操作（含来源编辑器中的修改）；取消则不合并向导变更。用 **Review & Save** 持久化并应用草稿。

已绑定的渠道或部署不能删除，须先切换或取消公开相关模型。重命名、改指向或停用映射会标记未解决绑定；告警链接会先应用渠道草稿再打开受影响模型。保存时拒绝未解决绑定。**Unpublish** 保留映射，除非显式删除未共享的映射。移除引用或清理映射需要输入公开 ID。请检查列出的 Key、Harness 和默认模型引用；被清空的 Key 白名单仍保持受限。批量移除不会级联引用或多个别名。

**Exposed models** 表显示公开 ID、当前渠道与部署、可用部署数、默认路由、客户端接入和 Catalog ID。可按 ID、渠道或部署搜索，或按渠道/失效绑定过滤。展开名称可比较部署（含停用项）；仅展开不改变任何内容，用 **Switch here**、**Add deployment** 或 **New public alias** 打开向导。旧版跨渠道匹配需要 Catalog 证据。

权限只在 **Key Governance** 授予。新 Key 默认 **Selected public models only** 且未选模型；**All** 包含未来公开的模型。没有模式字段的旧 Key 保持原权限。匿名访问是独立身份，需要隔离时应要求 API Key。草稿审阅并保存一次即可。见[结构、迁移与降级说明](../configuration/feature-flags.zh-CN.md#普通渠道映射暴露与-key-权限)。

客户端目录成员（Claude Code / Codex）在 [Harness 页](clients.zh-CN.md#harness-管理)管理。

## GitHub Copilot 渠道

GitHub 使用 Device Flow 和服务器本地凭据存储。相关管理 API 另行要求已认证的管理访问：`COPILOT_ADMIN_AUTH_REQUIRED` 表示需要配置管理用户名/密码并在 **Settings → Service & security** 启用认证，而不是向代理提供 GitHub 凭据。

对已授权的 GitHub Copilot 部署，选择 **Add GitHub Copilot channel**、选择授权的 profile，并在 GitHub 设备页登录。**Check status** 读取缓存状态，**Refresh model list** 请求发现。表单从不索取 token。只选择精确的已发现部署 ID 并匹配到 Catalog ID。刷新不改变批准状态；过期或失败的发现不能批准新的映射或绑定。按常规审阅流程保存草稿。本地断开是独立操作：先迁移已绑定的公开模型。如需在 GitHub 撤销应用，使用[已授权 OAuth 应用](https://github.com/settings/applications)页面。

选择 Copilot 身份即使用其参考 OAuth 应用，仍可用环境变量覆盖。需要管理端 Basic Auth 和私有凭据存储，但没有 Copilot 专用加密密钥要求。凭据目前以明文私有存储保存（与普通配置中的秘密一致）；从不返回浏览器，也不进入配置/历史/日志。旧加密凭据报告 `COPILOT_LEGACY_ENCRYPTION_UNSUPPORTED`，需要重新授权，不会自动解密或删除。见[部署前提与信任边界](../configuration/feature-flags.zh-CN.md#aoai-proxy-启用-copilot-渠道的部署前提)、[凭据存储与恢复](../development/copilot-credential-store.md)和[暂缓实施的全局加密设计](../development/encryption-design.zh-CN.md)。离线 provider 夹具只测试集成，不能证明 GitHub 订阅允许消费者流量，或某模型接受特定原生协议。

## 诊断

- **Diagnostics** 加载**已应用**配置中启用且公开的模型，而非编辑草稿或整个 Catalog。加载或刷新列表只做静态检查，默认不选中任何模型。可勾选行（表头复选框只影响过滤后的行）批量开始，或直接测试单行；被过滤隐藏的选中项仍会运行。在线探测对每个模型只测**一条代表路由**，可能产生费用（包括图片生成），不代表终端用户 Key 权限、消费者配额或所有接口。浏览器最多并发三个探测，每个上游一个、图片生成一次一个，不自动重试。**Stop** 取消排队项并尝试中止进行中的探测，已发出的请求仍可能计费。卡片显示最新结果，进度与 JSON 报告对应当前批次；重测保留其他行结果。控制台内导航保留会话；浏览器刷新不会重启或持久化它。
- **MAI Transcribe 2 / 2.5 诊断**需要 `media.http.enabled`、转写路由和 Azure Speech Fast Transcription 绑定。选中探测会用配置的目标模型发送[内置合成女声](../../src/assets/transcription-health-check.wav)（“Hello, this is a test.”，CMU Flite SLT，2 秒，16 kHz 单声道 PCM16），不使用用户录音、运行时合成器或外部音频 URL。识别出非空文本为通过；空语音告警；畸形响应失败。开关关闭或适配器不支持时跳过在线探测。展开行查看详情和识别文本。
- 已认证的管理客户端向管理 API 基础路径下的 `models/validate` 发送 `{"probe":false}`，再用返回的 `diagnostics.revision` 向 `models/validate/one` 发送 `{"modelId":"…","revision":"…"}`。列表过期返回 `409 DIAGNOSTICS_STALE`，须刷新后继续。缺少 `diagnostics.singleModel` 的旧服务端在新界面中只能列出。**列出时不要省略 `probe:false`**：旧端点默认仍对全部模型做在线检查，且不含新的音频探测。

## 用量统计

- `usage` 从非流式 JSON 响应和流式 SSE usage 事件采集；上游返回的 cached token 字段也会统计。
- 内存计数器仅属于当前进程，重启清零。只有 PostgreSQL runtime store 启用时才有持久历史。
- 模型表显示四项 token 指标、派生的缓存读取占比、最终估算费用和请求时的计费分档。经确认的仅模型重置保留全局/Key 用量与配额；见[统计语义](../configuration/feature-flags.zh-CN.md#持久化与访问治理)。
- 统计快照标注捕获时间及部分/回退状态。最多两个专用读连接，避免慢看板占用事件写入/准入队列；冷看板读取不会把实时预算标记为已恢复，请求准入仍执行严格恢复。后台写入/汇总可能滞后，**Sync Now** 请求刷新。事件写入持有共享的 PostgreSQL advisory lock，与进行中的汇总批次互斥，因此共享 schema 的实例不会在汇总游标之后提交事件；须升级共享该 schema 的所有实例，旧写入方不加锁。旧版本漏掉的事件不回填。存储不可用时显示进程内计数，绝不与数据库历史相加。
- 用量过滤器写入 URL，例如 `/admin/usage?key=team-a&group=canonical`。各页签直接显示所选内容，公共总览可展开，过滤器常显，目标模型分组保留在 Models 页签内，图表和历史汇总位于 Trends。

**Runtime → Usage by canonical model and channel** 按实际记录的推理分组，而非当前配置。展开 canonical 模型查看渠道小计，展开渠道查看公开别名、源部署、实际模型、路由、usage 来源和计费分档。切换绑定、上游改名或调价不会移动历史流量。例如两个渠道输入/输出分别为 12,000/3,000 与 8,000/2,000，父行为 20,000/5,000。不要再次累加明细行或缓存 token。已知费用是按币种的小计；缺失价格、计数和未观测的缓存写入不是零。

`GET /admin/api/stats` 增加 `canonicalModels[].channels[].details`（缺少证据时 ID 可为空）和 `canonicalFilters`；原 `perModel` 仍以公开 ID 为键。全时段数据库统计使用日汇总；Key/时间过滤读取保留事件（`canonicalDetailRetentionDays`）。写入方新增可空的 `channel_detail` 与 `channel_settlements` 汇总列，不重建旧行；GET 不迁移数据库。升级前没有对应明细的模型汇总归入 **Not recorded**，不回填。模型重置清除两个模型视图，不影响全局/Key 总计。内存渠道表支持全时段按 Key 计数，以及对进程内最近 8,192 个推理事件做精确时间过滤；`canonicalWindowTruncated` 表示所选窗口内更早事件已被淘汰。其他内存计数仍为累计值。存储回退和进程重启不代表已加载持久历史。

## 日志与请求查询

- 管理页日志是内存环形缓冲，用于近期排查而非长期审计，重启清空。保留 `observability.logs.bufferSize` 条（默认 `100`，上限 `5000`），并受 `observability.logs.maxBufferBytes`（默认 16 MiB）限制。
- 进入缓冲前对常见敏感字段脱敏并截断过长字符串。
- 支持按级别（`warn`、`error`、可选 `info`）、关键词、request ID 过滤并复制摘要；常用筛选常驻，高级筛选折叠。
- 日志过滤器写入 URL，例如 `/admin/logs?key=team-a`。Key 过滤只覆盖保留记录中未脱敏的身份，无法恢复已脱敏身份或已淘汰历史。

`GET /admin/api/logs` 对推理事件或按请求分组接受精确的 `canonicalModelId`、`channelId`、`sourceModelId`、`configRevision` 过滤。这些字段来自请求选定的已应用配置（含延迟的流式结算）。授权失败没有服务渠道。缺少这些字段的历史日志不重新归类。

在 **Request logs → Requests** 中可按精确且区分大小写的客户端、APIM、Azure、provider 或响应 ID 查询。`GET /admin/api/logs?view=requests&lookupId=...` 返回匹配请求及保留事件和上游尝试（含重试）。客户端复用 ID 时，用代理生成的 `traceId` 定位单次调用。

请求详情中的 **Copy Foundry KQL** 用所选尝试的 `apim-request-id` 匹配接收 [Foundry 诊断日志](https://learn.microsoft.com/azure/foundry/how-to/diagnostic-logging)的工作区中 `AzureDiagnostics.CorrelationId`，无需代理 DCE 配置。只有通过 DCE 导出代理日志的部署需要[将表和 DCR 升级到 schema v3](../observability/log-analytics-dce.zh-CN.md)。

渠道变更与故障排查见[渠道运维手册（英文）](../observability/channel-operations.md)。

## 延迟诊断

只有带 `x-debug-latency: 1` 的请求才输出 `proxy.request_timing`，正常流量不产生延迟日志。`npm run test:latency` 发起带该头的真实流式请求；变量见[测试指南](../../test/README.md)。

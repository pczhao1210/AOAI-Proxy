# Model Catalog、价格同步与计费

[English](model-catalog.en.md) | [简体中文](model-catalog.zh-CN.md) | [文档索引](../index.zh-CN.md)

模型卡字段与计价语义的权威参考是[模型卡指南](../../pricing/README.md)。

## Model Catalog 结构

每个 `pricing/*.json` 文件同时也是一个 Model Catalog 定义。除价格外，它可以声明 `aliases`、`defaultInterface` 和 `protocolProfiles`。文本协议 profile 可定义推理参数路径、支持档位、默认值、别名、校验模式以及 Messages thinking 类型。`images/generations` profile 可定义请求传输匹配、移除 model、质量别名、丢弃参数以及将 size 展开为 width/height 字段。

模型卡遵循[规范编写格式](../../pricing/README.md#canonical-authoring-format)：一张每百万价格表，以及只含覆盖项的 `proxyTemplate`。后端与管理端加载器补全默认值，同时保留显式 null 退出与旧版完整卡。编辑现行卡时运行 `npm run cards:format` 和 `npm run cards:check`；归档卡不在范围内。向旧部署同步精简卡之前，须先部署支持它的加载器/管理端。

Catalog 定义在配置加载或保存时以及远程更新成功后编译。每个启用的已配置模型都必须通过 `pricingRef`、公开 ID 或目标模型解析到定义，候选配置或 Catalog 才能生效。之后请求复用该不可变描述符完成路由、provider/interface 选择、归一化、模型发现、图片适配和治理计价。

`models[].routes` 受该描述符约束。路由目标只能是按 hosting mode 解析出的 `interfaces`，或 Catalog `proxyTemplate.routes` 显式声明的传输目标；任意别名和直接 URL 路径会被拒绝。具体路径应写在 `upstreams[].routes`。管理员策略可以收窄行为，但不能把模型路由到 Catalog 定义之外。见[模型级路由覆盖](../guides/api-usage.zh-CN.md#模型级路由覆盖)。

Catalog 档位是兼容性元数据，不是全局上游能力门禁。profile 默认 `validation: "passthrough"`，未列出的未来字段或档位会转发给真实上游，除非显式管理员策略拒绝。

## 价格同步

- `PRICING_SYNC_GITHUB_OWNER`：价格同步的 GitHub owner，默认 `pczhao1210`
- `PRICING_SYNC_GITHUB_REPO`：价格同步的 GitHub 仓库，默认 `AOAI-Proxy`
- `PRICING_SYNC_GITHUB_PATH`：仓库内价格 JSON 所在路径，默认 `pricing`
- `PRICING_SYNC_GITHUB_REF`：可选的分支、tag 或 commit；省略时代理通过 GitHub API 解析仓库默认分支
- `PRICING_SYNC_GITHUB_TOKEN`：可选的 GitHub token，用于更高 API 限额或私有仓库

管理端 Operations 页面可在单次同步请求中覆盖 owner、repo、path 和 ref。同步成功后，所选 GitHub 来源会写入价格同步元数据，下次加载时仍显示同一来源。

在 `/admin` 触发 `Sync From GitHub` 时，代理把价格 JSON 下载到暂存目录，归一化全部定义并编译候选 Model Catalog，之后才改变生效状态：持久目录、内存价格索引与不可变运行快照作为同一代整体切换。解析或编译失败时保留原目录和快照。在使用 Azure Files 的部署中，成功的更新无需重建镜像即可跨容器替换保留。

手工编辑现行卡目录后，需保存或重载配置以重新读取。代理会同时激活候选查询索引与 Catalog；校验失败时继续由上一代处理请求。进行中的请求沿用原价格，显式配置价格仍然优先。

## 计费

文本计费支持[整请求上下文分档](../../pricing/README.md#whole-request-text-pricing)。JSON 与 SSE 记账使用上游 usage（含缓存输入），不使用输出文本增量。分档数值边界必须经过核实；仅有 `short`、`long` 之类标签不会启用计费。价格按请求冻结，未知费用保持可见的不完整状态而非免费。安装该运行时功能需要更新容器；之后受支持的价格表更新可通过 Catalog 同步完成。

缓存读取与缓存写入是独立的报表维度。运行时统计与 PostgreSQL 事件/汇总存储保留上报的写入 token 和写入费用；缺少写入证据或价格时保持未知而非零。写入 token 已包含在输入用量中，不会再次计入总 token。对 Chat/Responses，计费的普通输入会同时排除缓存读取与写入。

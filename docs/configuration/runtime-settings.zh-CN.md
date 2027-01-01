# 运行设置

[English](runtime-settings.en.md) | [简体中文](runtime-settings.zh-CN.md) | [文档索引](../index.zh-CN.md)

各设置的默认值及重载/重启要求见 [Feature Flag 与配置指南](feature-flags.zh-CN.md)。持久化相关设置见[持久化与配置历史](persistence.zh-CN.md)。

## Distribution Profile

`nextgen` 和 `minimum` 是同一套源码、同一个容器镜像上的运行范围 Profile，通过 `distribution.profile` 或 `AOAI_PROXY_PROFILE` 选择，默认值为 `nextgen`。

- 两个 Profile 都保留 Chat Completions、Responses、Messages、完整 $3 \times 3$ 直通/转换矩阵、协议原生辅助端点、图片、路由、认证、SSE、重试和取消。
- 两个 Profile 都包含随镜像发布的 Model Catalog、内存查询和远程原子更新，因此维护模型事实不需要重新构建镜像。
- `minimum` 关闭预算、PostgreSQL runtime event store、Log Analytics 输出与初始化及数据库诊断 API；Model Catalog 和基础内存管理能力仍可用。
- Profile 上限只作用于运行时副本。nextgen 的持久化设置会继续保留，从 `minimum` 切回后可恢复。
- `/admin/api/runtime` 返回当前 Profile 与 capability manifest；`/version` 通过 `X-AOAI-Proxy-Profile` 响应头暴露 Profile，不改变 JSON 契约。

两个 Profile 中新增媒体传输均默认关闭。WebRTC 媒体及 data channel 直连 provider；调用绑定只保存在进程内，要求单实例或亲和。client secret 导出另需管理员 opt-in。完整观测到的媒体 usage 与受支持价格会计价并记录；缺失 usage/价格或会话不完整时保留 `unknown/partial`，不记作零。单位、provider 隔离与持久化限制见[媒体计价](../../pricing/README.md#media-usage-pricing)。事后入账不等于硬限额：带 TPM/预算约束的 key 仍在调用上游前被拒绝。本地验收通过不等于真实 provider、浏览器音频、账单或部署验收。

## 环境变量

- `CONFIG_PATH`：本地缓存配置路径，默认 `./config/config.json`
- `BODY_LIMIT`：Fastify 进程级请求体硬上限（字节），默认 `52428800`；仅在启动时读取，修改后必须重启
- `SERVER_BODY_LIMIT`：`BODY_LIMIT` 的兼容别名；当 `BODY_LIMIT` 缺失或不是正整数时使用
- `CADDY_BIN`：可选的 Caddy 可执行文件路径覆盖
- `SHUTDOWN_TIMEOUT_MS`：可选的优雅关闭时限覆盖；未设置时使用 `server.gracefulShutdownMs`
- `ADMIN_LOG_BUFFER_SIZE`：仅为内存日志缓冲的初始大小；配置加载后以 `observability.logs.bufferSize` 为准（默认 `100`，上限 `5000`）
- `PRICING_DIR`：可选的价格库目录覆盖。默认在存在同步文件时读取 `/app/data/pricing`，否则回退到镜像内置的 `pricing/` 目录
- `AOAI_PROXY_PROFILE`：运行范围 Profile，可选 `nextgen`（默认）或 `minimum`
- `AOAI_PROXY_ADMIN_USERNAME`：管理端 Basic Auth 用户名，默认使用配置中的用户名
- `AOAI_PROXY_ADMIN_PASSWORD`：管理端 Basic Auth 密码；设置后默认启用管理认证，除非显式关闭
- `AOAI_PROXY_API_KEY`：覆盖配置中的默认客户端 API Key
- `AOAI_PROXY_UPSTREAM_API_KEY`：覆盖上游 API Key 认证使用的 `auth.apiKey`
- `AOAI_PROXY_CADDY_ENABLED`、`AOAI_PROXY_CADDY_DOMAIN`、`AOAI_PROXY_CADDY_EMAIL`：Caddy HTTPS 覆盖项
- `AOAI_PROXY_TRUST_PROXY`：信任代理追加的转发头；仅在 Node 只能通过受信反向代理访问时启用
- `ALLOW_INSECURE_PUBLIC_ADMIN`：跳过非回环凭据门禁的显式开关，不建议生产使用

持久化选择（`PERSISTENCE_MODE`、`CONFIG_DB_CONNECTION_STRING`）见[持久化](persistence.zh-CN.md#持久化模式选择)，价格同步变量见 [Model Catalog 指南](model-catalog.zh-CN.md#价格同步)。

### 请求与响应大小限制

公开代理请求的有效上限是 `BODY_LIMIT` 与 `proxy.guards.maxRequestBodyBytes` 中的较小值。进程级上限适用于所有需要解析 body 的请求（包括管理 API），并在 Fastify 启动时固定；配置 guard 只适用于公开代理路由，可通过配置 reload 或管理 API 热更新，并在 JSON 归一化之前按原始请求流计数，chunked body 也不能绕过。两者都必须是正整数。`proxy.guards.maxResponseBodyBytes` 只限制需要缓冲的上游 JSON 响应；SSE 流由单事件缓冲和流超时策略约束，不承诺总响应字节上限。

### 可选的上游连接池覆盖项

配置文件中的 `server.upstream.pool` 为主；以下环境变量可在特殊场景下继续覆盖：

- `UPSTREAM_MAX_CONNECTIONS`
- `UPSTREAM_KEEPALIVE_TIMEOUT_MS`
- `UPSTREAM_KEEPALIVE_MAX_TIMEOUT_MS`
- `UPSTREAM_HEADERS_TIMEOUT_MS`
- `UPSTREAM_BODY_TIMEOUT_MS`
- `UPSTREAM_PIPELINING`

## 上游认证模式

### `servicePrincipal`

- 默认模式
- 当提供 `tenantId`、`clientId`、`clientSecret` 时使用服务主体 client secret
- 否则回退到 `DefaultAzureCredential`，包括可用时的托管身份
- 需要配置 `auth.scope`

### `apiKey`

- 转发到 Azure AI Foundry / Azure OpenAI 时使用 `api-key` 请求头
- 需要配置 `auth.apiKey`
- 不会申请 AAD token，也不会使用 `auth.scope`

每个上游可用 `upstreams[].auth` 覆盖全局模式，见[快速开始](../guides/getting-started.zh-CN.md)。

## 超时模型

默认值偏保守，适合长响应、tool-calling 与 MCP 类流式场景。

```json
{
  "server": {
    "gracefulShutdownMs": 30000,
    "caddy": {
      "transport": {
        "dialTimeoutMs": 5000,
        "responseHeaderTimeoutMs": 1260000,
        "keepAliveTimeoutMs": 120000
      }
    }
  },
  "proxy": {
    "timeouts": {
      "connectMs": 10000,
      "requestMs": 900000,
      "firstByteMs": 300000,
      "idleMs": 300000,
      "maxStreamDurationMs": 3600000
    },
    "retries": {
      "maxRetries": 0,
      "baseDelayMs": 800,
      "maxDelayMs": 8000
    },
    "httpClient": {
      "connections": 32,
      "keepAliveTimeoutMs": 60000,
      "keepAliveMaxTimeoutMs": 300000,
      "headersTimeoutMs": 330000,
      "bodyTimeoutMs": 0,
      "pipelining": 1
    }
  },
  "access": {
    "rateLimits": {
      "windowSeconds": 60,
      "defaultRpm": 60,
      "defaultTpm": 0,
      "defaultConcurrency": 8
    }
  }
}
```

建议：

- `connectMs` 限制到上游的 TCP/TLS 建连；Caddy 的 `dialTimeoutMs` 只限制本机 Caddy 到 Node 的连接。
- `firstByteMs` 限制上游响应头和流式首块等待时间；`headersTimeoutMs` 在它之上保留少量余量。
- `requestMs` 限制收到上游响应头后读取和解析非流式 body 的时间；`idleMs` 限制流式 chunk 之间的空闲时间。
- `bodyTimeoutMs` 设为 `0`，避免 Undici 抢先于代理按路由区分的 request/idle timer 中断请求。
- Caddy 等待 Node 产生下游响应头，因此 `responseHeaderTimeoutMs` 需要覆盖非流式最坏路径 `firstByteMs + requestMs` 并留余量。
- `maxStreamDurationMs` 提供一小时硬上限；只有明确接受无限流时才设置为 `0`。
- tool-calling 或其他可能有副作用的请求保持 `maxRetries=0`，正值可能在输出开始前重放请求。
- Key 级限流值 `0` 表示继承 `access.rateLimits` 全局默认；全局值 `0` 才表示该维度不限。

## Caddy TLS

在管理页配置域名、邮箱、上游和传输超时后，保存配置会自动重写 Caddyfile 并尝试热重载。

如果实例重启时已经启用了 Caddy，应用会先把状态标记为 `starting`，并在后台轮询 Caddy 进程是否已就绪，避免刚启动时因为 `caddy reload` 早于 Caddy 进程拉起而误报错误。

如果启用了主动健康检查，同时 `/healthz` 需要 API Key，建议在 Caddy 中增加 `health_headers`，或关闭 `health_uri`，否则可能出现 401/503 的误判。

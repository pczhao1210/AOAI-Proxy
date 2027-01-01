# 持久化与配置历史

[English](persistence.en.md) | [简体中文](persistence.zh-CN.md) | [文档索引](../index.zh-CN.md)

本页说明运行时行为。在 Azure 上选择和创建资源见 [Azure 部署](../deployment/azure.zh-CN.md#持久化方式)。

## 持久化模式选择

- `PERSISTENCE_MODE=database|database+azureFile|azureFile`
- `CONFIG_DB_CONNECTION_STRING` 或 `DATABASE_URL`，用于 `database` 与 `database+azureFile` 模式

在 `database` 模式下，应用会优先从 PostgreSQL 读取配置，并保留本地缓存用于启动引导和降级回退。

在 `database+azureFile` 模式下，应用同样会优先从 PostgreSQL 读取配置，但同时要求 `/app/data` 挂载到 Azure Files，这样 Caddy 状态和其他文件系统产物也能跨容器保留。

## 保存、冲突与离线运行

数据库配置保存会在共享同一数据库行的实例间做 PostgreSQL 版本检查。每个实例必须使用独立的本地配置缓存路径和待同步标记，挂载 Azure Files 时也是如此。过期保存返回 `409 CONFIG_REVISION_CONFLICT`。数据库不可用时，保存留在本地缓存，同步时使用最后已知的数据库版本；若版本已变化或未知，本地副本保持待同步，不会自动覆盖数据库。管理页可以比较变更路径，确认后丢弃待同步的本地副本并从数据库重新加载；如需保留请先备份。文件模式的版本号仅在进程内有效，不协调多个写入者或手工文件编辑。切换持久化目标不是跨存储的原子事务。

离线保存先原子替换一条待同步记录（包含配置、原数据库版本和脱敏历史），再更新本地缓存。即使缓存写入失败，重启后仍以待同步记录为准。比较最新配置不会推进当前实例的保存基线。重载校验失败时保持生效配置与基线不变。

## 运行时事件 spool

运行时事件 spool 使用相邻的 `.offset` 检查点，并定期压缩已确认记录。无效或缺少摘要的旧检查点会触发基于事件标识去重的安全重放。损坏记录保留在相邻的 `.corrupt` 文件中并通过 `corruptedEvents` 上报，其用量**不**视为已恢复。每个实例的 spool 路径和检查点必须私有，不支持进程间共享路径。运行时存储激活后，通过保存/重载修改生效的 spool 路径会以 `RUNTIME_STORE_RESTART_REQUIRED` 拒绝。请先排空，或停止进程并迁移待处理文件后再用新路径重启。移动过的文件可能使其标识检查点失效，将被安全重放。原子文件替换/fsync 不是跨文件事务，也不能保证整机掉电安全。

## 配置历史与应用

管理页保留最近 **12 个脱敏配置版本**，在可用时包含初始基线。数据库模式将其与 CAS 保护的保存一起存入配置行的 `history_json` 列；文件模式使用相邻的 `.history.json` 文件。历史用于有限的运维恢复，不是不可变审计日志，也不是凭据备份。脱敏覆盖既定的秘密字段和凭据请求头，不覆盖嵌在任意扩展字符串中的秘密。

在 **Configuration history** 中选择版本、查看变更路径，并将其恢复为新版本。回滚需要 `If-Match`，保留当前凭据（按 Key ID/上游名称匹配，绝不按数组位置）和当前持久化设置，缺少凭据或版本已过期时拒绝。回滚仍执行常规配置/Catalog 校验；仅重启生效的变更不能通过回滚激活。

保存、重载、回滚和应用重试在每个实例内串行执行。响应将持久化结果与 `apply.proxy`、`apply.caddy` 分开；配置可能已保存但某个应用阶段失败。界面会报告失败、待数据库同步以及缓存/历史副本写入失败。保存进行中所做的修改仍作为基于新版本的草稿保留。只重试失败阶段，无需再次保存或丢弃草稿。Caddy 重载命令超时为 10 秒。应用结果只描述当前实例，不代表集群级部署验收。

管理端点（位于配置的管理路径下）：

- `GET /api/config/history` 与 `GET /api/config/history/:id`：元数据列表与脱敏快照。
- `POST /api/config/history/:id/rollback`：携带当前 `If-Match` 恢复。
- `POST /api/config/apply`，body 为 `{"stage":"proxy"}` 或 `{"stage":"caddy"}`：携带当前 `If-Match` 重试。
- `POST /api/reload` 接受可选 `If-Match`；提供的版本已过期时返回 `409 CONFIG_REVISION_CONFLICT` 且不重载；未提供时无条件重载。
- 通过 `/api/reload` 丢弃待同步的数据库配置时，需要比较 `/api/config/latest` 时由 `X-AOAI-Active-Config-Revision` 返回的生效版本。

这些写操作沿用现有管理员认证与 CSRF 要求。

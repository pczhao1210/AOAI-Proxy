# 仓库维护（贡献者）

[English](repository-maintenance.en.md) | [简体中文](repository-maintenance.zh-CN.md) | [文档索引](../index.zh-CN.md)

提交与分支晋升流程见 [Git 协作指南](git-workflow.zh-CN.md)；测试套件与门禁见[测试指南](../../test/README.md)。

## 仓库卫生

- 长期设计与实施记录放在 [docs/development/](./)，不放在仓库根目录；一次性草稿只留在本地。
- 提交源码、测试、文档、可复用的 [infra/](../../infra/) 模板、CI 工作流、[config/sample_config.json](../../config/sample_config.json) 与 [.env.example](../../.env.example)。内置管理端资产只随有意的管理端变更一起版本化。
- 真实环境文件、其他本地配置文件、凭据目录、运行数据以及本地 agent/编辑器设置不得进入 Git 和 Docker 构建上下文。默认忽略位置之外的自定义配置或凭据路径需要单独的忽略规则，或放在仓库之外。
- 机器相关的 ACI 导出保留在本地被忽略的临时目录；可复用部署资产在 [infra/](../../infra/)。忽略规则不会从已有 Git 历史中移除文件或秘密。

## 依赖维护（2026-12-25）

- 只在仓库根目录安装依赖。CI 和 Docker 严格检查 Node 版本与 peer 依赖冲突，禁用依赖安装脚本。
  新增依赖若需要执行安装脚本，须先单独评估。保留 `npm audit --audit-level=moderate` 门槛，
  同时检查 [multipart 上游公告](https://github.com/fastify/fastify-multipart/security/advisories)，
  因为 npm 公告库可能滞后。
- 在 `@azure/identity` 依赖链内将 `@azure/msal-node` 固定为其声明范围 `^7.1.0` 内的 7.2.5。
  修改前须验证令牌获取和复用。
- `@fastify/static` 10.1.12 和 11.0.0 声明 `glob@^14`，该版本存在未修复公告
  （[GHSA-w4g8-mp59-hhc3](https://github.com/advisories/GHSA-w4g8-mp59-hhc3)、
  [GHSA-ph72-6qx5-m2gq](https://github.com/advisories/GHSA-ph72-6qx5-m2gq)）。
  仅在 `@fastify/static` 依赖链内将 `glob` 覆盖为 `^15.0.14`：该插件只在 `wildcard: false`
  时调用 `glob()`，所用参数在 glob 15 中未变。稳定版 `@fastify/static` 依赖已修复的 `glob`
  后删除此覆盖，不要改为全局覆盖。
- 保持 `react`、`react-dom` 和 Recharts 的 peer 依赖 `react-is` 使用相同的 19.2.x 补丁版本。
  升级到 19.3 前须重新运行[完整管理端运行时测试](../../test/admin-runtime-stats.test.js)。
  浏览器依赖变化后执行 `npm run build`，因为 Docker 直接复制[管理端构建产物](../../public/admin-app/)，不会重新构建。

## Feature flag 清理

JSON 开关必须是布尔字面量，不接受 `"false"` 之类字符串或 `0` 之类数字。旧版导出/图片门禁迁移为单一开关时保持原有 AND 语义；已关闭的 beta 过滤迁移为
`compatibility.anthropic.unknownBetaPolicy: "passthrough"`。无效开关从可编辑配置中移除，并在 Workspace、运行时 `configuration.deprecatedFlags` 和 `config.deprecated_flags` 日志中报告。
普通 v3 重载不改写文件：审阅并保存后清理结果才持久化。环境变量覆盖和 profile 禁用的持久化设置保持受保护。
全部布尔开关的默认值、管理页入口和生效方式见[开关与迁移指南](../configuration/feature-flags.zh-CN.md)。

# 快速开始（本地运行）

[English](getting-started.en.md) | [简体中文](getting-started.zh-CN.md) | [文档索引](../index.zh-CN.md)

建议与 CI 和 Docker 一致，使用 [Node.js 24.24.0](https://nodejs.org/en/blog/release/v24.24.0)
或更新的已修补 24.x 版本。使用 nvm 时，执行 `nvm install` 和 `nvm use` 选择
[.nvmrc](../../.nvmrc) 中的验证基线。版本约束也允许 26.15.0 及以上版本，不包括 Node 25。
代理使用 Node 内置的 `fetch()`，仅升级 npm 的 `undici` 包不会修补这部分实现。

1. 复制示例配置：
   - `cp config/sample_config.json config/config.json`
2. 编辑 `config/config.json`：
   - 将 `upstreams[].baseUrl` 替换为真实 Foundry 或 Azure OpenAI 资源域名
   - 将 `models[].targetModel` 设置为 deployment identifier
   - 在管理界面或 `upstreams[].auth` 中为每个上游选择认证方式：
     - `mode = "managedIdentity"`：沿用现有 Azure credential 与 AAD token 获取流程
     - `mode = "apiKey"`：必须填写该上游的 `apiKey`，并按路由要求发送 `api-key` 或 `x-api-key`
     - 未设置上游认证方式时继续继承全局 `auth` 配置，以兼容旧配置
   - 替换默认 API Key 和管理账号密码
3. 安装依赖并启动：
   - `npm ci --engine-strict --strict-peer-deps --ignore-scripts`
   - 当 `server.host` 不是回环地址时（示例配置监听 `0.0.0.0`），将 `AOAI_PROXY_ADMIN_PASSWORD` 和 `AOAI_PROXY_API_KEY` 设置为强且唯一的秘密值
   - `npm run start`

## 非回环监听

非回环监听只有在以下条件全部满足时才会启动：管理认证已启用；管理密码非空且不是已知占位值；在要求客户端 API Key 时，启用中的 API Key 非空且不是占位值。`ALLOW_INSECURE_PUBLIC_ADMIN=true` 是跳过这些检查的显式开关，不建议用于正常部署。

## 下一步

- [调用 API](api-usage.zh-CN.md)
- 通过 `/admin` [使用管理台](admin-console.zh-CN.md)
- [运行设置与环境变量](../configuration/runtime-settings.zh-CN.md)
- [使用 Docker 运行](../deployment/docker.zh-CN.md)或[部署到 Azure](../deployment/azure.zh-CN.md)

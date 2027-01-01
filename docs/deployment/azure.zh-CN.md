# Azure 部署

[English](azure.en.md) | [简体中文](azure.zh-CN.md) | [文档索引](../index.zh-CN.md)

## 部署资产

- Bicep 模板：[infra/main.bicep](../../infra/main.bicep)
- 用于 Portal 部署的 ARM 模板：[infra/azuredeploy.json](../../infra/azuredeploy.json)
- Managed App / 自定义 Portal 打包用 UI 定义：[infra/createUiDefinition.json](../../infra/createUiDefinition.json)
- 参数样例：[infra/parameters/dev.json](../../infra/parameters/dev.json)、[infra/parameters/prod.json](../../infra/parameters/prod.json)
- Azure Managed Application 包：[打包指南](../../infra/azure_deployment_with_UI/README.zh-CN.md)

[![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Fpczhao1210%2FAOAI-Proxy%2Faoai-nextgen%2Finfra%2Fazuredeploy.json)

按钮指向 ARM JSON 模板，因为 Portal 按钮流程不直接部署远程 Bicep 文件。原始模板流程不使用 `createUiDefinition.json`；需要自定义创建界面时请使用 Managed Application 包。模板区分 `new` 和 `existing` 存储/数据库资源，受策略限制的环境可复用预先创建的 Azure Files 或 PostgreSQL。

## 使用 Bicep

```bash
az deployment group create \
  --resource-group <rg> \
  --template-file infra/main.bicep \
  --parameters @infra/parameters/dev.json \
  --parameters adminPassword="$AOAI_PROXY_ADMIN_PASSWORD" proxyApiKey="$AOAI_PROXY_API_KEY"
```

## 使用 ARM JSON

```bash
az deployment group create \
  --resource-group <rg> \
  --template-file infra/azuredeploy.json \
  --parameters @infra/parameters/prod.json \
  --parameters adminPassword="$AOAI_PROXY_ADMIN_PASSWORD" proxyApiKey="$AOAI_PROXY_API_KEY"
```

## 创建的资源

- 启用系统分配托管身份的 Container Group
- `distributionProfile=nextgen` 且 `persistenceMode=database` 或 `database+azureFile` 时的 Azure Database for PostgreSQL Flexible Server 和数据库子资源
- 仅当 `allowAzureServicesToDatabase=true` 时创建 PostgreSQL `0.0.0.0` Azure 服务访问防火墙规则
- 仅在 `persistenceMode=azureFile` 或 `database+azureFile` 时创建 Storage Account 和 Azure Files 共享
- `persistenceMode=database` 或 `database+azureFile` 时向容器安全注入 `CONFIG_DB_CONNECTION_STRING`
- 安全注入管理密码与客户端 API Key；仓库参数样例刻意不保存这两个值
- 自动配置 Caddy HTTPS，公网仅开放 `443`；Node 的 `3000` 仅用于容器内健康探针
- 面向目标 Azure OpenAI 资源的 `Cognitive Services OpenAI User` 角色授权

目标 Azure OpenAI / Foundry 资源可位于同一订阅的其他资源组，此时设置 `cognitiveServicesAccountResourceGroup`。`storageAccountName`、`databaseServerName` 为空时自动生成；`databaseName` 为空时创建 `aoaiproxy`。PostgreSQL 默认 `Burstable` + `Standard_B1ms` + `32 GB`，即文档中最小的开发向规格。

安全默认值：

- `allowAzureServicesToDatabase` 默认 `false`。只有当公网 ACI 无法通过私网或预批准网络路径连接 PostgreSQL 时才设为 `true`。
- `acrLoginServer`、`acrUsername`、`acrPassword` 默认留空，仅当镜像仓库需要由模板提供 basic 拉取凭据时填写。
- 模板创建 ACI 公网 IP，要求提供 `dnsNameLabel` 与 `caddyEmail`，公网只开放 Caddy HTTPS `443`。

当前限制：该 ACI 部署不提供 ARM64 机型选择；默认值是最小 PostgreSQL 开发规格，并非保证的 ARM 系列运行时。

## 持久化方式

模板默认 `persistenceMode=database+azureFile`。`distributionProfile=minimum` 会以 `azureFile` 覆盖该选择，不创建 PostgreSQL 资源；`nextgen` 保留所选模式。运行时行为见[持久化](../configuration/persistence.zh-CN.md)。

### `database+azureFile`

- Bicep、ARM 和 Portal 自定义 UI 的默认模式
- 代理配置存到 Azure Database for PostgreSQL，同时 `/app/data` 挂载到 Azure Files
- 生成的 Caddyfile、ACME 证书、价格同步输出等 `/app/data` 文件在容器替换后保留
- 可新建或复用 PostgreSQL 与存储资源

### `database`

- 仅 PostgreSQL 配置持久化，不使用 Azure Files
- 创建 PostgreSQL Flexible Server（或指向现有 server/database），以安全环境变量注入连接串
- `databaseName` 为空时创建 `aoaiproxy`；应用首次使用时自动创建 schema、table 和配置行
- `/app/data` 不持久：本地缓存、生成的 Caddyfile、ACME 证书和 Caddy 状态在容器替换后丢失

### `azureFile`

- ACI + Azure Files 挂载 `/app/data`，保存配置、Caddyfile 与 Caddy 状态
- 可新建或复用 storage/share；复用时 `fileShareName` 指定的共享必须已存在

### Azure Files 凭据

- Bicep/ARM 参数：`azureFileStorageAccountKey`；Portal UI 可选字段：**Azure Files storage account key**
- 填写后直接写入 ACI 卷定义，部署时不再调用 `listKeys`
- 未填写时，部署身份必须能调用 `listKeys`
- 两种方式下 ACI 都用 Shared Key 挂载。托管身份不能把挂载改为 AAD-only；若禁用了 shared key access，两条路径都不可用。需要无密钥且保留 `/app/data` 挂载语义时，请评估 ACA、AKS 或 VM。

原始 `az container create` 流程、身份与 RBAC 设置见 [ACI 持久化指南](aci-persistence.zh-CN.md)。

## 带自定义 UI 的 Azure Managed Application

打包、发布和使用 `createUiDefinition.json` 部署见 [Managed Application 打包指南](../../infra/azure_deployment_with_UI/README.zh-CN.md)。

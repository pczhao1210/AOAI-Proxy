# Azure Managed Application 包

[English](README.md) | [简体中文](README.zh-CN.md) | [Azure 部署](../../docs/deployment/azure.zh-CN.md)

本目录是服务目录（service catalog）形式的 Azure Managed Application 包源文件。

打包后的 Portal 体验默认使用组合持久化方式：

- `nextgen` 与 `minimum` 在同一镜像上选择运行范围，默认 `nextgen`
- `minimum` 强制使用 Azure Files 持久化，不创建 PostgreSQL
- 默认持久化模式为 PostgreSQL 配置持久化加 Azure Files `/app/data` 挂载，因此数据库和存储输入默认都显示
- 自定义 UI 提供数据库服务器名、数据库名、管理员用户名、密码和 SKU 选择
- 自定义 UI 要求 Caddy 证书邮箱、强管理密码和强客户端 API Key
- 生成的 ACI 端点仅在 `443` 暴露 Caddy HTTPS；Node `3000` 仅用于内部健康探针
- 数据库名留空时自动创建 `aoaiproxy`
- PostgreSQL 默认规格 `Burstable` + `Standard_B1ms`
- 仅当持久化模式改为纯 `database` 时隐藏存储输入；改为 `azureFile` 时隐藏数据库输入
- PostgreSQL Azure 服务 `0.0.0.0` 防火墙规则需显式勾选
- ACR basic 镜像拉取凭据默认留空，仅当所选镜像仓库需要时填写

Portal UI 支持用资源选择器选择现有 Foundry 或 Azure OpenAI 资源，并把其资源组传给部署模板。

包内必需文件：

- `mainTemplate.json`
- `createUiDefinition.json`

创建 `app.zip` 时，这两个文件必须位于 zip 根目录。

## 打包

在仓库根目录执行：

```bash
cd infra/azure_deployment_with_UI
zip -j app.zip mainTemplate.json createUiDefinition.json
```

## 使用 Azure CLI 发布定义

需要：

- 用于存放 managed application definition 的资源组
- 发布者对托管资源组授权所需的 principal ID 和 role definition ID
- 包 URI，或本目录中的本地文件

在本目录中直接使用本地文件：

```bash
az managedapp definition create \
  --resource-group <definition-rg> \
  --name aoai-proxy-managedapp \
  --location <location> \
  --display-name "AOAI Foundry Proxy" \
  --description "AOAI Foundry Proxy with custom UI for ACI deployment" \
  --lock-level ReadOnly \
  --authorizations <principalId>:<roleDefinitionId> \
  --create-ui-definition @createUiDefinition.json \
  --main-template @mainTemplate.json
```

使用上传到 Blob Storage 的 zip 包：

```bash
az managedapp definition create \
  --resource-group <definition-rg> \
  --name aoai-proxy-managedapp \
  --location <location> \
  --display-name "AOAI Foundry Proxy" \
  --description "AOAI Foundry Proxy with custom UI for ACI deployment" \
  --lock-level ReadOnly \
  --authorizations <principalId>:<roleDefinitionId> \
  --package-file-uri https://<storage>.blob.core.windows.net/<container>/app.zip
```

自定义 UI 把 distribution profile、数据库参数、存储参数、Foundry 资源选择和可选仓库凭据传给部署模板。模板只创建生效的 profile 与持久化模式所需的资源。

## 部署实例

获取定义 ID：

```bash
az managedapp definition show \
  --resource-group <definition-rg> \
  --name aoai-proxy-managedapp \
  --query id -o tsv
```

部署服务目录实例：

```bash
az managedapp create \
  --resource-group <application-rg> \
  --name aoai-proxy-instance \
  --location <location> \
  --kind ServiceCatalog \
  --managed-rg-id /subscriptions/<subscription-id>/resourceGroups/<managed-rg-name> \
  --managedapp-definition-id <definition-id>
```

如需通过 CLI 而非 Portal UI 提供参数，使用 `--parameters @<file>.json`。

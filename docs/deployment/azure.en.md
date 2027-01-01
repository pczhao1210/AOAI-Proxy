# Azure deployment

[English](azure.en.md) | [简体中文](azure.zh-CN.md) | [Docs index](../README.md)

## Deployment assets

- Bicep template: [infra/main.bicep](../../infra/main.bicep)
- ARM template for portal deployment: [infra/azuredeploy.json](../../infra/azuredeploy.json)
- Portal UI definition for managed app / custom portal packaging: [infra/createUiDefinition.json](../../infra/createUiDefinition.json)
- Example parameters: [infra/parameters/dev.json](../../infra/parameters/dev.json), [infra/parameters/prod.json](../../infra/parameters/prod.json)
- Azure Managed Application package: [package guide](../../infra/azure_deployment_with_UI/README.md)

[![Deploy to Azure](https://aka.ms/deploytoazurebutton)](https://portal.azure.com/#create/Microsoft.Template/uri/https%3A%2F%2Fraw.githubusercontent.com%2Fpczhao1210%2FAOAI-Proxy%2Faoai-nextgen%2Finfra%2Fazuredeploy.json)

The button targets the ARM JSON template because the portal button flow does not deploy remote Bicep files directly. The raw-template flow does not use `createUiDefinition.json`; use the Managed Application package for the custom create experience. The templates distinguish `new` and `existing` storage/database resources so policy-restricted environments can reuse pre-provisioned Azure Files or PostgreSQL resources.

## Deploy with Bicep

```bash
az deployment group create \
  --resource-group <rg> \
  --template-file infra/main.bicep \
  --parameters @infra/parameters/dev.json \
  --parameters adminPassword="$AOAI_PROXY_ADMIN_PASSWORD" proxyApiKey="$AOAI_PROXY_API_KEY"
```

## Deploy with ARM JSON

```bash
az deployment group create \
  --resource-group <rg> \
  --template-file infra/azuredeploy.json \
  --parameters @infra/parameters/prod.json \
  --parameters adminPassword="$AOAI_PROXY_ADMIN_PASSWORD" proxyApiKey="$AOAI_PROXY_API_KEY"
```

## Provisioned resources

- A container group with system-assigned managed identity
- Azure Database for PostgreSQL Flexible Server and a database child resource when `distributionProfile=nextgen` and `persistenceMode=database` or `database+azureFile`
- An optional PostgreSQL `0.0.0.0` Azure-services firewall rule only when `allowAzureServicesToDatabase=true`
- A storage account and Azure Files share only when `persistenceMode=azureFile` or `database+azureFile`
- Secure `CONFIG_DB_CONNECTION_STRING` injection when `persistenceMode=database` or `database+azureFile`
- Secure admin password and client API-key injection; the checked-in parameter files intentionally omit these values
- Caddy automatic HTTPS with only port `443` exposed publicly; Node port `3000` remains internal for health probes
- RBAC assignment for `Cognitive Services OpenAI User` on the target Azure OpenAI resource

The target Azure OpenAI / Foundry resource can live in a different resource group within the same subscription; set `cognitiveServicesAccountResourceGroup` when it differs. Empty `storageAccountName` and `databaseServerName` are auto-generated; an empty `databaseName` creates `aoaiproxy`. The PostgreSQL default is `Burstable` + `Standard_B1ms` + `32 GB`, the smallest documented development-oriented size.

Security defaults:

- `allowAzureServicesToDatabase` defaults to `false`. Set it to `true` only when this public ACI deployment cannot reach PostgreSQL through a private or pre-approved network path.
- `acrLoginServer`, `acrUsername`, and `acrPassword` default to empty. Fill them only when the image registry requires basic image-pull credentials from this template.
- The template creates a public ACI IP address, requires `dnsNameLabel` and `caddyEmail`, and exposes only Caddy HTTPS on port `443`.

Current limitation: this ACI deployment does not expose an ARM64 machine-family selector. The default is the smallest documented PostgreSQL development SKU, not a guaranteed ARM-series runtime.

## Persistence modes

The templates default to `persistenceMode=database+azureFile`. `distributionProfile=minimum` overrides the selection with `azureFile`, so no PostgreSQL resources are created; `nextgen` keeps the selected mode. Runtime behavior is described in [persistence](../configuration/persistence.en.md).

### `database+azureFile`

- Default for the Bicep, ARM, and portal UI flows
- Stores proxy configuration in Azure Database for PostgreSQL and mounts `/app/data` from Azure Files
- Keeps the generated Caddyfile, ACME certificates, pricing sync output, and other `/app/data` artifacts durable across container replacement
- Can create or reuse both PostgreSQL and storage resources

### `database`

- PostgreSQL-backed config persistence without Azure Files
- Creates PostgreSQL Flexible Server (or points to an existing server/database) and injects the connection string as a secure environment variable
- If `databaseName` is empty, the deployment creates `aoaiproxy`; the application creates the schema, table, and config row on first use
- `/app/data` is not persistent: local cache files, generated Caddyfile, ACME certificates, and Caddy state are lost on container replacement

### `azureFile`

- ACI + Azure Files mount at `/app/data` for config, Caddyfile, and Caddy state
- Can create new storage/share resources or reuse existing ones; an existing share named by `fileShareName` must already exist

### Azure Files credentials

- Bicep/ARM parameter: `azureFileStorageAccountKey`; portal UI field: **Azure Files storage account key** (optional)
- A supplied value is passed directly into the ACI volume definition, skipping deployment-time `listKeys`
- Without it, the deploying identity must be able to call `listKeys`
- Either way, ACI mounts with shared-key authentication. Managed identity does not turn the mount into an AAD-only flow. If shared-key access is disabled, neither path works; use ACA, AKS, or a VM if you need `/app/data` mount semantics without keys.

A raw `az container create` walkthrough, identity setup, and RBAC are in the [ACI persistence guide](aci-persistence.en.md).

## Azure Managed Application with custom UI

Use the [Managed Application package guide](../../infra/azure_deployment_with_UI/README.md) for packaging, publishing, and deploying with `createUiDefinition.json`.

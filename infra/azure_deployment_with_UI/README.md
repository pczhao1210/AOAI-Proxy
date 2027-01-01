# Azure Managed Application Package

[English](README.md) | [简体中文](README.zh-CN.md) | [Azure deployment](../../docs/deployment/azure.en.md)

This folder contains a service-catalog style Azure Managed Application package source.

The packaged portal experience defaults to the combined ACI persistence path:

- `nextgen` and `minimum` select runtime scope on the same image; `nextgen` remains the default
- `minimum` forces Azure Files persistence and does not provision PostgreSQL
- Default persistence mode is PostgreSQL config persistence plus an Azure Files `/app/data` mount, so both database and storage inputs are shown by default
- The custom UI exposes database server name, database name, admin username, admin password, and SKU selection
- The custom UI requires a Caddy certificate email, a strong proxy admin password, and a strong client API key
- The generated ACI endpoint exposes only Caddy HTTPS on port `443`; Node port `3000` remains internal for health probes
- Leaving the database name empty auto-creates `aoaiproxy`
- The default PostgreSQL size is `Burstable` + `Standard_B1ms`
- Storage inputs are hidden only when the mode is switched to `database`; database inputs are hidden only for `azureFile`
- The PostgreSQL Azure-services `0.0.0.0` firewall rule is an explicit opt-in checkbox
- ACR basic image-pull credentials default to empty and should be filled only when the selected image registry requires them

The portal UI can select an existing Foundry or Azure OpenAI resource with a resource picker and passes its resource group to the deployment template.

Required package files:

- `mainTemplate.json`
- `createUiDefinition.json`

When you create `app.zip`, these two files must be at the root of the zip file.

## Package

From the repository root:

```bash
cd infra/azure_deployment_with_UI
zip -j app.zip mainTemplate.json createUiDefinition.json
```

## Publish Definition With Azure CLI

You need:

- A resource group for the managed application definition
- A principal ID and role definition ID for the publisher authorization on the managed resource group
- Either a package URI or the local files in this folder

Example using local files directly:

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

Example using a package zip uploaded to Blob Storage:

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

The custom UI passes the distribution profile, database parameters, storage parameters, Foundry resource selection, and optional registry credentials into the deployment template. The template creates only the resources required by the effective profile and persistence mode.

## Deploy An Instance

Get the managed application definition ID:

```bash
az managedapp definition show \
  --resource-group <definition-rg> \
  --name aoai-proxy-managedapp \
  --query id -o tsv
```

Deploy a service catalog instance:

```bash
az managedapp create \
  --resource-group <application-rg> \
  --name aoai-proxy-instance \
  --location <location> \
  --kind ServiceCatalog \
  --managed-rg-id /subscriptions/<subscription-id>/resourceGroups/<managed-rg-name> \
  --managedapp-definition-id <definition-id>
```

If you want to supply parameters by CLI instead of the portal UI, use `--parameters @<file>.json`.
# Getting started (local run)

[English](getting-started.en.md) | [简体中文](getting-started.zh-CN.md) | [Docs index](../README.md)

Use [Node.js 24.24.0](https://nodejs.org/en/blog/release/v24.24.0) or a newer
patched 24.x release, as in CI and Docker. With nvm, run `nvm install` and
`nvm use` to select [.nvmrc](../../.nvmrc). The engine range also permits Node
26.15.0 or newer, but excludes Node 25. The proxy uses Node's built-in
`fetch()`, so updating the npm `undici` package alone does not patch it.

1. Copy the sample config:
   - `cp config/sample_config.json config/config.json`
2. Edit `config/config.json`:
   - Replace `upstreams[].baseUrl` with your Foundry or Azure OpenAI endpoint
   - Set `models[].targetModel` to the deployment identifier
   - Choose authentication for each upstream in the admin UI or with `upstreams[].auth`:
     - `mode = "managedIdentity"` uses the existing Azure credential and AAD token flow
     - `mode = "apiKey"` requires that upstream's `apiKey` and sends `api-key` or `x-api-key` as required by the route
     - Omitting the upstream mode preserves compatibility by inheriting the global `auth` configuration
   - Replace the default API key and admin credentials
3. Install dependencies and start:
   - `npm ci --engine-strict --strict-peer-deps --ignore-scripts`
   - Set `AOAI_PROXY_ADMIN_PASSWORD` and `AOAI_PROXY_API_KEY` to strong, unique secrets when `server.host` is not loopback (the sample config listens on `0.0.0.0`)
   - `npm run start`

## Non-loopback listeners

A non-loopback listener refuses to start unless admin authentication is enabled, the admin password is non-empty and not a known placeholder, and (while client API keys are required) the active API keys are non-empty and not placeholders. `ALLOW_INSECURE_PUBLIC_ADMIN=true` is the explicit override for these checks and is not recommended for normal deployments.

## Next steps

- [Call the API](api-usage.en.md)
- [Use the admin console](admin-console.en.md) at `/admin`
- [Runtime settings and environment variables](../configuration/runtime-settings.en.md)
- [Run with Docker](../deployment/docker.en.md) or [deploy to Azure](../deployment/azure.en.md)

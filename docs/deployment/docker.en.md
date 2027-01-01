# Docker

[English](docker.en.md) | [简体中文](docker.zh-CN.md) | [Docs index](../README.md)

## Build

- amd64 local image: `./start.sh --build`
- arm64 local image: `DOCKER_PLATFORM=linux/arm64 ./start.sh --build`
- amd64 build and push to ACR: `./start.sh --build --push`
- arm64 build and push to ACR: `DOCKER_PLATFORM=linux/arm64 ./start.sh --build --push`

The default amd64 image is `alexmcr.azurecr.io/aoai-proxy:nextgen-latest`. When `DOCKER_PLATFORM=linux/arm64`, the default tag changes to `nextgen-latest-arm64`. `IMAGE_REF`, `IMAGE_TAG`, `ACR_LOGIN_SERVER`, and `IMAGE_REPOSITORY` can override that selection. Pushes use credentials already stored by the local Docker CLI and never run a registry login command.

The helper injects the generated version and UTC build time into the image. Query `GET /version` without authentication to identify a running deployment:

```json
{
  "service": "aoai-proxy",
  "version": "nextgen-202608100257",
  "buildTime": "2026-08-10T02:57:55Z"
}
```

The default version uses the UTC build minute in `nextgen-YYYYMMDDHHmm` format. The same values are available as standard OCI image labels.

The Dockerfile tracks `NODE_MAJOR=24` and `CADDY_MAJOR=2`, and pins `ALPINE_VERSION=3.24` so the Node dependency stage and minimal Alpine runtime use the same musl release. The runtime copies only the Node executable instead of retaining npm, Yarn, and build headers. The helper runs `docker buildx build --pull` to refresh the base images. The runtime stage also applies Alpine package updates within the selected release. When reusing build metadata, add `--no-cache-filter runtime` to a direct buildx invocation to refresh those packages even if the base image has not changed.

A build without `--push` uses buildx `--load`; a combined build and push uses `--push` directly. Multi-platform output must be pushed because Docker cannot load a multi-platform manifest into the classic local image store.

The selected buildx builder must advertise every requested platform. Cross-building arm64 on an amd64 host normally requires QEMU/binfmt support. When calling buildx directly, pass the platform and build metadata:

```bash
docker buildx build --pull --load \
  --platform linux/amd64 \
  --build-arg NODE_MAJOR=24 \
  --build-arg ALPINE_VERSION=3.24 \
  --build-arg CADDY_MAJOR=2 \
  --build-arg AOAI_PROXY_VERSION=nextgen-202608100257 \
  --build-arg AOAI_PROXY_BUILD_TIME="$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  -t aoai-proxy:latest .
```

## Run

With Azure Files-style local persistence:

```bash
docker run --rm -p 127.0.0.1:3000:3000 \
  -e AOAI_PROXY_ADMIN_PASSWORD="$AOAI_PROXY_ADMIN_PASSWORD" \
  -e AOAI_PROXY_API_KEY="$AOAI_PROXY_API_KEY" \
  -v "$(pwd)/data:/app/data" \
  aoai-proxy:latest
```

With PostgreSQL-backed config persistence:

```bash
docker run --rm -p 127.0.0.1:3000:3000 \
  -e PERSISTENCE_MODE=database \
  -e AOAI_PROXY_ADMIN_PASSWORD="$AOAI_PROXY_ADMIN_PASSWORD" \
  -e AOAI_PROXY_API_KEY="$AOAI_PROXY_API_KEY" \
  -e CONFIG_DB_CONNECTION_STRING='postgresql://<user>:<password>@<server>.postgres.database.azure.com:5432/<database>?sslmode=require' \
  aoai-proxy:latest
```

When the container needs AAD upstream access, it uses `DefaultAzureCredential`, so provide service principal credentials for local development or a managed identity in Azure.

The container entrypoint treats both Node and Caddy as critical processes. If either exits unexpectedly, PID 1 terminates the container with a nonzero status so the platform restart policy can recover it. The ACI templates also probe Node directly at `http://127.0.0.1:3000/healthz`; this catches an unavailable application even if Caddy remains alive.

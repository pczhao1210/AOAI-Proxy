# Docker

[English](docker.en.md) | [简体中文](docker.zh-CN.md) | [文档索引](../index.zh-CN.md)

## 构建

- amd64 本地镜像：`./start.sh --build`
- arm64 本地镜像：`DOCKER_PLATFORM=linux/arm64 ./start.sh --build`
- amd64 构建并推送到 ACR：`./start.sh --build --push`
- arm64 构建并推送到 ACR：`DOCKER_PLATFORM=linux/arm64 ./start.sh --build --push`

amd64 默认镜像为 `alexmcr.azurecr.io/aoai-proxy:nextgen-latest`。设置 `DOCKER_PLATFORM=linux/arm64` 后，默认 tag 切换为 `nextgen-latest-arm64`。可通过 `IMAGE_REF`、`IMAGE_TAG`、`ACR_LOGIN_SERVER` 和 `IMAGE_REPOSITORY` 覆盖。推送只使用本机 Docker CLI 已保存的凭据，不执行 registry login。

构建脚本把生成的版本号和 UTC 构建时间注入镜像。无需鉴权请求 `GET /version` 即可确认运行中的部署版本：

```json
{
  "service": "aoai-proxy",
  "version": "nextgen-202608100257",
  "buildTime": "2026-08-10T02:57:55Z"
}
```

默认版本号使用 UTC 构建分钟，格式为 `nextgen-YYYYMMDDHHmm`；相同信息也写入标准 OCI 镜像标签。

Dockerfile 使用 `NODE_MAJOR=24` 与 `CADDY_MAJOR=2` 大版本基线，并固定 `ALPINE_VERSION=3.24`，使 Node 依赖构建阶段与最小化 Alpine 运行阶段使用相同的 musl 版本。运行镜像只复制 Node 可执行文件，不含 npm、Yarn 和构建头文件。构建脚本通过 `docker buildx build --pull` 刷新基础镜像，运行阶段还安装当前 Alpine 版本线内的系统包更新。复用构建元数据时，直接调用 buildx 可加 `--no-cache-filter runtime`，确保基础镜像未变化时也刷新系统包。

不带 `--push` 的构建使用 buildx `--load`；组合构建和推送直接使用 `--push`。多平台产物必须直接推送，因为经典本地镜像存储不能载入多平台 manifest。

所选 buildx builder 必须声明所有目标平台。在 amd64 主机交叉构建 arm64 通常还需要 QEMU/binfmt。直接调用 buildx 时，需传入平台和构建元数据：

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

## 运行

使用 Azure Files 风格本地持久化：

```bash
docker run --rm -p 127.0.0.1:3000:3000 \
  -e AOAI_PROXY_ADMIN_PASSWORD="$AOAI_PROXY_ADMIN_PASSWORD" \
  -e AOAI_PROXY_API_KEY="$AOAI_PROXY_API_KEY" \
  -v "$(pwd)/data:/app/data" \
  aoai-proxy:latest
```

使用 PostgreSQL 配置持久化：

```bash
docker run --rm -p 127.0.0.1:3000:3000 \
  -e PERSISTENCE_MODE=database \
  -e AOAI_PROXY_ADMIN_PASSWORD="$AOAI_PROXY_ADMIN_PASSWORD" \
  -e AOAI_PROXY_API_KEY="$AOAI_PROXY_API_KEY" \
  -e CONFIG_DB_CONNECTION_STRING='postgresql://<user>:<password>@<server>.postgres.database.azure.com:5432/<database>?sslmode=require' \
  aoai-proxy:latest
```

容器需要 AAD 上游访问时使用 `DefaultAzureCredential`，本地开发请提供服务主体凭据，在 Azure 中使用托管身份。

容器入口把 Node 和 Caddy 都视为关键进程；任一进程异常退出时，PID 1 让容器以非零状态结束，以便平台重启策略恢复服务。ACI 模板还直接探测 `http://127.0.0.1:3000/healthz`，即使 Caddy 仍在运行，也能识别 Node 不可用。

# syntax=docker/dockerfile:1

ARG NODE_MAJOR=24
ARG CADDY_MAJOR=2
ARG ALPINE_VERSION=3.24

FROM caddy:${CADDY_MAJOR}-alpine AS caddy

FROM node:${NODE_MAJOR}-alpine${ALPINE_VERSION} AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --engine-strict --strict-peer-deps --ignore-scripts

FROM alpine:${ALPINE_VERSION} AS runtime
WORKDIR /app
ARG AOAI_PROXY_VERSION=unknown
ARG AOAI_PROXY_BUILD_TIME=unknown
ENV NODE_ENV=production
ENV AOAI_PROXY_VERSION=${AOAI_PROXY_VERSION} \
	AOAI_PROXY_BUILD_TIME=${AOAI_PROXY_BUILD_TIME}
LABEL org.opencontainers.image.title="AOAI Proxy" \
	org.opencontainers.image.version=${AOAI_PROXY_VERSION} \
	org.opencontainers.image.created=${AOAI_PROXY_BUILD_TIME}

# Node runs as a standalone binary; omit npm, Yarn, and build headers from runtime.
RUN apk upgrade --no-cache \
	&& addgroup -g 1000 node \
	&& adduser -u 1000 -G node -s /bin/sh -D node \
	&& apk add --no-cache libstdc++
COPY --from=deps /usr/local/bin/node /usr/local/bin/node
COPY --from=deps /usr/local/LICENSE /usr/local/LICENSE

# App code
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY pricing ./pricing
COPY public ./public
COPY docker/start.sh /app/start.sh
COPY --from=caddy /usr/bin/caddy /usr/sbin/caddy

# Default config inside image (copied to /app/data/config.json on first run)
COPY config/sample_config.json ./config/config.json
ENV CONFIG_PATH=/app/data/config.json

# Persistent data dir (mount a volume to /app/data)
RUN mkdir -p /app/data \
	&& chmod +x /app/start.sh /usr/sbin/caddy

EXPOSE 3000 443
CMD ["/app/start.sh"]

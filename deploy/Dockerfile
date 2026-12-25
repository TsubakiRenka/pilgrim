# syntax=docker/dockerfile:1
# Pilgrim —— 单容器 All-in-One 镜像（PostgreSQL 16 + pgvector + Node 22 + ffmpeg + API/Web + Worker）
# 单端口（8080）+ 单数据卷（/data -> /data/pgdata + /data/app），按 Worker -> API -> PostgreSQL 顺序优雅停机。

FROM node:22-bookworm-slim AS manifests
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json

FROM manifests AS build
ARG NPM_REGISTRY=https://registry.npmmirror.com
RUN npm ci --no-audit --no-fund --registry=${NPM_REGISTRY}
COPY tsconfig.base.json ./
COPY packages ./packages
COPY apps ./apps
COPY plugins ./plugins
RUN npm run build

FROM manifests AS prod-deps
ARG NPM_REGISTRY=https://registry.npmmirror.com
RUN npm ci --omit=dev --no-audit --no-fund --registry=${NPM_REGISTRY}

FROM pgvector/pgvector:pg16 AS runtime
ENV NODE_ENV=production \
    PORT=8080 \
    PGDATA=/data/pgdata \
    DATA_DIR=/data/app \
    WEB_DIST_DIR=/app/apps/web/dist \
    POSTGRES_DB=companion \
    POSTGRES_USER=companion
WORKDIR /app

# 从同架构 Debian 构建阶段复用 Node 22 运行时，并安装 ffmpeg/ffprobe（修复 NEW-05 视频抽帧）、ca-certificates 与 libatomic1。
# 支持通过 APT_MIRROR 指定镜像源，默认在官方源超时时自动回退至 mirrors.aliyun.com，兼顾国内 NAS 与海外 CI。
ARG APT_MIRROR=""
COPY --from=build /usr/local/bin/node /usr/local/bin/node
RUN set -eux \
 && rm -f /etc/apt/sources.list.d/pgdg.list /etc/apt/sources.list.d/pgdg.sources \
 && if [ -n "${APT_MIRROR}" ]; then \
      find /etc/apt -type f \( -name '*.list' -o -name '*.sources' \) -exec sed -i "s|deb\.debian\.org|${APT_MIRROR}|g; s|security\.debian\.org|${APT_MIRROR}|g" {} +; \
    elif ! apt-get update -o Acquire::http::Timeout=10 -o Acquire::Retries=1; then \
      find /etc/apt -type f \( -name '*.list' -o -name '*.sources' \) -exec sed -i 's|deb\.debian\.org|mirrors.aliyun.com|g; s|security\.debian\.org|mirrors.aliyun.com|g' {} +; \
    fi \
 && apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg ca-certificates libatomic1 \
 && rm -rf /var/lib/apt/lists/* \
 && node -v \
 && ffmpeg -version | head -n 1 \
 && ffprobe -version | head -n 1

# 固定非 root 应用账号 uid/gid 10001 运行 API 与 Worker（PostgreSQL 以官方 postgres 账号运行）。
RUN groupadd -g 10001 app \
 && useradd -u 10001 -g app -m -d /home/app -s /usr/sbin/nologin app

# 生产依赖与编译产物
COPY --from=prod-deps /app/node_modules ./node_modules
COPY package.json ./
COPY --from=build /app/packages/contracts/package.json ./packages/contracts/package.json
COPY --from=build /app/packages/contracts/dist ./packages/contracts/dist
COPY --from=build /app/apps/server/package.json ./apps/server/package.json
COPY --from=build /app/apps/server/dist ./apps/server/dist
COPY --from=build /app/apps/server/migrations ./apps/server/migrations
COPY --from=build /app/apps/web/dist ./apps/web/dist
COPY --from=build /app/plugins ./plugins
COPY scripts/backup.sh scripts/restore.sh ./scripts/
COPY deploy/entrypoint.sh /app/entrypoint.sh

RUN sed -i 's/\r$//' /app/entrypoint.sh /app/scripts/backup.sh /app/scripts/restore.sh \
 && chmod +x /app/entrypoint.sh /app/scripts/backup.sh /app/scripts/restore.sh \
 && mkdir -p /data/pgdata /data/app \
 && chown -R 10001:10001 /app /data/app \
 && chown -R postgres:postgres /data/pgdata

VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=12 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

ENTRYPOINT ["/app/entrypoint.sh"]

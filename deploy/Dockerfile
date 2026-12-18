# syntax=docker/dockerfile:1
# 陪伴型 AI —— API / Worker 共用镜像（linux/amd64）
# 多阶段：依赖清单 -> 全量构建 -> 仅生产依赖 -> 最小运行时。

FROM node:22-bookworm-slim AS manifests
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/contracts/package.json packages/contracts/package.json
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json

FROM manifests AS build
RUN npm ci --no-audit --no-fund --registry=https://registry.npmmirror.com
COPY tsconfig.base.json ./
COPY packages ./packages
COPY apps ./apps
COPY plugins ./plugins
RUN npm run build

FROM manifests AS prod-deps
RUN npm ci --omit=dev --no-audit --no-fund --registry=https://registry.npmmirror.com

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=3000
WORKDIR /app

# 固定非 root uid/gid 10001（文档 5.3 / 13.x）。
RUN groupadd -g 10001 app \
 && useradd -u 10001 -g app -m -d /home/app -s /usr/sbin/nologin app

# 生产依赖（含 workspace 符号链接）。
COPY --from=prod-deps /app/node_modules ./node_modules
COPY package.json ./

# @companion/contracts：package.json + 编译产物（符号链接目标）。
COPY --from=build /app/packages/contracts/package.json ./packages/contracts/package.json
COPY --from=build /app/packages/contracts/dist ./packages/contracts/dist

# server：编译产物 + SQL 迁移。
COPY --from=build /app/apps/server/package.json ./apps/server/package.json
COPY --from=build /app/apps/server/dist ./apps/server/dist
COPY --from=build /app/apps/server/migrations ./apps/server/migrations
# 第一方插件与内嵌 SDK（运行时由插件宿主以受控子进程启动）。
COPY --from=build /app/plugins ./plugins

RUN mkdir -p /data && chown -R 10001:10001 /data /app
USER app

EXPOSE 3000
# 健康检查由 compose 定义；此处保留镜像级提示。
HEALTHCHECK --interval=10s --timeout=5s --retries=12 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "apps/server/dist/main.js"]

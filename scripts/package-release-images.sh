#!/usr/bin/env bash
# 构建并打包 linux/amd64 发布镜像（API/Worker、Web/Caddy、pgvector）。
# 产物只写入已被 .gitignore 忽略的 release/<tag>/ 目录，不会提交到 Git。
#
# 可选环境变量：
#   IMAGE_TAG=0.1.0-<shortSHA>   覆盖自动推导的 tag（默认 package.json 版本 + 当前提交短 SHA）
#   SOURCE_COMMIT=<full SHA>     覆盖 manifest 记录的源提交（默认 git rev-parse HEAD）
#   SKIP_BUILD=1                 跳过 docker build/pull，直接保存本地已存在的镜像
#   DOCKER_BUILD_NETWORK=host    传给 docker build 的 --network 参数（特殊环境使用）
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

for cmd in docker node tar sha256sum; do
  if ! command -v "$cmd" >/dev/null 2>&1; then
    echo "缺少命令：$cmd" >&2
    exit 1
  fi
done

VERSION="$(node -p "require('./package.json').version")"
if [[ -z "${SOURCE_COMMIT:-}" ]]; then
  SOURCE_COMMIT="$(git rev-parse HEAD)"
fi
SHORT_SHA="${SOURCE_COMMIT:0:7}"
TAG="${IMAGE_TAG:-${VERSION}-${SHORT_SHA}}"
APP_IMAGE="pilgrim-app:${TAG}"
WEB_IMAGE="pilgrim-web:${TAG}"
PG_IMAGE="pgvector/pgvector:pg16"

if [[ "${SKIP_BUILD:-0}" != "1" ]]; then
  if [[ -n "$(git status --porcelain --untracked-files=no)" ]]; then
    echo "工作树存在未提交改动，请先提交最终版本后再构建发布镜像。" >&2
    exit 1
  fi
fi

if [[ "${SKIP_BUILD:-0}" != "1" ]]; then
  BUILD_ARGS=(--platform linux/amd64)
  if [[ -n "${DOCKER_BUILD_NETWORK:-}" ]]; then
    BUILD_ARGS+=(--network "${DOCKER_BUILD_NETWORK}")
  fi
  echo "[release] 构建 ${APP_IMAGE}（linux/amd64）"
  docker build "${BUILD_ARGS[@]}" -t "$APP_IMAGE" -f deploy/Dockerfile .
  echo "[release] 构建 ${WEB_IMAGE}（linux/amd64）"
  docker build "${BUILD_ARGS[@]}" -t "$WEB_IMAGE" -f deploy/Dockerfile.caddy .
  echo "[release] 拉取 ${PG_IMAGE}（linux/amd64）"
  docker pull --platform linux/amd64 "$PG_IMAGE"
fi

APP_ARCH="$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$APP_IMAGE")"
WEB_ARCH="$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$WEB_IMAGE")"
PG_ARCH="$(docker image inspect --format '{{.Os}}/{{.Architecture}}' "$PG_IMAGE")"
if [[ "$APP_ARCH" != "linux/amd64" || "$WEB_ARCH" != "linux/amd64" || "$PG_ARCH" != "linux/amd64" ]]; then
  echo "镜像架构不符合 linux/amd64：app=${APP_ARCH} web=${WEB_ARCH} pg=${PG_ARCH}" >&2
  exit 1
fi

APP_DIGEST="$(docker image inspect --format '{{.Id}}' "$APP_IMAGE")"
WEB_DIGEST="$(docker image inspect --format '{{.Id}}' "$WEB_IMAGE")"
PG_DIGEST="$(docker image inspect --format '{{.Id}}' "$PG_IMAGE")"

RELEASE_ROOT="$ROOT_DIR/release"
OUT_DIR="$RELEASE_ROOT/$TAG"
ARCHIVE="$RELEASE_ROOT/pilgrim-images-${TAG}-linux-amd64.tar.gz"

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR/deploy"

echo "[release] 导出镜像 tar"
docker save -o "$OUT_DIR/pilgrim-app-${TAG}.tar" "$APP_IMAGE"
docker save -o "$OUT_DIR/pilgrim-web-${TAG}.tar" "$WEB_IMAGE"
docker save -o "$OUT_DIR/pgvector-pg16.tar" "$PG_IMAGE"

cp deploy/compose.yaml "$OUT_DIR/deploy/compose.yaml"
cp deploy/compose.prebuilt.yaml "$OUT_DIR/deploy/compose.prebuilt.yaml"
cp deploy/.env.example "$OUT_DIR/deploy/.env.example"
cp deploy/Caddyfile "$OUT_DIR/deploy/Caddyfile"
cp deploy/Caddyfile.https.example "$OUT_DIR/deploy/Caddyfile.https.example"

BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
cat > "$OUT_DIR/manifest.txt" <<EOF
source_commit=${SOURCE_COMMIT}
tag=${TAG}
version=${VERSION}
platform=linux/amd64
built_at=${BUILT_AT}
pilgrim_app_image=${APP_IMAGE}
pilgrim_app_digest=${APP_DIGEST}
pilgrim_web_image=${WEB_IMAGE}
pilgrim_web_digest=${WEB_DIGEST}
pgvector_image=${PG_IMAGE}
pgvector_digest=${PG_DIGEST}
EOF

cat > "$OUT_DIR/LOAD_AND_RUN.md" <<EOF
# Pilgrim 镜像包 ${TAG}（linux/amd64）

## 1. 加载镜像

\`\`\`bash
docker load -i pilgrim-app-${TAG}.tar
docker load -i pilgrim-web-${TAG}.tar
docker load -i pgvector-pg16.tar
\`\`\`

## 2. 配置

\`\`\`bash
cp deploy/.env.example deploy/.env
# 编辑 deploy/.env：设置强随机 POSTGRES_PASSWORD 与 32 字节随机数的 base64 APP_MASTER_KEY
# 可用 openssl rand -base64 32 生成 APP_MASTER_KEY。
\`\`\`

## 3. 启动（使用预构建镜像，不重新源码构建）

\`\`\`bash
export PILGRIM_IMAGE_TAG=${TAG}
# 新安装使用项目名 pilgrim；已有安装请将 -p 后的名称替换为原项目名。
docker compose -p pilgrim \\
  -f deploy/compose.yaml -f deploy/compose.prebuilt.yaml \\
  --env-file deploy/.env up -d --no-build
\`\`\`

默认入口：\`http://127.0.0.1:\${HTTP_PORT:-8080}/\`，健康检查：\`http://127.0.0.1:\${HTTP_PORT:-8080}/healthz\`。

> 默认 \`deploy/compose.yaml\` 的源码构建方式未被修改；\`deploy/compose.prebuilt.yaml\` 仅作为预构建镜像部署的独立覆盖文件。
> 升级/停服前请备份 \`deploy/data/\`，不要提交 \`deploy/.env\` 或任何数据卷内容。
EOF

(
  cd "$OUT_DIR"
  find . -type f ! -name 'SHA256SUMS' -print0 \
    | LC_ALL=C sort -z \
    | while IFS= read -r -d '' file; do
        sha256sum "$file"
      done > SHA256SUMS
)

rm -f "$ARCHIVE"
tar -czf "$ARCHIVE" -C "$RELEASE_ROOT" "$TAG"

echo "[release] 完成：$ARCHIVE"
echo "[release] 大小：$(du -h "$ARCHIVE" | cut -f1)"
echo "[release] SHA256：$(sha256sum "$ARCHIVE" | cut -d' ' -f1)"
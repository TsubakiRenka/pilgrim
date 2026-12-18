#!/usr/bin/env bash
# NAS / Linux 部署前检查：架构、Docker Compose、端口、数据目录。
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "==> 系统架构"
ARCH="$(uname -m)"
echo "    $ARCH"
if [[ "$ARCH" != "x86_64" ]]; then
  echo "    [警告] 文档目标架构为 linux/amd64（x86_64）。当前为 $ARCH；"
  echo "           本项目无原生编译依赖，arm64 通常也可运行，但未在目标环境验证。"
fi

echo "==> Docker"
if ! command -v docker >/dev/null 2>&1; then
  echo "    [错误] 未找到 docker，请先安装 Docker Engine / Compose 插件。"
  exit 1
fi
docker --version

if docker compose version >/dev/null 2>&1; then
  docker compose version
else
  echo "    [错误] 未找到 'docker compose'（需要 Compose v2 插件）。"
  exit 1
fi

echo "==> 环境文件"
if [[ ! -f deploy/.env ]]; then
  echo "    [错误] deploy/.env 不存在，请先运行 bash scripts/gen-secrets.sh"
  exit 1
fi
if grep -q 'change-me' deploy/.env; then
  echo "    [错误] deploy/.env 仍含 change-me 占位密钥，请重新运行 gen-secrets.sh"
  exit 1
fi
echo "    deploy/.env 已就绪"
if grep -q '^APP_PUBLIC_URL=' deploy/.env; then
  echo "    [提示] deploy/.env 含已废弃的 APP_PUBLIC_URL，可删除该行（服务端已不再读取）。"
fi
pg_pw_val="$(grep -E '^POSTGRES_PASSWORD=' deploy/.env | head -n1 | cut -d= -f2- | tr -d '\r' || true)"
if [[ -z "$pg_pw_val" ]]; then
  echo "    [错误] deploy/.env 缺少 POSTGRES_PASSWORD，请重新运行 scripts/gen-secrets.sh。" >&2
  exit 1
fi
if command -v base64 >/dev/null 2>&1; then
  # B3：显式取值并检查，避免 set -euo pipefail 下 grep/base64 失败导致静默退出。
  key_val="$(grep -E '^APP_MASTER_KEY=' deploy/.env | head -n1 | cut -d= -f2- | tr -d '\r' || true)"
  if [[ -z "$key_val" ]]; then
    echo "    [错误] deploy/.env 缺少 APP_MASTER_KEY（需为 32 字节随机数的 base64），生产环境将拒绝启动。" >&2
    exit 1
  fi
  KEY_BYTES="$(printf '%s' "$key_val" | base64 -d 2>/dev/null | wc -c | tr -d ' ' || true)"
  if [[ "${KEY_BYTES:-0}" != "32" ]]; then
    echo "    [错误] APP_MASTER_KEY 解码后不是 32 字节（当前 ${KEY_BYTES:-0} 字节），生产环境将拒绝启动。" >&2
    exit 1
  fi
  echo "    APP_MASTER_KEY 长度为 32 字节"
fi

echo "==> 端口占用（默认 8080）"
HTTP_PORT="$(grep -E '^HTTP_PORT=' deploy/.env | cut -d= -f2 || true)"
HTTP_PORT="${HTTP_PORT:-8080}"
if command -v ss >/dev/null 2>&1; then
  if ss -ltn "( sport = :${HTTP_PORT} )" | tail -n +2 | grep -q .; then
    echo "    [警告] 宿主端口 ${HTTP_PORT} 已被占用，请修改 deploy/.env 的 HTTP_PORT 或停止占用服务。"
  else
    echo "    端口 ${HTTP_PORT} 空闲"
  fi
elif command -v lsof >/dev/null 2>&1; then
  if lsof -iTCP:"${HTTP_PORT}" -sTCP:LISTEN >/dev/null 2>&1; then
    echo "    [警告] 端口 ${HTTP_PORT} 已被占用。"
  else
    echo "    端口 ${HTTP_PORT} 空闲"
  fi
else
  echo "    [跳过] 未找到 ss/lsof，无法检查端口占用。"
fi

echo "==> 数据目录"
mkdir -p deploy/data/pg deploy/data/app deploy/data/backups
if [[ -w deploy/data ]]; then
  echo "    deploy/data 可写"
else
  echo "    [错误] deploy/data 不可写，请调整目录权限（api/worker 容器内使用 uid 10001）。"
  exit 1
fi

# FIX-31：api/worker 以非 root uid 10001 运行（只读根文件系统，仅 /data 与 /tmp 可写）；
# PostgreSQL 官方镜像以 uid 999 运行。宿主目录归属不匹配会导致启动失败。
APP_UID=10001
PG_UID=999
if [[ "$(id -u)" == "0" ]]; then
  chown -R "${APP_UID}:${APP_UID}" deploy/data/app deploy/data/backups
  chown -R "${PG_UID}:${PG_UID}" deploy/data/pg
  echo "    已修正目录归属：data/app -> ${APP_UID}，data/pg -> ${PG_UID}"
else
  APP_OWNER="$(stat -c %u deploy/data/app 2>/dev/null || echo unknown)"
  PG_OWNER="$(stat -c %u deploy/data/pg 2>/dev/null || echo unknown)"
  if [[ "$APP_OWNER" != "$APP_UID" ]]; then
    echo "    [错误] deploy/data/app 当前属主 uid=${APP_OWNER}，需为 uid=${APP_UID}。"
    echo "           请执行：sudo chown -R ${APP_UID}:${APP_UID} deploy/data/app deploy/data/backups"
    exit 1
  fi
  if [[ "$PG_OWNER" != "$PG_UID" ]]; then
    echo "    [警告] deploy/data/pg 当前属主 uid=${PG_OWNER}，PostgreSQL 容器通常需要 uid=${PG_UID}。"
    echo "           如初始化数据库失败，请执行：sudo chown -R ${PG_UID}:${PG_UID} deploy/data/pg"
  fi
  echo "    数据目录归属检查通过"
fi

echo ""
echo "检查完成。启动命令："
echo "  docker compose --env-file deploy/.env -f deploy/compose.yaml up -d --build"

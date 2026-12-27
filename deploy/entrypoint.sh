#!/usr/bin/env bash
# Pilgrim 单容器 All-in-One 入口脚本（PostgreSQL 16 + pgvector + Node 22 API/Web + Worker + ffmpeg）。
# 职责：
#   1) 准备持久化卷（/data/pgdata 与 /data/app）权限；不删除、不重置任何历史数据；
#   2) 若 /data/pgdata 尚未初始化，以 postgres 用户执行 initdb；随后仅监听 127.0.0.1:5432；
#   3) 幂等创建/更新角色与数据库并确保 pgvector 扩展可用；
#   4) 依次以非 root app 用户启动 API（自动执行幂等迁移并托管 Web SPA）→ 等待 /healthz → 启动 Worker；
#   5) 捕获 SIGTERM/SIGINT，按 Worker → API → PostgreSQL (fast stop) 顺序优雅停机，防止 WAL 损坏。
set -euo pipefail

export PATH="/usr/lib/postgresql/16/bin:/usr/local/bin:/usr/bin:/bin:${PATH:-}"

PGDATA="${PGDATA:-/data/pgdata}"
DATA_DIR="${DATA_DIR:-/data/app}"
PORT="${PORT:-8080}"
POSTGRES_DB="${POSTGRES_DB:-companion}"
POSTGRES_USER="${POSTGRES_USER:-companion}"
POSTGRES_PASSWORD="${POSTGRES_PASSWORD:-}"
PG_SHARED_BUFFERS="${PG_SHARED_BUFFERS:-512MB}"
PG_MAX_CONNECTIONS="${PG_MAX_CONNECTIONS:-60}"

if [[ -z "${APP_MASTER_KEY:-}" ]]; then
  echo "[pilgrim] 错误：必须提供 APP_MASTER_KEY（32 字节随机数 base64），不可留空。" >&2
  exit 1
fi
if [[ -z "${POSTGRES_PASSWORD}" ]]; then
  echo "[pilgrim] 错误：必须提供 POSTGRES_PASSWORD，不可留空。" >&2
  exit 1
fi

export PGDATA DATA_DIR PORT POSTGRES_DB POSTGRES_USER POSTGRES_PASSWORD
export WEB_DIST_DIR="${WEB_DIST_DIR:-/app/apps/web/dist}"
export NODE_ENV="${NODE_ENV:-production}"

mkdir -p "$PGDATA" "$DATA_DIR" /var/run/postgresql
chown -R postgres:postgres "$PGDATA" /var/run/postgresql
chmod 700 "$PGDATA"
chown -R 10001:10001 "$DATA_DIR"

# 1) 仅当 PGDATA 为空目录且无 PG_VERSION 时初始化，绝不覆盖已有历史数据。
if [[ ! -s "$PGDATA/PG_VERSION" ]]; then
  echo "[pilgrim] 初始化全新 PostgreSQL 16 数据目录：$PGDATA"
  gosu postgres initdb \
    --username=postgres \
    --encoding=UTF8 \
    --locale=C.UTF-8 \
    --auth-local=trust \
    --auth-host=scram-sha-256 \
    -D "$PGDATA"
fi

# 2) 启动内嵌 PostgreSQL（仅绑定容器内 127.0.0.1:5432，不对外暴露数据库端口）。
echo "[pilgrim] 启动内嵌 PostgreSQL 16 + pgvector..."
gosu postgres pg_ctl -D "$PGDATA" \
  -o "-c listen_addresses=127.0.0.1 -c port=5432 -c shared_buffers=${PG_SHARED_BUFFERS} -c max_connections=${PG_MAX_CONNECTIONS} -c unix_socket_directories=/var/run/postgresql" \
  -w start

PG_READY=0
for i in $(seq 1 30); do
  if gosu postgres pg_isready -h 127.0.0.1 -p 5432 >/dev/null 2>&1; then
    PG_READY=1
    break
  fi
  sleep 1
done
if [[ "$PG_READY" -ne 1 ]]; then
  echo "[pilgrim] 错误：内嵌 PostgreSQL 在 30 秒内未能就绪，终止启动" >&2
  exit 1
fi

# 3) 幂等创建/同步应用账号、数据库与 pgvector 扩展（通过环境变量传参，不将密码写入命令日志）。
gosu postgres psql -v ON_ERROR_STOP=1 --dbname postgres \
  -v app_user="$POSTGRES_USER" \
  -v app_pass="$POSTGRES_PASSWORD" \
  -v app_db="$POSTGRES_DB" <<'EOSQL' >/dev/null
SELECT format('CREATE ROLE %I WITH LOGIN PASSWORD %L', :'app_user', :'app_pass')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_user')
\gexec
SELECT format('ALTER ROLE %I WITH LOGIN PASSWORD %L', :'app_user', :'app_pass')
\gexec
SELECT format('CREATE DATABASE %I OWNER %I', :'app_db', :'app_user')
WHERE NOT EXISTS (SELECT 1 FROM pg_database WHERE datname = :'app_db')
\gexec
EOSQL

gosu postgres psql -v ON_ERROR_STOP=1 --dbname "$POSTGRES_DB" -c "CREATE EXTENSION IF NOT EXISTS vector;" >/dev/null

# 对密码进行 URL 编码构造内部连接串，不打印连接串。
ENC_PW="$(node -e "process.stdout.write(encodeURIComponent(process.env.POSTGRES_PASSWORD || ''))")"
export DATABASE_URL="postgres://${POSTGRES_USER}:${ENC_PW}@127.0.0.1:5432/${POSTGRES_DB}"

API_PID=""
WORKER_PID=""
SHUTTING_DOWN=0

shutdown_all() {
  if [[ "$SHUTTING_DOWN" -eq 1 ]]; then return; fi
  SHUTTING_DOWN=1
  echo "[pilgrim] 收到停机信号，按 Worker -> API -> PostgreSQL 顺序优雅退出..."
  if [[ -n "$WORKER_PID" ]] && kill -0 "$WORKER_PID" 2>/dev/null; then
    kill -TERM "$WORKER_PID" 2>/dev/null || true
    for _ in $(seq 1 20); do
      kill -0 "$WORKER_PID" 2>/dev/null || break
      sleep 1
    done
    kill -KILL "$WORKER_PID" 2>/dev/null || true
  fi
  if [[ -n "$API_PID" ]] && kill -0 "$API_PID" 2>/dev/null; then
    kill -TERM "$API_PID" 2>/dev/null || true
    for _ in $(seq 1 15); do
      kill -0 "$API_PID" 2>/dev/null || break
      sleep 1
    done
    kill -KILL "$API_PID" 2>/dev/null || true
  fi
  gosu postgres pg_ctl -D "$PGDATA" -m fast -w stop || true
  echo "[pilgrim] 优雅退出完成。"
}

trap 'shutdown_all; exit 0' SIGTERM SIGINT

# 4) 以非 root app 用户启动 API（含自动迁移与 Web SPA 托管），等待 /healthz 就绪。
echo "[pilgrim] 启动 API + Web 服务（端口 ${PORT}）..."
gosu app node /app/apps/server/dist/main.js &
API_PID=$!

API_READY=0
for i in $(seq 1 60); do
  if ! kill -0 "$API_PID" 2>/dev/null; then
    echo "[pilgrim] 错误：API 进程启动阶段意外退出。" >&2
    shutdown_all
    exit 1
  fi
  if node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))" 2>/dev/null; then
    API_READY=1
    break
  fi
  sleep 1
done

if [[ "$API_READY" -ne 1 ]]; then
  echo "[pilgrim] 错误：API 健康检查超时。" >&2
  shutdown_all
  exit 1
fi

# 5) 启动后台 Worker。
echo "[pilgrim] 启动 Worker 服务..."
gosu app node /app/apps/server/dist/worker.js &
WORKER_PID=$!

echo "[pilgrim] 单容器全部服务已就绪（PostgreSQL 16 + API/Web + Worker）。"

# 6) 监控子进程：任一核心进程异常退出即触发全量优雅停机，交由 Docker 重启策略拉起。
while true; do
  if ! kill -0 "$API_PID" 2>/dev/null; then
    echo "[pilgrim] API 进程异常退出，触发整容器停机..." >&2
    shutdown_all
    exit 1
  fi
  if ! kill -0 "$WORKER_PID" 2>/dev/null; then
    echo "[pilgrim] Worker 进程异常退出，触发整容器停机..." >&2
    shutdown_all
    exit 1
  fi
  if ! gosu postgres pg_isready -h 127.0.0.1 -p 5432 >/dev/null 2>&1; then
    echo "[pilgrim] PostgreSQL 异常退出，触发整容器停机..." >&2
    shutdown_all
    exit 1
  fi
  sleep 2 &
  wait $! || true
done

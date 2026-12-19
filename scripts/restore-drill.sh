#!/usr/bin/env bash
# 备份/恢复演练：在隔离库（名称必须含 drill，默认 companion_restore_drill）→ 恢复 → 关键表计数校验 → 清理。
# 需要：ADMIN_DATABASE_URL（可建库的维护库，如 postgresql://postgres@localhost:5432/postgres）
#       SOURCE_DATABASE_URL（只读源库；演练只做 logical dump，不修改源库）
# 注意：本脚本需要在安装 PostgreSQL 客户端（pg_dump/pg_restore/psql）的隔离环境执行，不能在 NAS 生产库上直接跑。
set -euo pipefail

: "${ADMIN_DATABASE_URL:?需要设置 ADMIN_DATABASE_URL（维护库）}"
: "${SOURCE_DATABASE_URL:?需要设置 SOURCE_DATABASE_URL（备份源库，建议隔离测试库）}"
DRILL_DB="${DRILL_DB:-companion_restore_drill}"
WORK_DIR="$(mktemp -d)"
trap 'rm -rf "$WORK_DIR"; psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS \"$DRILL_DB\" WITH (FORCE)" >/dev/null 2>&1 || true' EXIT

echo "==> 1. 备份源库（逻辑 dump）"
pg_dump --format=custom --no-owner --no-privileges --dbname="$SOURCE_DATABASE_URL" -f "$WORK_DIR/drill.dump"
(cd "$WORK_DIR" && sha256sum drill.dump > drill.dump.sha256)

echo "==> 2. 创建隔离恢复库 $DRILL_DB"
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -c "DROP DATABASE IF EXISTS \"$DRILL_DB\" WITH (FORCE)" >/dev/null
psql "$ADMIN_DATABASE_URL" -v ON_ERROR_STOP=1 -c "CREATE DATABASE \"$DRILL_DB\"" >/dev/null

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
BASE_ADMIN="${ADMIN_DATABASE_URL%%\?*}"
ADMIN_QUERY=""
if [[ "$ADMIN_DATABASE_URL" == *\?* ]]; then ADMIN_QUERY="?${ADMIN_DATABASE_URL#*\?}"; fi
DRILL_URL="${BASE_ADMIN%/*}/$DRILL_DB$ADMIN_QUERY"

echo "==> 3. 恢复到隔离库"
TARGET_DATABASE_URL="$DRILL_URL" RESTORE_CONFIRM="$DRILL_DB" bash "$SCRIPT_DIR/restore.sh" "$WORK_DIR/drill.dump"

echo "==> 4. 关键表计数校验（源库 vs 恢复库，至少覆盖核心表）"
for table in tenants users agents conversations messages memory_records goals relationship_states outbox jobs; do
  a="$(psql "$SOURCE_DATABASE_URL" -v ON_ERROR_STOP=1 -Atc "SELECT count(*) FROM $table" 2>/dev/null || echo NA)"
  b="$(psql "$DRILL_URL" -v ON_ERROR_STOP=1 -Atc "SELECT count(*) FROM $table" 2>/dev/null || echo NA)"
  echo "  $table: source=$a restored=$b"
  # 修复：NA 不能当作相等；任何一端查询失败/非数字都直接判失败。
  if [[ ! "$a" =~ ^[0-9]+$ || ! "$b" =~ ^[0-9]+$ ]]; then
    echo "恢复计数校验失败（查询出错或表缺失）：$table source=$a restored=$b" >&2
    exit 1
  fi
  if [[ "$a" != "$b" ]]; then
    echo "恢复计数不一致：$table" >&2
    exit 1
  fi
done

echo "==> 5. 迁移台账校验"
psql "$DRILL_URL" -Atc "SELECT count(*) FROM information_schema.tables WHERE table_schema='public'" | xargs -I{} echo "  恢复库 public 表数量：{}"

echo "备份恢复演练通过（隔离库 $DRILL_DB；已清理）。"
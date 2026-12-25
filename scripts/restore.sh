#!/usr/bin/env bash
# pilgrim 恢复脚本（仅允许恢复到隔离/测试库；绝不默认连生产库）。
# 用法：
#   TARGET_DATABASE_URL=postgresql://.../companion_test RESTORE_CONFIRM=companion_test ./scripts/restore.sh backups/xxx.dump
#   BACKUP_ENCRYPTION_KEY=... 支持 .dump.enc
# 安全闸门：
#   - RESTORE_CONFIRM 必填且必须与解析出的目标库名完全一致；
#   - 目标库名必须严格匹配 dtest / companion_test / companion_restore_drill 等隔离命名（_test/_restore/_drill 结尾），
#     非隔离库须显式 RESTORE_ALLOW_NON_TEST=1 且 RESTORE_CONFIRM 精确匹配；
#   - 有 .sha256 时必须校验通过（在备份文件所在目录校验，兼容相对路径）；
#   - pg_restore 使用 --single-transaction --exit-on-error，失败整体回滚，避免半恢复状态。
set -euo pipefail

FILE="${1:?用法：restore.sh <backup.dump|backup.dump.enc>}"
: "${TARGET_DATABASE_URL:?需要设置 TARGET_DATABASE_URL（隔离/恢复目标库）}"
: "${RESTORE_CONFIRM:?需要设置 RESTORE_CONFIRM，且必须等于目标库名}"
[[ -f "$FILE" ]] || { echo "备份文件不存在：$FILE" >&2; exit 1; }

# 解析 URL 中的库名：去掉协议、userinfo、query 与多余路径段，拒绝异常 URL。
URL_NO_SCHEME="${TARGET_DATABASE_URL#*://}"
URL_PATH="${URL_NO_SCHEME%%\?*}"
URL_HOST_PATH="${URL_PATH##*@}"
if [[ "$URL_HOST_PATH" != */* ]]; then
  echo "拒绝恢复：TARGET_DATABASE_URL 未包含数据库名" >&2
  exit 1
fi
DB_NAME="${URL_HOST_PATH#*/}"
DB_NAME="${DB_NAME%%/*}"
if [[ -z "$DB_NAME" || "$DB_NAME" == *"%"* || "$DB_NAME" == *"/"* ]]; then
  echo "拒绝恢复：目标库名非法 '$DB_NAME'" >&2
  exit 1
fi
if [[ "${RESTORE_ALLOW_NON_TEST:-0}" != "1" ]]; then
  if [[ ! "$DB_NAME" =~ ^[a-z0-9_]+_(test|restore|drill)(_[a-z0-9_]+)?$ ]] || [[ "$DB_NAME" =~ (prod|production|^companion$) ]]; then
    echo "拒绝恢复：目标库名 '$DB_NAME' 不是严格隔离库名（需以 _test/_restore/_drill 段命名，或显式 RESTORE_ALLOW_NON_TEST=1）" >&2
    exit 1
  fi
fi
if [[ "${RESTORE_CONFIRM}" != "${DB_NAME}" ]]; then
  echo "拒绝恢复：RESTORE_CONFIRM 与目标库名不一致" >&2
  exit 1
fi

DIR="$(cd "$(dirname "$FILE")" && pwd)"
BASE="$(basename "$FILE")"
if [[ -f "$DIR/$BASE.sha256" ]]; then
  (cd "$DIR" && sha256sum -c "$BASE.sha256")
elif [[ "${RESTORE_SKIP_SHA256:-0}" == "1" ]]; then
  echo "警告：RESTORE_SKIP_SHA256=1 已显式跳过 $BASE.sha256 校验" >&2
else
  echo "拒绝恢复：未找到 $BASE.sha256 校验文件（如确认来源可信，可显式设置 RESTORE_SKIP_SHA256=1）" >&2
  exit 1
fi

TMP=""
cleanup() { if [[ -n "$TMP" ]]; then rm -f "$TMP"; fi; }
trap cleanup EXIT
if [[ "$FILE" == *.enc ]]; then
  : "${BACKUP_ENCRYPTION_KEY:?加密备份需要 BACKUP_ENCRYPTION_KEY}"
  TMP="$(mktemp "${TMPDIR:-/tmp}/companion-restore-XXXXXX")"
  chmod 600 "$TMP"
  openssl enc -d -aes-256-cbc -pbkdf2 -in "$FILE" -out "$TMP" -pass env:BACKUP_ENCRYPTION_KEY
  DUMP_FILE="$TMP"
else
  DUMP_FILE="$FILE"
fi

# --clean --if-exists 在事务内执行；任何错误回滚整个恢复，避免“部分恢复假成功”。
pg_restore --clean --if-exists --no-owner --no-privileges --single-transaction --exit-on-error \
  --dbname="$TARGET_DATABASE_URL" "$DUMP_FILE"
echo "恢复完成：$DB_NAME（请运行 node scripts/run-integration.mjs 做完整性校验）"
#!/usr/bin/env bash
# 陪伴型 AI 恢复脚本（仅允许恢复到隔离/测试库或显式确认的目标库；绝不默认连生产库）。
# 用法：
#   TARGET_DATABASE_URL=postgresql://.../companion_test RESTORE_CONFIRM=companion_test ./scripts/restore.sh backups/xxx.dump
#   BACKUP_ENCRYPTION_KEY=... 支持 .dump.enc
# 安全闸门：目标库名必须包含 test/restore/drill，除非显式 RESTORE_ALLOW_NON_TEST=1。
set -euo pipefail

FILE="${1:?用法：restore.sh <backup.dump|backup.dump.enc>}"
: "${TARGET_DATABASE_URL:?需要设置 TARGET_DATABASE_URL（隔离/恢复目标库）}"
[[ -f "$FILE" ]] || { echo "备份文件不存在：$FILE" >&2; exit 1; }

DB_NAME="${TARGET_DATABASE_URL##*/}"
DB_NAME="${DB_NAME%%\?*}"
if [[ ! "$DB_NAME" =~ (test|restore|drill) ]] && [[ "${RESTORE_ALLOW_NON_TEST:-0}" != "1" ]]; then
  echo "拒绝恢复：目标库名 '$DB_NAME' 不是明显的隔离库（需包含 test/restore/drill，或显式 RESTORE_ALLOW_NON_TEST=1）" >&2
  exit 1
fi
if [[ -n "${RESTORE_CONFIRM:-}" && "${RESTORE_CONFIRM}" != "$DB_NAME" ]]; then
  echo "拒绝恢复：RESTORE_CONFIRM 与目标库名不一致" >&2
  exit 1
fi
if [[ -f "$FILE.sha256" ]]; then
  sha256sum -c "$FILE.sha256"
fi
TMP=""
if [[ "$FILE" == *.enc ]]; then
  : "${BACKUP_ENCRYPTION_KEY:?加密备份需要 BACKUP_ENCRYPTION_KEY}"
  TMP="$(mktemp)"
  trap 'rm -f "$TMP"' EXIT
  openssl enc -d -aes-256-cbc -pbkdf2 -in "$FILE" -out "$TMP" -pass env:BACKUP_ENCRYPTION_KEY
  DUMP_FILE="$TMP"
else
  DUMP_FILE="$FILE"
fi

pg_restore --clean --if-exists --no-owner --no-privileges --dbname="$TARGET_DATABASE_URL" "$DUMP_FILE"
echo "恢复完成：$DB_NAME（请运行 node scripts/run-integration.mjs 做完整性校验）"
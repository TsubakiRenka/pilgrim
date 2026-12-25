#!/usr/bin/env bash
# pilgrim 备份脚本：pg_dump 自定义格式 + 可选加密（BACKUP_ENCRYPTION_KEY 存在时用 openssl aes-256-cbc）。
# 用法：DATABASE_URL=postgresql://... BACKUP_DIR=/data/backups ./scripts/backup.sh
# 注意：备份文件包含用户数据/设置（不含插件密钥明文以外的解密能力，但连接密钥已加密存库），请限制目录权限 700。
set -euo pipefail

: "${DATABASE_URL:?需要设置 DATABASE_URL（生产/待备份库）}"
BACKUP_DIR="${BACKUP_DIR:-./backups}"
mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR" 2>/dev/null || true

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILE="$BACKUP_DIR/companion-$STAMP.dump"

cleanup_partial() {
  local rc=$?
  if [[ $rc -ne 0 ]]; then
    rm -f "$FILE" "$FILE.enc" "$FILE.sha256" "${FILE%.dump}.dump.enc.sha256" 2>/dev/null || true
  fi
  exit $rc
}
trap cleanup_partial EXIT

if ! command -v pg_dump >/dev/null 2>&1; then
  echo "错误：未找到 pg_dump，请在安装 PostgreSQL 客户端或容器内执行" >&2
  exit 1
fi

pg_dump --format=custom --no-owner --no-privileges --dbname="$DATABASE_URL" -f "$FILE"
chmod 600 "$FILE"

if [[ -n "${BACKUP_ENCRYPTION_KEY:-}" ]]; then
  openssl enc -aes-256-cbc -pbkdf2 -salt -in "$FILE" -out "$FILE.enc" -pass env:BACKUP_ENCRYPTION_KEY
  chmod 600 "$FILE.enc"
  rm -f "$FILE"
  FILE="$FILE.enc"
fi

# 校验和文件仅写 basename，必须在备份目录内生成，便于 restores 从任意 cwd 校验。
(cd "$BACKUP_DIR" && sha256sum "$(basename "$FILE")" > "$(basename "$FILE").sha256" && chmod 600 "$(basename "$FILE").sha256")
# 保留最近 BACKUP_KEEP_DAYS 天（默认 14）
find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'companion-*.dump' -o -name 'companion-*.dump.enc' -o -name '*.sha256' \) -mtime +"${BACKUP_KEEP_DAYS:-14}" -delete 2>/dev/null || true
echo "备份完成：$FILE"
echo "提示：完整灾难恢复请同时妥善备份 /data（媒体与插件数据）以及 deploy/.env 中的 APP_MASTER_KEY（切勿明文提交到仓库）。"
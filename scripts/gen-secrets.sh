#!/usr/bin/env bash
# 生成 deploy/.env：强随机数据库密码与 APP_MASTER_KEY。
# 已存在的 deploy/.env 默认保留，避免覆盖导致已加密数据无法解密。
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="$ROOT_DIR/deploy/.env"
EXAMPLE="$ROOT_DIR/deploy/.env.example"

rand_b64() {
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 "$1"
  else
    node -e "process.stdout.write(require('crypto').randomBytes($1).toString('base64'))"
  fi
}

rand_password() {
  # URL 安全、无换行的强密码（24 字节熵）。
  if command -v openssl >/dev/null 2>&1; then
    openssl rand -base64 24 | tr -dc 'A-Za-z0-9' | head -c 32
  else
    node -e "process.stdout.write(require('crypto').randomBytes(24).toString('base64url'))"
  fi
}

if [[ -f "$ENV_FILE" ]]; then
  if grep -q '^POSTGRES_PASSWORD=change-me' "$ENV_FILE" || \
     grep -q '^APP_MASTER_KEY=change-me' "$ENV_FILE"; then
    echo "检测到占位密钥，正在补全 $ENV_FILE ..."
    PG_PASS="$(rand_password)"
    MASTER_KEY="$(rand_b64 32)"
    # 仅替换仍是占位值的行。
    tmp="$(mktemp)"
    sed -E "s|^POSTGRES_PASSWORD=change-me.*|POSTGRES_PASSWORD=${PG_PASS}|" "$ENV_FILE" \
      | sed -E "s|^APP_MASTER_KEY=change-me.*|APP_MASTER_KEY=${MASTER_KEY}|" \
      | sed -E "/^APP_PUBLIC_URL=/d" > "$tmp"
    mv "$tmp" "$ENV_FILE"
    chmod 600 "$ENV_FILE"
    echo "已更新密钥。"
  else
    echo "$ENV_FILE 已存在且看起来已配置，未做修改。"
    echo "如需重新生成，请先手动备份并删除该文件（注意：更换 APP_MASTER_KEY 会使已保存的 Provider Key 无法解密）。"
  fi
  exit 0
fi

PG_PASS="$(rand_password)"
MASTER_KEY="$(rand_b64 32)"

if [[ -f "$EXAMPLE" ]]; then
  sed -e "s|^POSTGRES_PASSWORD=change-me.*|POSTGRES_PASSWORD=${PG_PASS}|" \
      -e "s|^APP_MASTER_KEY=change-me-base64-32-bytes|APP_MASTER_KEY=${MASTER_KEY}|" \
      "$EXAMPLE" > "$ENV_FILE"
else
  cat > "$ENV_FILE" <<EOF
POSTGRES_DB=companion
POSTGRES_USER=companion
POSTGRES_PASSWORD=${PG_PASS}
APP_MASTER_KEY=${MASTER_KEY}
COOKIE_SECURE=false
HTTP_PORT=8080
SITE_ADDRESS=:8080
EOF
fi

chmod 600 "$ENV_FILE"
echo "已生成 $ENV_FILE（权限 600）。"
echo "下一步：bash scripts/preflight.sh && docker compose --env-file deploy/.env -f deploy/compose.yaml up -d --build"

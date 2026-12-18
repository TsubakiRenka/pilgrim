#!/usr/bin/env bash
# 阶段 0：一键验证脚本。构建 + 单元测试；若提供 DATABASE_URL 再跑真实 PostgreSQL 集成测试。
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "==> npm run build"
npm run build

echo "==> npm test"
npm test

if [[ -n "${DATABASE_URL:-}" ]]; then
  echo "==> npm run test:integration（目标库：已设置 DATABASE_URL，请确保是隔离测试库）"
  npm run test:integration
else
  echo "==> 未设置 DATABASE_URL，跳过集成测试（NAS 上请在隔离库执行：DATABASE_URL=... npm run test:integration）"
fi
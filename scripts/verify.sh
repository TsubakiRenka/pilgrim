#!/usr/bin/env bash
# 一键验证脚本：构建 + 单元测试 + 评估回放；若提供 DATABASE_URL 再跑真实 PostgreSQL 隔离集成测试。
# 备份恢复 smoke 需要 pg_dump/pg_restore 与隔离库，未设置 DATABASE_URL 时跳过并明确提示（不伪造通过）。
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

echo "==> npm run build"
npm run build

echo "==> npm test"
npm test

echo "==> npm run replay（FakeClock 逻辑回放，无 DB/外网）"
npm run replay

echo "==> plugin syntax"
node --check plugins/sdk/index.js
node --check plugins/experimental/qq-onebot/dist/index.js
node --check plugins/experimental/qq-onebot/lib.js
node --check plugins/first-party/web-expression/dist/index.js
node --check plugins/first-party/fake-device/dist/index.js
node --check plugins/first-party/vision-analyze/dist/index.js
node --check plugins/first-party/audio-transcribe/dist/index.js
node --check plugins/first-party/voice-output/dist/index.js

if [[ -n "${DATABASE_URL:-}" ]]; then
  if [[ "${VERIFY_SKIP_MIGRATION_UPGRADE_TEST:-0}" != "1" ]]; then
    echo "==> M15.1/M15.2 迁移升级兼容测试（fresh / legacy 0040 / preflight / 0042 路由三态 / 0043 目标规划时机 / 0044 插件生命周期额度 / 0045 调用归属与预算）"
    node scripts/test-migration-0040-upgrade.mjs
    node scripts/test-migration-0042-upgrade.mjs
    node scripts/test-migration-0043-upgrade.mjs
    node scripts/test-migration-0044-upgrade.mjs
    node scripts/test-migration-0045-upgrade.mjs
  else
    echo "==> 迁移升级兼容测试已由调用方步骤单独执行（跳过重复执行）"
  fi
  echo "==> npm run test:integration（目标库：已设置 DATABASE_URL，请确保是隔离测试库）"
  npm run test:integration
  if command -v pg_dump >/dev/null 2>&1 && command -v pg_restore >/dev/null 2>&1 && [[ -n "${ADMIN_DATABASE_URL:-}" ]]; then
    echo "==> 备份/恢复演练（隔离库 drill）"
    SOURCE_DATABASE_URL="$DATABASE_URL" ADMIN_DATABASE_URL="$ADMIN_DATABASE_URL" bash ./scripts/restore-drill.sh
  else
    echo "==> 已设置 DATABASE_URL 但缺少 pg_dump/pg_restore 或 ADMIN_DATABASE_URL，跳过备份恢复演练（未验证）"
  fi
else
  echo "==> 未设置 DATABASE_URL，跳过集成测试与备份恢复演练（未验证；请在隔离库执行）"
fi
if [[ "${RUN_BROWSER_E2E:-0}" == "1" ]]; then
  echo "==> npm run test:e2e（Playwright + Chromium：PWA/导航/聊天/375px/axe）"
  npm run test:e2e
else
  echo "==> 未设置 RUN_BROWSER_E2E=1，跳过浏览器 E2E（未验证；CI 集成任务会执行）"
fi
echo "==> verify.sh 完成（未执行的项以“未验证”记录，不代表集成通过）"

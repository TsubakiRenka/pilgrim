#!/usr/bin/env bash
# 一键验证脚本：构建 + 单元测试 + 评估回放；若提供 DATABASE_URL 再跑真实 PostgreSQL 隔离集成测试。
# 备份恢复 smoke 需要 pg_dump/pg_restore 与隔离库，未设置 DATABASE_URL 时跳过并明确提示（不伪造通过）。
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

# 失败时自动打印被重定向脚本的尾部日志，避免 CI 仅报 exit code 1 却看不到具体失败行。
run_logged() {
  local outfile="$1"; shift
  if ! "$@" > "$outfile" 2>&1; then
    echo "--- 失败脚本日志尾部 ($outfile) ---" >&2
    tail -n 120 "$outfile" >&2 || true
    return 1
  fi
}

echo "==> npm run build"
npm run build

echo "==> npm test"
npm test

echo "==> npm run replay（FakeClock 逻辑回放，无 DB/外网）"
npm run replay

echo "==> M15.2 B6 费用与效果对照（合成夹具，非真实模型/账单）"
node scripts/m15.2-cost-compare.mjs --out docs/progress/m15.2-cost-compare.json

echo "==> M15.3 社交规则离线回放（一万条群事件夹具，无 DB/无外网/不调用模型）"
node scripts/m15.3-social-replay.mjs > /tmp/m15.3-social-replay.json
node -e "const r=require('/tmp/m15.3-social-replay.json'); if(r.mainFixture.total!==10000||r.mainFixture.candidateWindows!==60||r.mainFixture.directWindowsInCandidate!==20) process.exit(1);"

echo "==> plugin syntax"
node --check plugins/sdk/index.js
node --check plugins/first-party/qq-onebot/dist/index.js
node --check plugins/first-party/qq-onebot/lib.js
node --check plugins/first-party/qq-onebot/segments.js
node --check plugins/first-party/qq-onebot/group-filter.js
node --check plugins/first-party/qq-onebot/voice.js
node --check plugins/first-party/qq-onebot/qzone.js
node --check plugins/first-party/bilibili/dist/index.js
node --check plugins/first-party/bilibili/lib/catalog.js
node --check plugins/first-party/bilibili/lib/watch.js
node --check plugins/first-party/bilibili/lib/evidence.js
node --check plugins/first-party/bilibili/lib/comments.js
node --check plugins/first-party/bilibili/lib/dm.js
node --check plugins/first-party/web-expression/dist/index.js
node --check plugins/first-party/fake-device/dist/index.js
node --check plugins/first-party/vision-analyze/dist/index.js
node --check plugins/first-party/audio-transcribe/dist/index.js
node --check plugins/first-party/voice-output/dist/index.js

echo "==> M15.2 C 插件 SDK v1 模板/示例：验证器、独立打包与模拟宿主（非真实容器）"
node --check scripts/validate-plugin-zip.mjs
node --check scripts/m15.3.1-ui-verify.mjs
node --check scripts/m15.3.2-ui-verify.mjs
node --check scripts/m15.3.3-ui-verify.mjs
node --check scripts/m15.4-plugin-special-ui-verify.mjs
node --check scripts/m15.4.1-plugin-service-verify.mjs
node --check scripts/m15.4.1-bilibili-real-qr.mjs
node --check scripts/m15.4.1-ui-verify.mjs
node --check scripts/m15.4.1-persona-version-verify.mjs
node --check scripts/m15.4.2-message-output-verify.mjs
node --check scripts/m15.4.2-cognitive-audit.mjs
node --check scripts/m15.4.2-runtime-stability-verify.mjs
node --check scripts/m15.4.2-runtime-baseline.mjs
node --check scripts/m15.4.2-isolated-run.mjs
node --check scripts/m15.4.2-closeout-security-verify.mjs
node --check scripts/m15.4.2-closeout-bilibili-qr-race.mjs
node --check scripts/test-migration-0053-upgrade.mjs
node --check scripts/test-migration-0054-upgrade.mjs
node --check scripts/test-migration-0055-upgrade.mjs
node --check scripts/test-migration-0056-upgrade.mjs
node --check scripts/m15.5.1-verify.mjs
node --check scripts/m15.5-cognitive-verify.mjs
node --check scripts/m15.5-closeout-runtime-verify.mjs
node --check scripts/m15.5-composite-replay.mjs
node --check scripts/m15.5-closeout-ui-verify.mjs
node --check scripts/m15.5-proxy-verify.mjs
node --check tests-ui/m15.3.2-ui-smoke.mjs
node --check scripts/pack-plugin.mjs
node --check scripts/plugin-mock-host.mjs
for plugin_dir in plugins/templates/input-processor plugins/templates/output-executor plugins/templates/tool plugins/templates/input-channel plugins/examples/photo-note-demo; do
  plugin_name="$(basename "$plugin_dir")"
  node scripts/pack-plugin.mjs "$plugin_dir" "plugins/dist/${plugin_name}.zip" --validate
  node scripts/plugin-mock-host.mjs "$plugin_dir" > "/tmp/m152_plugin_${plugin_name}.json"
done
node plugins/examples/photo-note-demo/test/handler.test.mjs

echo "==> M15.2 D 角色形象包：合成示例/错误资源验证（不执行包内容）"
node scripts/validate-character-pack.mjs characters/examples/static-demo/dist/static-demo-1.0.0.zip
node scripts/validate-character-pack.mjs characters/examples/sprites-demo/dist/sprite-demo-1.0.0.zip
node scripts/validate-character-pack.mjs characters/tests/missing-option/dist/missing-option-demo-1.0.0.zip
if node scripts/validate-character-pack.mjs characters/tests/bad-path/dist/bad-path-demo-1.0.0.zip >/tmp/m152_char_bad.log 2>&1; then
  echo "错误形象包 bad-path 竟然通过验证" >&2; exit 1
fi

if [[ -n "${DATABASE_URL:-}" ]]; then
  if [[ "${VERIFY_SKIP_MIGRATION_UPGRADE_TEST:-0}" != "1" ]]; then
    echo "==> M15.1/M15.2/M15.3 迁移升级兼容测试（fresh / legacy 0040 / preflight / 0042 路由三态 / 0043 目标规划时机 / 0044 插件生命周期额度 / 0045 调用归属与预算 / 0046 上下文与感知 / 0047 形象包及部分回退恢复演练 / 0048–0050 社交增长与作用域兼容）"
    node scripts/test-migration-0040-upgrade.mjs
    node scripts/test-migration-0042-upgrade.mjs
    node scripts/test-migration-0043-upgrade.mjs
    node scripts/test-migration-0044-upgrade.mjs
    node scripts/test-migration-0045-upgrade.mjs
    node scripts/test-migration-0046-upgrade.mjs
    node scripts/test-migration-0047-upgrade.mjs
    node scripts/test-migration-0047-partial-rollback.mjs
    node scripts/test-migration-0048-upgrade.mjs
    node scripts/test-migration-0049-upgrade.mjs
    node scripts/test-migration-0049-rollback.mjs
    node scripts/test-migration-0050-upgrade.mjs
    node scripts/test-migration-0051-upgrade.mjs
    node scripts/test-migration-0052-upgrade.mjs
    node scripts/test-migration-0053-upgrade.mjs
    echo "==> M15.5 迁移 0054 升级/幂等/回滚/重升级与旧数据保留（真实隔离 PostgreSQL）"
    ADMIN_DATABASE_URL="${ADMIN_DATABASE_URL:-$DATABASE_URL}" node scripts/test-migration-0054-upgrade.mjs
    echo "==> M15.5 迁移 0055 升级/幂等/回滚/重升级与旧数据保留（真实隔离 PostgreSQL）"
    ADMIN_DATABASE_URL="${ADMIN_DATABASE_URL:-$DATABASE_URL}" node scripts/test-migration-0055-upgrade.mjs
    echo "==> M15.5.1 迁移 0056 升级/幂等/历史数据治理/回滚/重升级（真实隔离 PostgreSQL）"
    ADMIN_DATABASE_URL="${ADMIN_DATABASE_URL:-$DATABASE_URL}" node scripts/test-migration-0056-upgrade.mjs
    echo "==> M15.5.2 迁移 0057–0061 升级/幂等/回滚/重升级（真实隔离 PostgreSQL）"
    ADMIN_DATABASE_URL="${ADMIN_DATABASE_URL:-$DATABASE_URL}" node scripts/test-migration-0057-upgrade.mjs
    ADMIN_DATABASE_URL="${ADMIN_DATABASE_URL:-$DATABASE_URL}" node scripts/test-migration-0058-memory-quality.mjs
    ADMIN_DATABASE_URL="${ADMIN_DATABASE_URL:-$DATABASE_URL}" node scripts/test-migration-0059-closeout.mjs
    ADMIN_DATABASE_URL="${ADMIN_DATABASE_URL:-$DATABASE_URL}" node scripts/test-migration-0060-plugin-permissions.mjs
    ADMIN_DATABASE_URL="${ADMIN_DATABASE_URL:-$DATABASE_URL}" node scripts/test-migration-0061-group-budget.mjs
  else
    echo "==> 迁移升级兼容测试已由调用方步骤单独执行（跳过重复执行）"
  fi
  echo "==> npm run test:integration（目标库：已设置 DATABASE_URL，请确保是隔离测试库）"
  npm run test:integration
  echo "==> B站字幕理解与模型用量回归（临时 PostgreSQL、本地模拟服务）"
  node scripts/m15.4.2-isolated-run.mjs --script scripts/test-bilibili-watch-usage.mjs
  if [[ "${GITHUB_ACTIONS:-}" == "true" ]]; then
    echo "==> QQ 空间审批、浏览器与通用 MCP 渠道测试（隔离 PostgreSQL、本机模拟服务）"
    run_logged /tmp/qzone-isolated.out node scripts/m15.4.2-isolated-run.mjs --script scripts/qzone-isolated.mjs
  fi
  echo "==> M15.3 S2/S5/S6/H2/H3/H5 服务级真实 PG 流程验证（不替代 HTTP/浏览器/真实平台）"
  run_logged /tmp/m15.3-integration.json node scripts/m15.3-integration.mjs
  echo "==> M15.4 QQ/B站专项服务级真实 PG 流程验证（群授权/指向/隔离/证据/开关；非真实 QQ/B站平台 E2E）"
  run_logged /tmp/m15.4-plugin-special-verify.json node scripts/m15.4-plugin-special-verify.mjs
  echo "==> M15.4.1 幂等默认实例与 QQ OneBot 已认证只读目录服务验证（真实 PG + 受控本地 OneBot 网关）"
  run_logged /tmp/m15.4.1-plugin-service-verify.out env M1541_REPORT_PATH=/tmp/m15.4.1-plugin-service-verify.json node scripts/m15.4.1-plugin-service-verify.mjs
  echo "==> M15.4.1 人设卡版本归档/删除/服务端引用检查/并发校验（真实 PG）"
  run_logged /tmp/m15.4.1-persona-version-verify.out env M1541_PERSONA_REPORT_PATH=/tmp/m15.4.1-persona-version-verify.json node scripts/m15.4.1-persona-version-verify.mjs
  echo "==> M15.4.2 R1 统一消息输出验证（隔离真实 PG + API/Worker + 受控本地 mock provider + 夹具渠道；非真实外部平台）"
  run_logged /tmp/m15.4.2-message-output-verify.out env M1542_R1_REPORT_PATH=/tmp/m15.4.2-message-output-verify.json node scripts/m15.4.2-isolated-run.mjs --script scripts/m15.4.2-message-output-verify.mjs
  echo "==> M15.4.2 R3 核心认知运行时审计（隔离真实 PG + API/Worker + 受控本地 mock provider；目标/兴趣/记忆/回退/失败/反思调用链）"
  run_logged /tmp/m15.4.2-cognitive-runtime.out env M1542_R3_REPORT_PATH=/tmp/m15.4.2-cognitive-runtime.json node scripts/m15.4.2-isolated-run.mjs --script scripts/m15.4.2-cognitive-audit.mjs
  echo "==> M15.4.2 R4 运行稳定性验证（隔离真实 PG：崩溃恢复/退避/死信/幂等/并发/outbox 追平/撤权门禁）"
  run_logged /tmp/m15.4.2-runtime-stability-verify.out env M1542_R4_REPORT_PATH=/tmp/m15.4.2-runtime-stability-verify.json node scripts/m15.4.2-isolated-run.mjs --script scripts/m15.4.2-runtime-stability-verify.mjs
  echo "==> M15.4.2 R4 成本/运行基线（同输入同回环 mock 配置；工程基线，非真实模型计费/非 24h/7d/30d 观察）"
  run_logged /tmp/m15.4.2-runtime-baseline-after.out env M1542_BASELINE_REPORT_PATH=/tmp/m15.4.2-runtime-baseline-after.json node scripts/m15.4.2-isolated-run.mjs --script scripts/m15.4.2-runtime-baseline.mjs
  echo "==> M15.4.2 closeout F1 安全边界验证 SEC01–SEC07（隔离真实 PG + API/Worker + 本机环回受控端点；不探测敏感地址）"
  run_logged /tmp/m15.4.2-closeout-security.out env M1542_SECURITY_REPORT_PATH=/tmp/m15.4.2-closeout-security.json node scripts/m15.4.2-isolated-run.mjs --script scripts/m15.4.2-closeout-security-verify.mjs
  if [[ "${RUN_REAL_BILIBILI:-0}" == "1" ]]; then
    echo "==> M15.4.1 B站真实 passport 接口二维码生命周期验证（不含真实账号扫码）"
    run_logged /tmp/m15.4.1-bilibili-real-qr.out env M1541_BILI_REPORT_PATH=/tmp/m15.4.1-bilibili-real-qr.json node scripts/m15.4.1-bilibili-real-qr.mjs
  else
    echo "==> 未设置 RUN_REAL_BILIBILI=1，跳过真实 B站 passport 接口验证（真实账号扫码仍为未验证）"
  fi
  echo "==> M15.5 认知协调与自主成长服务级验证（隔离真实 PG + API/Worker + 受控本地模型；非真实云模型/平台）"
  run_logged /tmp/m15.5-cognitive-verify.out env M155_VERIFY_REPORT_PATH=/tmp/m15.5-cognitive-verify.json node scripts/m15.4.2-isolated-run.mjs --script scripts/m15.5-cognitive-verify.mjs
  echo "==> M15.5 收尾运行时验证（隔离真实 PG + API/Worker：认知预算/任务控制/休眠/成长/成本不确定状态/本地资源限制）"
  run_logged /tmp/m15.5-closeout-runtime-verify.out env M155_RUNTIME_REPORT_PATH=/tmp/m15.5-closeout-runtime-verify.json node scripts/m15.4.2-isolated-run.mjs --script scripts/m15.5-closeout-runtime-verify.mjs
  echo "==> M15.5 三项综合回放（每场景独立真实 PG + API/Worker + 受控本地模型/渠道夹具：Web 与 QQ 跨入口 / 跨日共同经历 / 固定时钟七日自主生活模拟）"
  run_logged /tmp/m15.5-composite-replay.out env COMPOSITE_REPORT=/tmp/M15.5_COMPOSITE_REPLAY.json COMPOSITE_LOG_DIR=/tmp/m155-composite-logs node scripts/m15.5-composite-replay.mjs
  echo "==> M15.5.1 自主行动闭环与外部感知验收（隔离真实 PG + API/Worker + 受控模型 + 受控B站上游/媒体夹具；非真实B站/云模型）"
  run_logged /tmp/m15.5.1-verify.out env M1551_REPORT=/tmp/M15.5.1_VERIFY_REPORT.json M1551_LOG_DIR=/tmp/m1551-verify-logs DATABASE_URL="$DATABASE_URL" node scripts/m15.5.1-verify.mjs
  echo "==> M15.5.2 插件权限与社交治理 FIX-057～065（隔离真实 PG + API/Worker + 受控模型/OneBot 契约；非真实平台）"
  run_logged /tmp/m15.5.2-plugin-permissions.out env M1552_VERIFY_REPORT_PATH=/tmp/m15.5.2-plugin-permissions-verify.json node scripts/m15.4.2-isolated-run.mjs --script scripts/m15.5.2-plugin-permissions-verify.mjs
  echo "==> M15.5.2 第三阶段遗留修复与真实失败路径（隔离真实 PG + API/Worker：策略版本/好友继承/日记原子版本/主动私聊派发失败/旧默认不扩权）"
  run_logged /tmp/m15.5.2-stage3-integration.out env M1552_STAGE3_REPORT=/tmp/m15.5.2-stage3-integration-verify.json node scripts/m15.4.2-isolated-run.mjs --script scripts/m15.5.2-stage3-integration-verify.mjs
  echo "==> M15.5.2 第三阶段正式工程页面截图与冒烟（隔离真实 PG + API/Worker + Chromium + 构建后的正式 Web；受控夹具）"
  run_logged /tmp/m15.5.2-stage3-ui.out env M1552_STAGE3_UI_REPORT=/tmp/m15.5.2-stage3-ui.json M1552_STAGE3_SCREENSHOT_DIR=/tmp/m15.5.2-stage3-shots node scripts/m15.4.2-isolated-run.mjs --script scripts/m15.5.2-stage3-ui-screenshots.mjs
  echo "==> M15.5 本地受控代理路由/失败关闭/凭据隔离/重定向策略验证（隔离真实 PG + 本机环回受控端点；非真实外部网络）"
  run_logged /tmp/m15.5-proxy-verify.out env M155_PROXY_REPORT_PATH=/tmp/m15.5-proxy-verify.json node scripts/m15.4.2-isolated-run.mjs --script scripts/m15.5-proxy-verify.mjs
  echo "==> M15.3 R05 插件额度真实 PG 20 并发争用（每日/后台每小时额度各 1 名额）"
  run_logged /tmp/m15.3-budget-concurrency.json node scripts/m15.3-budget-concurrency.mjs
  echo "==> M15.3 R12 费用与效果对照（真实 PG 账本 + 确定性模拟供应商，非真实模型质量）"
  node scripts/m15.3-cost-quality.mjs --out docs/progress/m15.3-cost-quality.json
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
  echo "==> npm run test:e2e（隔离真实 PostgreSQL + API/Worker + Chromium：PWA/导航/聊天/375px/axe；每个浏览器套件独立临时库，避免前序媒体会话/队列残留）"
  run_logged /tmp/e2e-browser.out env E2E_REPORT_PATH=/tmp/e2e-browser-report.json node scripts/m15.4.2-isolated-run.mjs --script scripts/e2e-browser.mjs
  echo "==> M15.3.1 UI 浏览器验证（隔离真实 PG + 真实点击 + 桌面/移动截图 + 五视口无横向溢出；非真实模型/容器）"
  run_logged /tmp/m15.3.1-ui-verify.out env UI_VERIFY_REPORT_PATH=/tmp/m15.3.1-ui-verify.json GIT_HEAD="$(git rev-parse HEAD 2>/dev/null || true)" node scripts/m15.4.2-isolated-run.mjs --script scripts/m15.3.1-ui-verify.mjs
  echo "==> M15.3.2 UI 模拟 API smoke（构建产物 + 模拟 API；非真实后端/平台）"
  SCREENSHOT_DIR=/tmp/m15.3.2-ui-smoke CHROMIUM_PATH="${PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH:-}" node tests-ui/m15.3.2-ui-smoke.mjs
  echo "==> M15.3.2 真实栈浏览器验证（隔离真实 PostgreSQL + API/Worker + Chromium 点击；不含真实模型/TTS/平台账号/第三方容器）"
  run_logged /tmp/m15.3.2-ui-verify.out env M1532_VERIFY_REPORT_PATH=/tmp/m15.3.2-ui-verify.json GIT_HEAD="$(git rev-parse HEAD 2>/dev/null || true)" node scripts/m15.4.2-isolated-run.mjs --script scripts/m15.3.2-ui-verify.mjs
  echo "==> M15.3.3 UI 规范 v1.2 真实栈浏览器验证（隔离真实 PostgreSQL + API/Worker + Chromium 点击；不含真实模型/TTS/平台账号/第三方容器）"
  run_logged /tmp/m15.3.3-ui-verify.out env M1533_VERIFY_REPORT_PATH=/tmp/m15.3.3-ui-verify.json GIT_HEAD="$(git rev-parse HEAD 2>/dev/null || true)" node scripts/m15.4.2-isolated-run.mjs --script scripts/m15.3.3-ui-verify.mjs
  echo "==> M15.4 / M15.4.2 R2 QQ/B站插件专项 UI 真实栈浏览器验证（隔离真实 PostgreSQL + API/Worker + Chromium 点击；不含真实平台账号/模型/TTS/容器）"
  run_logged /tmp/m15.4.2-plugin-special-ui-verify.out env M154_UI_REPORT_PATH=/tmp/m15.4.2-plugin-special-ui-verify.json GIT_HEAD="$(git rev-parse HEAD 2>/dev/null || true)" node scripts/m15.4.2-isolated-run.mjs --script scripts/m15.4-plugin-special-ui-verify.mjs
  echo "==> M15.4.1 / M15.4.2 R2 QQ 首次连接向导/OneBot 好友群列表/开发者模式隔离/B站本地二维码 UI 验证（隔离真实 PG+API/Worker+Chromium+受控 OneBot 网关+真实 B站二维码接口）"
  run_logged /tmp/m15.4.2-ui-verify.out env M1541_UI_REPORT_PATH=/tmp/m15.4.2-ui-verify.json GIT_HEAD="$(git rev-parse HEAD 2>/dev/null || true)" node scripts/m15.4.2-isolated-run.mjs --script scripts/m15.4.1-ui-verify.mjs
  echo "==> M15.5 收尾 UI 实测（隔离真实 PG + API/Worker + Chromium：模型用途/代理/本地定价与资源限制、认知策略/自主偏好、任务暂停恢复取消、成长活动暂停恢复、开发者模式隔离、生成中键盘打断并发送、移动端/暗色）"
  run_logged /tmp/m15.5-ui-verify.out env M155_UI_REPORT_PATH=/tmp/m15.5-ui-verify.json M155_UI_SCREENSHOT_DIR=/tmp/m155_closeout_ui_shots node scripts/m15.4.2-isolated-run.mjs --script scripts/m15.5-closeout-ui-verify.mjs
  echo "==> M15.4.2 closeout F2 B站扫码竞态复验 QR01–QR05（真实 PG+API/Chromium 点击+受控延迟；真实账号扫码见 RUN_REAL_BILIBILI/单独人工验证）"
  run_logged /tmp/m15.4.2-closeout-bilibili-qr-race.out env M1542_QR_REPORT_PATH=/tmp/m15.4.2-closeout-bilibili-qr-race.json node scripts/m15.4.2-isolated-run.mjs --script scripts/m15.4.2-closeout-bilibili-qr-race.mjs
else
  echo "==> 未设置 RUN_BROWSER_E2E=1，跳过浏览器 E2E 与 M15.3.1 UI 验证（未验证；CI 集成任务会执行）"
fi
echo "==> verify.sh 完成（未执行的项以“未验证”记录，不代表集成通过）"

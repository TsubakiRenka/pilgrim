#!/usr/bin/env node
// 在隔离的临时 PostgreSQL 数据库上运行 M15.4.2 服务验证脚本：
// 从已设置的 DATABASE_URL 推导维护库连接，创建临时库 -> 运行 dist/db/migrate.js -> 运行目标脚本 -> 强制删除临时库。
// 这样 verify.sh 的完整入口不依赖共享库是否已初始化，也不会污染来源数据库。
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { Client } = require('pg');
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const scriptIdx = args.indexOf('--script');
if (scriptIdx < 0 || !args[scriptIdx + 1]) {
  console.error('用法：node scripts/m15.4.2-isolated-run.mjs --script scripts/xxx.mjs');
  process.exit(2);
}
const target = path.resolve(root, args[scriptIdx + 1]);
if (!process.env.DATABASE_URL) {
  console.log(`[m15.4.2-isolated-run] 未设置 DATABASE_URL，跳过 ${path.basename(target)}`);
  process.exit(0);
}
const sourceUrl = new URL(process.env.DATABASE_URL);
const adminUrl = new URL(process.env.DATABASE_URL);
adminUrl.pathname = '/postgres';
const dbName = `pilgrim_m1542_verify_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`;
const targetUrl = new URL(process.env.DATABASE_URL);
targetUrl.pathname = `/${dbName}`;
const admin = new Client({ connectionString: adminUrl.toString() });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function runNode(script, env, capture = false) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script], { cwd: root, env, stdio: capture ? ['ignore', 'pipe', 'pipe'] : 'inherit' });
    let out = '';
    if (capture) { child.stdout.on('data', (d) => (out += d.toString())); child.stderr.on('data', (d) => (out += d.toString())); }
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, out }));
  });
}

let created = false;
let exitCode = 1;
try {
  await admin.connect();
  await admin.query(`CREATE DATABASE "${dbName}"`);
  created = true;
  const env = {
    ...process.env,
    NODE_ENV: process.env.NODE_ENV || 'test',
    APP_MASTER_KEY: process.env.APP_MASTER_KEY || 'dGVzdC1tYXN0ZXIta2V5LTMyLWJ5dGVzLXN1cmUhISE=',
    DATABASE_URL: targetUrl.toString(),
  };
  const migration = await runNode('apps/server/dist/db/migrate.js', env, true);
  if (migration.code !== 0) {
    console.error(`[m15.4.2-isolated-run] 迁移失败：\n${migration.out.slice(-3000)}`);
  } else {
    const result = await runNode(target, env, false);
    exitCode = result.code ?? 1;
  }
} catch (err) {
  console.error('[m15.4.2-isolated-run] 异常：', err);
  exitCode = 1;
} finally {
  if (created) {
    try {
      // 被测脚本可能刚退出，等待其 API/Worker 释放连接后再删库。
      for (let i = 0; i < 20; i += 1) {
        try {
          await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`);
          break;
        } catch {
          await sleep(250);
        }
      }
    } catch { /* ignore */ }
  }
  await admin.end().catch(() => undefined);
}
process.exit(exitCode);
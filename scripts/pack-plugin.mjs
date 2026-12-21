#!/usr/bin/env node
/** 独立插件打包器（store ZIP，确定性字节）。用法：node scripts/pack-plugin.mjs <sourceDir> <out.zip> [--validate] */
import { readdirSync, lstatSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, relative, resolve, dirname, sep } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { writeZip } from './lib/zip-util.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const positional = args.filter((a) => !a.startsWith('--'));
const [srcArg, outArg] = positional;
if (!srcArg || !outArg) {
  console.error('用法：node scripts/pack-plugin.mjs <sourceDir> <out.zip> [--validate]');
  process.exit(2);
}
const src = resolve(process.cwd(), srcArg);
const out = resolve(process.cwd(), outArg);
const MAX_ENTRIES = 256;
const MAX_TOTAL = 20 * 1024 * 1024;
const items = [];
let total = 0;
let failed = false;
const fail = (msg) => {
  console.error(`打包失败：${msg}`);
  failed = true;
};

function walk(dir) {
  for (const name of readdirSync(dir).sort()) {
    if (name === '.git' || name === '.DS_Store' || name === '__MACOSX' || name === 'node_modules' || name === '.tmp_esbuild') continue;
    const abs = join(dir, name);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) {
      fail(`禁止符号链接：${relative(src, abs)}`);
      continue;
    }
    if (abs === out) continue;
    if (st.isDirectory()) {
      walk(abs);
      continue;
    }
    if (!st.isFile()) {
      fail(`不支持的文件类型：${relative(src, abs)}`);
      continue;
    }
    const rel = relative(src, abs).split(sep).join('/');
    const data = readFileSync(abs);
    total += data.length;
    items.push({ name: rel, data, executable: false });
  }
}
if (!lstatSync(src).isDirectory()) {
  console.error('sourceDir 必须是目录');
  process.exit(2);
}
walk(src);
if (items.length > MAX_ENTRIES) fail(`文件数 ${items.length} 超过 ${MAX_ENTRIES}`);
if (total > MAX_TOTAL) fail(`未压缩总大小 ${total} 超过 20 MiB`);
if (!items.some((i) => i.name === 'plugin.json')) fail('根目录缺少 plugin.json');
if (failed) process.exit(1);
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, writeZip(items));
console.log(JSON.stringify({ ok: true, out, entries: items.length, bytes: total, files: items.map((i) => i.name) }, null, 2));
if (args.includes('--validate')) {
  const validator = resolve(__dirname, 'validate-plugin-zip.mjs');
  const r = spawnSync(process.execPath, [validator, out], { stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
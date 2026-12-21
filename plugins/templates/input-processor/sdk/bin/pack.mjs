#!/usr/bin/env node
/** SDK 自带独立打包器：node sdk/bin/pack.mjs <sourceDir> <out.zip> */
import { readdirSync, lstatSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, relative, resolve, dirname, sep } from 'node:path';
import { writeZip } from '../lib/zip-util.mjs';

const [srcArg, outArg] = process.argv.slice(2);
if (!srcArg || !outArg) {
  console.error('用法：node sdk/bin/pack.mjs <sourceDir> <out.zip>');
  process.exit(2);
}
const src = resolve(process.cwd(), srcArg);
const out = resolve(process.cwd(), outArg);
const items = [];
let total = 0;
function walk(dir) {
  for (const name of readdirSync(dir).sort()) {
    if (['.git', '.DS_Store', '__MACOSX', 'node_modules', '.tmp_esbuild'].includes(name)) continue;
    const abs = join(dir, name);
    const st = lstatSync(abs);
    if (st.isSymbolicLink()) throw new Error(`禁止符号链接：${relative(src, abs)}`);
    if (abs === out) continue;
    if (st.isDirectory()) {
      walk(abs);
      continue;
    }
    if (!st.isFile()) continue;
    const data = readFileSync(abs);
    total += data.length;
    items.push({ name: relative(src, abs).split(sep).join('/'), data });
  }
}
walk(src);
if (items.length > 256) throw new Error('文件数超过 256');
if (total > 20 * 1024 * 1024) throw new Error('未压缩总大小超过 20 MiB');
if (!items.some((i) => i.name === 'plugin.json')) throw new Error('根目录缺少 plugin.json');
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, writeZip(items));
console.log(JSON.stringify({ ok: true, out, entries: items.length, bytes: total }));
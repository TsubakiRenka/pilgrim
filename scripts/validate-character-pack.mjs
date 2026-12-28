#!/usr/bin/env node
/** 角色形象包验证器：不执行任何内容。用法：node scripts/validate-character-pack.mjs <pack.zip> [--json] */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readZip } from './lib/zip-util.mjs';

const args = process.argv.slice(2);
const jsonOnly = args.includes('--json');
const zipPath = args.find((a) => !a.startsWith('--'));
if (!zipPath) {
  console.error('用法：node scripts/validate-character-pack.mjs <pack.zip>');
  process.exit(2);
}
const errors = [];
const warnings = [];
const err = (field, reason, fix, file = null) => errors.push({ field, ...(file ? { file } : {}), reason, fix });
const warn = (field, reason, file = null) => warnings.push({ field, ...(file ? { file } : {}), reason });

function dims(buf, mime) {
  if (mime === 'image/png') {
    if (buf.length < 24 || buf[0] !== 0x89 || buf.subarray(1, 4).toString('ascii') !== 'PNG' || buf.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length < 30 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null;
  const kind = buf.toString('ascii', 12, 16);
  if (kind === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
  if (kind === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  if (kind === 'VP8L') {
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return null;
}

async function loadSchema() {
  const dist = resolve(process.cwd(), 'packages/contracts/dist/index.js');
  try {
    const mod = await import(pathToFileURL(dist).href);
    if (!mod.characterPackManifestSchema) throw new Error('dist 中缺少 characterPackManifestSchema');
    return mod;
  } catch (e) {
    throw new Error(`无法加载真实契约（请先 npm run build:contracts）：${e.message}`);
  }
}

async function main() {
  let buf;
  try {
    buf = readFileSync(zipPath);
  } catch (e) {
    err('file', `无法读取 ZIP：${e.message}`, '检查路径');
    return;
  }
  if (buf.length > 20 * 1024 * 1024) err('file', 'ZIP 超过 20 MiB 上限', '压缩素材或移除未引用文件');
  let entries;
  try {
    entries = readZip(buf, { maxEntries: 128, maxTotalUncompressed: 20 * 1024 * 1024, maxEntrySize: 5 * 1024 * 1024 });
  } catch (e) {
    err('file', `ZIP 结构非法：${e.message}`, '使用标准 ZIP 重新打包');
    return;
  }
  const files = new Map();
  for (const e of entries) {
    if (e.symlink) {
      err('file', '禁止符号链接', '移除链接', e.name);
      continue;
    }
    if (e.name.includes('\\') || e.name.startsWith('/') || /^[A-Za-z]:/.test(e.name) || e.name.split('/').some((s) => s === '..' || s === '.')) {
      err('file', '危险路径（绝对路径、反斜杠或越界）', '仅使用包内规范相对路径', e.name);
      continue;
    }
    // Some ZIP writers include explicit directory entries. Check paths and
    // symlinks first, then apply the resource extension list to files only.
    if (e.directory) continue;
    if (!/\.(png|webp|json|txt|md|moc3)$/i.test(e.name)) {
      err('file', `形象包禁止该文件类型：${e.name}`, '形象包是纯资源 ZIP，禁止脚本/可执行/SVG/HTML/压缩包', e.name);
      continue;
    }
    let data;
    try {
      data = e.read();
    } catch (e2) {
      err('file', `解压/CRC 失败：${e2.message}`, '重新打包', e.name);
      continue;
    }
    if (/-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|(?:api[_-]?key|secret|password)\s*[:=]\s*["'][^"']{16,}["']/i.test(data.toString('utf8'))) {
      err('file', '疑似包含凭据或私钥', '删除密钥、私人照片、历史对话与身份快照', e.name);
    }
    if (files.has(e.name)) err('file', `重复条目：${e.name}`, '去重', e.name);
    files.set(e.name, data);
  }
  const mandatoryMissing = ['preview', 'avatar', 'expressions', 'speaking', 'mappingFile', 'voiceFile', 'motions', 'model'];
  void mandatoryMissing;
  const manifestBytes = files.get('character.json');
  if (!manifestBytes) {
    err('character.json', '根目录缺少 character.json', '按 docs/characters/CHARACTER_PACK.md 添加');
  } else {
    let raw;
    try {
      raw = JSON.parse(manifestBytes.toString('utf8'));
    } catch (e) {
      err('character.json', `JSON 解析失败：${e.message}`, '修复 JSON 语法');
    }
    if (raw) {
      const { characterPackManifestSchema: schema, live2dAssets } = await loadSchema();
      const parsed = schema.safeParse(raw);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) err(issue.path.join('.') || 'character.json', issue.message, '按 docs/characters/CHARACTER_PACK.md 修正');
      } else {
        const m = parsed.data;
        const refs = new Map();
        refs.set('base', m.base);
        if (m.preview) refs.set('preview', m.preview);
        if (m.avatar) refs.set('avatar', m.avatar);
        if (m.speaking?.active) refs.set('speaking.active', m.speaking.active);
        for (const [k, v] of Object.entries(m.expressions ?? {})) if (v) refs.set(`expressions.${k}`, v);
        if (m.license) refs.set('license', m.license);
        if (m.mappingFile) refs.set('mappingFile', m.mappingFile);
        if (m.voiceFile) refs.set('voiceFile', m.voiceFile);
        try {
          const live = live2dAssets(m, files);
          for (const path of live) refs.set('model:' + path, path);
          for (const path of files.keys()) if (/\.moc3$/i.test(path) && !live.includes(path))
            err('model', '未声明的模型二进制', '仅保留模型引用的 .moc3', path);
        } catch (e) {
          err('model', e.message, '核对模型引用和映射');
        }
        for (const [field, p] of refs) {
          const data = files.get(p);
          if (!data) {
            err(field, `引用资源缺失：${p}`, '把文件打入 ZIP 或修正清单/改为可选项', p);
            continue;
          }
          if (/\.(png|webp)$/i.test(p)) {
            const mime = /\.png$/i.test(p) ? 'image/png' : 'image/webp';
            const d = dims(data, mime);
            if (!d) {
              err(field, '图片解码失败或扩展名与内容不符', '使用真实 PNG/WebP', p);
              continue;
            }
            if (d.width > 4096 || d.height > 4096 || d.width * d.height > 16_000_000) {
              err(field, `像素超限：${d.width}x${d.height}`, '最大边 4096 且总像素 ≤16MP', p);
            }
            if (!field.startsWith('model:') && field !== 'preview' && field !== 'avatar' && (d.width !== m.canvas.width || d.height !== m.canvas.height)) {
              err('canvas', `尺寸 ${d.width}x${d.height} 与 canvas ${m.canvas.width}x${m.canvas.height} 不一致`, '统一差分画布，避免人物跳位', p);
            }
          }
          if (/\.json$/i.test(p)) {
            try {
              const j = JSON.parse(data.toString('utf8'));
              if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('必须为对象');
              if (field === 'mappingFile') {
                for (const [k, v] of Object.entries(j)) {
                  if (typeof v !== 'string' || !/^[a-z0-9_.-]+$/i.test(v)) throw new Error(`映射 ${k} 值不是合法别名`);
                }
              }
              if (field === 'voiceFile') {
                const allowed = new Set(['voiceAlias', 'rate', 'pitch', 'volume', 'language']);
                for (const k of Object.keys(j)) if (!allowed.has(k)) throw new Error(`不支持字段 ${k}（不能上传声音或密钥）`);
              }
            } catch (e2) {
              err(field, `JSON 非法：${e2.message}`, '仅使用合法参数或动作别名', p);
            }
          }
        }
        const required = ['calm', 'happy', 'smile', 'thinking', 'surprised', 'sad', 'apologetic', 'excited'];
        for (const k of required) if (m.renderer === "sprite" && !m.expressions?.[k]) warn(`expressions.${k}`, '缺少可选差分，将按 fallback/base/avatar 回退');
        if (m.renderer === 'static' && m.expressions && Object.keys(m.expressions).length) warn('expressions', 'static 渲染器不展示差分');
      }
    }
  }
  const report = {
    ok: errors.length === 0,
    file: zipPath,
    sha256: createHash('sha256').update(buf).digest('hex'),
    packId: null,
    version: null,
    files: [...files.keys()].sort(),
    warnings,
    errors,
  };
  if (files.has('character.json')) {
    try {
      const raw = JSON.parse(files.get('character.json').toString('utf8'));
      report.packId = raw.id ?? null;
      report.version = raw.version ?? null;
    } catch { /* already reported */ }
  }
  if (jsonOnly) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(report.ok ? `通过：${report.packId}@${report.version}` : '验证失败：');
    for (const e of errors) console.log(`- [${e.field}${e.file ? ` / ${e.file}` : ''}] ${e.reason}；修复：${e.fix}`);
    for (const w of warnings) console.log(`- 警告 [${w.field}${w.file ? ` / ${w.file}` : ''}] ${w.reason}`);
  }
  process.exit(report.ok ? 0 : 1);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
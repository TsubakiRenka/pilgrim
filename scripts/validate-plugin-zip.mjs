#!/usr/bin/env node
/**
 * 插件 ZIP 验证器：不执行包内脚本，输出字段/文件/原因/修复建议。
 * 用法：node scripts/validate-plugin-zip.mjs <plugin.zip> [--json]
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readZip } from './lib/zip-util.mjs';

const args = process.argv.slice(2);
const jsonOnly = args.includes('--json');
const zipPath = args.find((a) => !a.startsWith('--'));
if (!zipPath) {
  console.error('用法：node scripts/validate-plugin-zip.mjs <plugin.zip>');
  process.exit(2);
}
const errors = [];
const warnings = [];
const add = (field, reason, fix, file = null) => errors.push({ field, ...(file ? { file } : {}), reason, fix });

const MANIFEST_MAX = 64 * 1024;
const MAX_ENTRIES = 256;
const MAX_TOTAL = 20 * 1024 * 1024;
const FORBIDDEN_EXT = /\.(exe|dll|so|dylib|msi|bat|cmd|com|ps1|sh|bin|jar|class|node|wasm)$/i;
const FORBIDDEN_NAMES = /(^|\/)(\.env(\..*)?|id_rsa|id_ed25519|credentials(\.json)?|\.npmrc|\.git\/.*)$/i;
const SECRET_PATTERNS = [
  { name: '私钥块', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
  { name: 'AWS Access Key', re: /AKIA[0-9A-Z]{16}/ },
  { name: 'GitHub Token', re: /gh[pousr]_[A-Za-z0-9]{30,}/ },
  { name: '通用长密钥赋值', re: /(?:api[_-]?key|secret|token|password)\s*[:=]\s*["'][A-Za-z0-9_\-+/=]{32,}["']/i },
];

function normalizeEntryName(name) {
  if (typeof name !== 'string' || !name) return null;
  if (name.includes('\\') || name.includes('\0')) return null;
  if (name.startsWith('/') || /^[A-Za-z]:/.test(name)) return null;
  const parts = name.split('/');
  if (parts.some((p) => p === '..' || p === '.' || p === '')) {
    if (name.endsWith('/') && parts.at(-1) === '') {
      if (parts.slice(0, -1).some((p) => p === '..' || p === '.')) return null;
    } else return null;
  }
  return name;
}

async function loadManifestSchema() {
  const dist = resolve(process.cwd(), 'packages/contracts/dist/index.js');
  try {
    const mod = await import(pathToFileURL(dist).href);
    if (!mod.pluginManifestSchema) throw new Error('dist 中缺少 pluginManifestSchema');
    return mod.pluginManifestSchema;
  } catch (err) {
    throw new Error(`无法加载真实清单契约（请先在仓库根执行 npm run build:contracts）：${err.message}`);
  }
}

async function main() {
  let buf;
  try {
    buf = readFileSync(zipPath);
  } catch (err) {
    add('file', `无法读取 ZIP：${err.message}`, '检查路径和文件权限');
    return;
  }
  if (buf.length > MAX_TOTAL) add('file', `ZIP 超过 20 MiB 上限：${buf.length}`, '移除大资源或依赖，保持独立轻量');
  let entries;
  try {
    entries = readZip(buf, { maxEntries: MAX_ENTRIES, maxTotalUncompressed: MAX_TOTAL });
  } catch (err) {
    add('file', `ZIP 结构非法：${err.message}`, '用标准 ZIP 工具重新打包，确认未加密、无 ZIP64');
    return;
  }
  if (entries.length === 0) add('file', 'ZIP 为空', '根目录放置 plugin.json 与入口文件');
  const seen = new Set();
  const files = new Map();
  for (const e of entries) {
    const normalized = normalizeEntryName(e.name);
    if (!normalized) {
      add('file', `危险或不规范路径：${e.name}`, '仅使用包内规范相对路径（/ 分隔，不允许 ..、绝对路径、反斜杠或空字节）', e.name);
      continue;
    }
    if (seen.has(normalized)) add('file', `重复条目：${normalized}`, '打包前去重', normalized);
    seen.add(normalized);
    if (e.symlink) add('file', `禁止符号链接：${normalized}`, '移除链接，直接包含真实文件', normalized);
    if (FORBIDDEN_EXT.test(normalized)) add('file', `禁止可执行/二进制标记文件：${normalized}`, '插件仅使用宿主 Node 进程入口，不携带原生二进制或脚本启动器', normalized);
    if (FORBIDDEN_NAMES.test(normalized)) add('file', `疑似凭据或隐藏配置：${normalized}`, '移除 .env/密钥/凭据；配置项放到 configSchema 由宿主注入', normalized);
    if (normalized.startsWith('__MACOSX/') || normalized.endsWith('.DS_Store')) warnings.push({ file: normalized, reason: '可清理的系统元数据文件' });
    if (e.directory) continue;
    let data;
    try {
      data = e.read();
    } catch (err) {
      add('file', `解压或 CRC 失败：${err.message}`, '重新打包 ZIP', normalized);
      continue;
    }
    files.set(normalized, data);
    for (const pat of SECRET_PATTERNS) {
      if (pat.re.test(data.toString('utf8'))) add('file', `疑似包含凭据（${pat.name}）：${normalized}`, '删除凭据；通过宿主权限与配置注入', normalized);
    }
  }
  const manifestBytes = files.get('plugin.json');
  if (!manifestBytes) {
    add('plugin.json', '根目录缺少 plugin.json', '将清单命名为根目录 plugin.json');
  }
  if (manifestBytes && manifestBytes.length > MANIFEST_MAX) {
    add('plugin.json', `清单超过 ${MANIFEST_MAX} 字节`, '精简清单');
  }
  let manifest = null;
  if (manifestBytes && manifestBytes.length <= MANIFEST_MAX) {
    try {
      manifest = JSON.parse(manifestBytes.toString('utf8'));
    } catch (err) {
      add('plugin.json', `JSON 解析失败：${err.message}`, '修复 JSON 语法');
    }
  }
  if (manifest) {
    let schema;
    try {
      schema = await loadManifestSchema();
    } catch (err) {
      add('plugin.json', err.message, '先构建 contracts 或使用完整仓库校验');
    }
    if (schema) {
      const parsed = schema.safeParse(manifest);
      if (!parsed.success) {
        for (const issue of parsed.error.issues) {
          add(issue.path.join('.') || 'plugin.json', issue.message, '按 docs/plugins/PLUGIN_MANIFEST.md 修正字段');
        }
      } else {
        manifest = parsed.data;
        const capsPerm = new Set(manifest.permissions.capabilities);
        for (const req of manifest.requires.capabilities) {
          if (!capsPerm.has(req.key)) {
            add('permissions.capabilities', `requires 声明了 ${req.key} 但 permissions.capabilities 未授权`, `加入 permissions.capabilities`);
          }
        }
        const cmd = manifest.entry?.command;
        if (cmd !== 'node') {
          add('entry.command', `仅支持 node 入口，收到：${cmd}`, '使用 "command": "node"');
        }
        for (const arg of manifest.entry?.args ?? []) {
          if (typeof arg !== 'string' || arg.includes('..') || arg.startsWith('/') || /[;&|`$<>]/.test(arg)) {
            add('entry.args', `入口参数不安全或越界：${String(arg)}`, '只传入包内相对脚本路径');
          }
        }
        const entryTarget = (manifest.entry?.args ?? []).find((a) => /\.(?:m?js|cjs)$/i.test(String(a)));
        if (!entryTarget || !files.has(entryTarget.replace(/^\.\//, ''))) {
          add('entry.args', `入口文件不存在：${entryTarget ?? '(未找到 .js 入口)'}`, '将入口及依赖打入 ZIP');
        }
        if (manifest.configSchema && typeof manifest.configSchema === 'object') {
          if (manifest.configSchema.type !== undefined && manifest.configSchema.type !== 'object') {
            add('configSchema.type', 'configSchema.type 必须为 object', '改为 {"type":"object"}');
          }
        } else {
          add('configSchema', 'configSchema 必须为对象', '提供 JSON Schema 对象或空对象');
        }
        if (manifest.kind === 'tool' && !(manifest.provides?.tools?.length)) {
          add('provides.tools', 'tool 类型必须声明 provides.tools', '至少声明一个工具及风险等级');
        }
        if (manifest.kind === 'input_channel' && !manifest.provides?.channel) {
          add('provides.channel', 'input_channel 类型必须声明 provides.channel', '声明渠道标识（第三方仅模拟）');
        }
        if (manifest.kind === 'output_executor' && !(manifest.provides?.actions?.length)) {
          add('provides.actions', 'output_executor 类型应声明 provides.actions', '声明动作名，实际执行仍由宿主策略网关决定');
        }
      }
    }
  }
  const report = {
    ok: errors.length === 0,
    file: zipPath,
    sha256: createHash('sha256').update(buf).digest('hex'),
    pluginId: manifest?.id ?? null,
    version: manifest?.version ?? null,
    kind: manifest?.kind ?? null,
    files: [...files.keys()].sort(),
    warnings,
    errors,
  };
  if (jsonOnly) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(report.ok ? `通过：${report.pluginId}@${report.version} (${report.kind})` : '验证失败：');
    for (const e of errors) console.log(`- [${e.field}${e.file ? ` / ${e.file}` : ''}] ${e.reason}；修复：${e.fix}`);
    for (const w of warnings) console.log(`- 警告 [${w.file}] ${w.reason}`);
  }
  process.exit(report.ok ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
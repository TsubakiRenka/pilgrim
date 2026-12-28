import { createHash } from 'node:crypto';
import { live2dAssets, characterPackManifestSchema, type CharacterPackManifest } from '@pilgrim/contracts';
import { query, withTransaction } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { readZipEntries } from '../plugins/zip.js';

export interface ImportedAsset {
  path: string;
  mime: 'image/png' | 'image/webp' | 'application/json' | 'text/plain' | 'application/octet-stream';
  width: number | null;
  height: number | null;
  sizeBytes: number;
  sha256: string;
  content: Buffer;
}

export interface CharacterPackValidationResult {
  ok: boolean;
  manifest: CharacterPackManifest | null;
  warnings: Array<{ field: string; file?: string; reason: string }>;
  errors: Array<{ field: string; file?: string; reason: string; fix: string }>;
  assets: ImportedAsset[];
  zipSha256?: string;
}

const MAX_ENTRIES = 128;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const MAX_PIXELS = 16_000_000;
const ALLOWED_EXT = /\.(png|webp|json|txt|md|moc3)$/i;
const EXECUTABLE_EXT = /\.(js|mjs|cjs|ts|html|htm|svg|exe|dll|so|dylib|sh|bat|cmd|ps1|php|py|rb|jar|wasm|zip)$/i;
const SECRET_RE = /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----|AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|(?:api[_-]?key|secret|password)\s*[:=]\s*["'][^"']{16,}["']/i;

function imageDimensions(buf: Buffer, mime: 'image/png' | 'image/webp'): { width: number; height: number } | null {
  if (mime === 'image/png') {
    if (buf.length < 24 || buf[0] !== 0x89 || buf.subarray(1, 4).toString('ascii') !== 'PNG' || buf.subarray(12, 16).toString('ascii') !== 'IHDR') return null;
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length < 30 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WEBP') return null;
  const kind = buf.toString('ascii', 12, 16);
  if (kind === 'VP8X' && buf.length >= 30) {
    return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
  }
  if (kind === 'VP8 ' && buf.length >= 30) {
    return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
  }
  if (kind === 'VP8L' && buf.length >= 25) {
    const bits = buf.readUInt32LE(21);
    return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
  }
  return null;
}

function isSafeRelativePath(p: string): boolean {
  if (!p || p.includes('\\') || p.includes('\0') || p.startsWith('/') || /^[A-Za-z]:/.test(p) || p.includes('://')) return false;
  return !p.split('/').some((seg) => seg === '' || seg === '.' || seg === '..');
}

export function validateCharacterPackZip(buf: Buffer): CharacterPackValidationResult {
  const errors: CharacterPackValidationResult['errors'] = [];
  const warnings: CharacterPackValidationResult['warnings'] = [];
  const err = (field: string, reason: string, fix: string, file?: string) => errors.push({ field, ...(file ? { file } : {}), reason, fix });
  if (buf.length > MAX_TOTAL_BYTES) err('file', `ZIP 超过 ${MAX_TOTAL_BYTES} 字节上限`, '压缩资源并移除未引用文件');
  let entries;
  try {
    entries = readZipEntries(buf);
  } catch (e) {
    err('file', e instanceof Error ? e.message : String(e), '使用标准 ZIP 重新打包，仅包含纯图片与清单/说明文本');
    return { ok: false, manifest: null, warnings, errors, assets: [] };
  }
  if (entries.length > MAX_ENTRIES) err('file', `条目数 ${entries.length} 超过 ${MAX_ENTRIES}`, '删除未引用资源');
  if (entries.reduce((sum, entry) => sum + entry.data.length, 0) > MAX_TOTAL_BYTES) {
    err('file', '解压后文件总量超过 20 MiB', '移除未使用的模型资源或压缩纹理');
    return { ok: false, manifest: null, warnings, errors, assets: [] };
  }
  const files = new Map<string, Buffer>();
  for (const e of entries) {
    const mode = e.mode & 0o170000;
    if (mode === 0o120000) {
      err('file', '禁止符号链接', '移除链接并包含真实文件', e.name);
      continue;
    }
    const name = e.name.replace(/^\.\//, '');
    if (!isSafeRelativePath(name)) {
      err('file', '危险路径（绝对路径、反斜杠、越界或 URL）', '使用包内规范相对路径', e.name);
      continue;
    }
    if (EXECUTABLE_EXT.test(name) || !ALLOWED_EXT.test(name)) {
      err('file', `形象包不允许该文件类型：${name}`, '仅接受图片、清单、Live2D 模型及说明文本', name);
      continue;
    }
    if (files.has(name)) err('file', `重复条目：${name}`, '去重后重新打包', name);
    if (e.data.length > MAX_IMAGE_BYTES) err('file', `单文件超过 ${MAX_IMAGE_BYTES} 字节`, '压缩图片', name);
    if (SECRET_RE.test(e.data.toString('utf8'))) err('file', '疑似包含密钥或凭据', '删除凭据/私人数据，形象包只含可分享素材', name);
    files.set(name, e.data);
  }
  const manifestBytes = files.get('character.json');
  if (!manifestBytes) {
    err('character.json', '根目录缺少 character.json', '按 docs/characters/CHARACTER_PACK.md 添加清单');
    return { ok: false, manifest: null, warnings, errors, assets: [] };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(manifestBytes.toString('utf8'));
  } catch (e) {
    err('character.json', `JSON 解析失败：${e instanceof Error ? e.message : String(e)}`, '修复 JSON 语法');
    return { ok: false, manifest: null, warnings, errors, assets: [] };
  }
  const parsed = characterPackManifestSchema.safeParse(raw);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      err(issue.path.join('.') || 'character.json', issue.message, '按字段说明修正 character.json');
    }
    return { ok: false, manifest: null, warnings, errors, assets: [] };
  }
  const manifest = parsed.data;
  const referenced = new Set<string>([manifest.base]);
  if (manifest.preview) referenced.add(manifest.preview);
  if (manifest.avatar) referenced.add(manifest.avatar);
  if (manifest.speaking?.active) referenced.add(manifest.speaking.active);
  for (const p of Object.values(manifest.expressions ?? {})) if (p) referenced.add(p);
  if (manifest.license) referenced.add(manifest.license);
  if (manifest.mappingFile) referenced.add(manifest.mappingFile);
  if (manifest.voiceFile) referenced.add(manifest.voiceFile);
  let liveFiles: string[] = [];
  try {
    liveFiles = live2dAssets(manifest, files);
    for (const f of liveFiles) referenced.add(f);
  } catch (e) {
    err('model', e instanceof Error ? e.message : '模型清单异常', '请核对模型路径与表情映射');
  }
  for (const f of files.keys()) if (/\.moc3$/i.test(f) && !liveFiles.includes(f))
    err('model', '未声明的模型二进制', '仅保留模型引用的 .moc3', f);
  const assets: ImportedAsset[] = [];
  const imageDims = new Map<string, { width: number; height: number }>();
  for (const p of referenced) {
    const data = files.get(p);
    if (!data) {
      err(p === manifest.base ? 'base' : 'referencedAsset', `引用的资源不存在：${p}`, '将资源打入 ZIP 或修正清单路径', p);
      continue;
    }
    if (/\.(png|webp)$/i.test(p)) {
      const isPng = /\.png$/i.test(p);
      const mime = isPng ? 'image/png' : 'image/webp';
      const dims = imageDimensions(data, mime);
      if (!dims) {
        err(p, '图片内容无法解码或与扩展名不符', '使用真实 PNG/WebP 文件', p);
        continue;
      }
      if (dims.width > 4096 || dims.height > 4096 || dims.width * dims.height > MAX_PIXELS) {
        err('canvas', `图片像素超限：${p} (${dims.width}x${dims.height})`, '缩放到 4096 边以内且总像素 ≤16MP', p);
        continue;
      }
      imageDims.set(p, dims);
      if (p === manifest.base || p === manifest.avatar || p === manifest.preview || manifest.speaking?.active === p || Object.values(manifest.expressions ?? {}).includes(p)) {
        if (p !== manifest.preview && p !== manifest.avatar && (dims.width !== manifest.canvas.width || dims.height !== manifest.canvas.height)) {
          err('canvas', `立绘/差分尺寸 ${dims.width}x${dims.height} 与 canvas ${manifest.canvas.width}x${manifest.canvas.height} 不一致`, '统一差分画布，避免切表情时人物跳位', p);
        }
      }
      assets.push({ path: p, mime, width: dims.width, height: dims.height, sizeBytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), content: data });
    } else if (/\.moc3$/i.test(p)) {
      assets.push({ path: p, mime: 'application/octet-stream', width: null, height: null,
        sizeBytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), content: data });
    } else if (/\.json$/i.test(p)) {
      try {
        const j = JSON.parse(data.toString('utf8')) as unknown;
        if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('必须为 JSON 对象');
        if (p === manifest.mappingFile) {
          const map = j as Record<string, unknown>;
          for (const [k, v] of Object.entries(map)) {
            if (typeof v !== 'string' || !/^[a-z0-9_.-]+$/i.test(v)) throw new Error(`映射 ${k} 的值不是合法表情/动作别名`);
          }
        }
        if (p === manifest.voiceFile) {
          const allowed = new Set(['voiceAlias', 'rate', 'pitch', 'volume', 'language']);
          for (const k of Object.keys(j as Record<string, unknown>)) if (!allowed.has(k)) throw new Error(`语音文件包含不支持的字段：${k}`);
        }
        assets.push({ path: p, mime: 'application/json', width: null, height: null, sizeBytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), content: data });
      } catch (e) {
        err(p, `映射/语音 JSON 非法：${e instanceof Error ? e.message : String(e)}`, '仅使用合法参数或动作别名，不放敏感信息', p);
      }
    } else {
      if (data.toString('utf8').includes('http://') || data.toString('utf8').includes('https://')) {
        warnings.push({ field: 'license', file: p, reason: '授权说明包含外部链接（不会自动下载，仅作文字记录）' });
      }
      assets.push({ path: p, mime: 'text/plain', width: null, height: null, sizeBytes: data.length, sha256: createHash('sha256').update(data).digest('hex'), content: data });
    }
  }
  if (manifest.renderer === 'static' && manifest.expressions && Object.keys(manifest.expressions).length > 0) {
    warnings.push({ field: 'expressions', reason: 'static 渲染器忽略表情差分，仅显示基础立绘' });
  }
  const required = ['calm', 'happy', 'smile', 'thinking', 'surprised', 'sad', 'apologetic', 'excited'] as const;
  for (const k of required) {
    if (manifest.renderer === 'sprite' && !manifest.expressions?.[k]) warnings.push({ field: `expressions.${k}`, reason: '缺少可选差分，将按 fallback/base/avatar 回退' });
  }
  const declared = new Set(referenced);
  for (const name of files.keys()) {
    if (!declared.has(name) && name !== 'character.json' && !/^LICENSE/i.test(name) && !/^README/i.test(name)) {
      warnings.push({ field: 'file', file: name, reason: '未在清单引用的文件不会展示（不会执行）' });
    }
  }
  return {
    ok: errors.length === 0,
    manifest,
    warnings,
    errors,
    assets,
    zipSha256: createHash('sha256').update(buf).digest('hex'),
  };
}

function summaryFromRow(row: Record<string, unknown>, assetPaths: string[], referenceCount = 0) {
  return {
    id: row.id,
    packKey: row.pack_key,
    version: row.version,
    name: row.name,
    renderer: row.renderer,
    manifest: row.manifest,
    zipSha256: row.zip_sha256,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : row.created_at,
    assetPaths,
    referenceCount,
  };
}

export async function importCharacterPack(input: { tenantId: string; createdBy: string | null; zip: Buffer }) {
  const v = validateCharacterPackZip(input.zip);
  if (!v.ok || !v.manifest) {
    throw new AppError('CHARACTER_PACK_INVALID', '形象包校验失败', {
      details: { errors: v.errors, warnings: v.warnings },
    });
  }
  const manifest = v.manifest;
  const id = newId();
  return withTransaction(async (client) => {
    const dup = await client.query(
      `SELECT id FROM character_packs WHERE tenant_id=$1 AND pack_key=$2 AND version=$3 FOR UPDATE`,
      [input.tenantId, manifest.id, manifest.version],
    );
    if (dup.rows[0]) throw new AppError('VALIDATION_ERROR', '相同形象包 ID 与版本已存在，请升级 version');
    await client.query(
      `INSERT INTO character_packs(id, tenant_id, pack_key, version, name, renderer, manifest, zip_sha256, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9)`,
      [id, input.tenantId, manifest.id, manifest.version, manifest.name, manifest.renderer, JSON.stringify(manifest), v.zipSha256 ?? '', input.createdBy],
    );
    for (const a of v.assets) {
      await client.query(
        `INSERT INTO character_pack_assets(pack_id, path, mime, width, height, size_bytes, sha256, content)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [id, a.path, a.mime, a.width, a.height, a.sizeBytes, a.sha256, a.content],
      );
    }
    const row = (await client.query(`SELECT * FROM character_packs WHERE id=$1`, [id])).rows[0];
    return summaryFromRow(row, v.assets.map((a) => a.path), 0);
  });
}

export async function listCharacterPacks(tenantId: string) {
  const res = await query(
    `SELECT p.*,
            COALESCE((SELECT array_agg(a.path ORDER BY a.path) FROM character_pack_assets a WHERE a.pack_id=p.id), '{}') AS asset_paths,
            (SELECT count(*)::int FROM agent_appearance_bindings b WHERE b.pack_id=p.id) AS reference_count
     FROM character_packs p
     WHERE p.tenant_id=$1 AND p.deleted_at IS NULL
     ORDER BY p.created_at DESC`,
    [tenantId],
  );
  return res.rows.map((r) => summaryFromRow(r, r.asset_paths ?? [], Number(r.reference_count ?? 0)));
}

export async function getCharacterPackAsset(tenantId: string, packId: string, path: string) {
  const pack = await query(`SELECT id FROM character_packs WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`, [packId, tenantId]);
  if (!pack.rows[0]) throw new AppError('MEDIA_NOT_FOUND', '形象包不存在或无权访问');
  const asset = await query<{ mime: string; content: Buffer }>(
    `SELECT mime, content FROM character_pack_assets WHERE pack_id=$1 AND path=$2`,
    [packId, path],
  );
  if (!asset.rows[0]) throw new AppError('MEDIA_NOT_FOUND', '形象资源不存在');
  return asset.rows[0];
}

export async function getAgentAppearance(tenantId: string, agentId: string, userId?: string | null) {
  const res = await query(
    `SELECT b.*, p.pack_key, p.version, p.name, p.renderer, p.manifest, p.zip_sha256, p.created_at AS pack_created_at
     FROM agent_appearance_bindings b JOIN character_packs p ON p.id=b.pack_id AND p.tenant_id=b.tenant_id
     WHERE b.tenant_id=$1 AND b.agent_id=$2 AND p.deleted_at IS NULL`,
    [tenantId, agentId],
  );
  const bind = res.rows[0];
  if (!bind) return null;
  const assetsRes = await query(`SELECT path, mime, width, height FROM character_pack_assets WHERE pack_id=$1 ORDER BY path`, [bind.pack_id]);
  const assets: Record<string, { url: string; mime: string; width: number | null; height: number | null }> = {};
  for (const a of assetsRes.rows) {
    if (!String(a.mime).startsWith('image/') && !(bind.renderer === 'live2d' &&
      (a.mime === 'application/octet-stream' || a.mime === 'application/json'))) continue;
    assets[a.path] = {
      url: `/api/characters/packs/${bind.pack_id}/assets/${String(a.path).split('/').map(encodeURIComponent).join('/')}`,
      mime: a.mime,
      width: a.width,
      height: a.height,
    };
  }
  let prefs = { hidden: false, scale: 1 };
  if (userId) {
    const pref = await query(`SELECT hidden, scale FROM user_character_display_prefs WHERE tenant_id=$1 AND user_id=$2 AND agent_id=$3`, [tenantId, userId, agentId]);
    if (pref.rows[0]) prefs = { hidden: Boolean(pref.rows[0].hidden), scale: Number(pref.rows[0].scale) };
  }
  return {
    agentId,
    packId: bind.pack_id,
    previousPackId: bind.previous_pack_id ?? null,
    visible: Boolean(bind.visible),
    updatedBy: bind.updated_by ?? null,
    updatedAt: bind.updated_at instanceof Date ? bind.updated_at.toISOString() : bind.updated_at,
    packKey: bind.pack_key,
    version: bind.version,
    name: bind.name,
    renderer: bind.renderer,
    manifest: bind.manifest,
    zipSha256: bind.zip_sha256,
    assets,
    display: prefs,
  };
}

export async function bindAgentAppearance(input: {
  tenantId: string;
  agentId: string;
  packId: string;
  visible: boolean;
  updatedBy: string;
}) {
  await withTransaction(async (client) => {
    const agent = await client.query(`SELECT id FROM agents WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`, [input.agentId, input.tenantId]);
    if (!agent.rows[0]) throw new AppError('NOT_FOUND', '伙伴不存在或不属于当前租户');
    const pack = await client.query(`SELECT id, pack_key, version FROM character_packs WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`, [input.packId, input.tenantId]);
    if (!pack.rows[0]) throw new AppError('CHARACTER_PACK_INVALID', '形象包不存在、已删除或不属于当前租户');
    const old = await client.query<{ pack_id: string; previous_pack_id: string | null }>(`SELECT pack_id, previous_pack_id FROM agent_appearance_bindings WHERE tenant_id=$1 AND agent_id=$2 FOR UPDATE`, [input.tenantId, input.agentId]);
    const previous = old.rows[0]?.pack_id ?? null;
    await client.query(
      `INSERT INTO agent_appearance_bindings(tenant_id, agent_id, pack_id, previous_pack_id, visible, updated_by, updated_at)
       VALUES ($1,$2,$3,$4,$5,$6,now())
       ON CONFLICT (tenant_id, agent_id) DO UPDATE SET
         previous_pack_id=EXCLUDED.previous_pack_id,
         pack_id=EXCLUDED.pack_id,
         visible=EXCLUDED.visible,
         updated_by=EXCLUDED.updated_by,
         updated_at=now()`,
      [input.tenantId, input.agentId, input.packId, previous === input.packId ? old.rows[0]?.previous_pack_id ?? null : previous, input.visible, input.updatedBy],
    );
    });
  return getAgentAppearance(input.tenantId, input.agentId, null);
}

export async function clearAgentAppearance(tenantId: string, agentId: string) {
  const res = await query(`DELETE FROM agent_appearance_bindings WHERE tenant_id=$1 AND agent_id=$2`, [tenantId, agentId]);
  return { cleared: (res.rowCount ?? 0) > 0 };
}

export async function deleteCharacterPack(tenantId: string, packId: string) {
  return withTransaction(async (client) => {
    const pack = await client.query(`SELECT id FROM character_packs WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL FOR UPDATE`, [packId, tenantId]);
    if (!pack.rows[0]) throw new AppError('NOT_FOUND', '形象包不存在');
    const refs = await client.query(
      `SELECT count(*)::int AS n FROM agent_appearance_bindings
       WHERE tenant_id=$1 AND (pack_id=$2 OR previous_pack_id=$2)`,
      [tenantId, packId],
    );
    if (Number(refs.rows[0].n) > 0) {
      throw new AppError('PLUGIN_IN_USE', '形象包仍被伙伴外观绑定或回退引用，请先绑定其他包或恢复默认');
    }
    await client.query(`UPDATE character_packs SET deleted_at=now() WHERE id=$1`, [packId]);
    return { deleted: true };
  });
}

export async function setDisplayPrefs(tenantId: string, userId: string, agentId: string, prefs: { hidden: boolean; scale: number }) {
  await query(
    `INSERT INTO user_character_display_prefs(tenant_id, user_id, agent_id, hidden, scale, updated_at)
     VALUES ($1,$2,$3,$4,$5,now())
     ON CONFLICT (tenant_id, user_id, agent_id) DO UPDATE SET hidden=EXCLUDED.hidden, scale=EXCLUDED.scale, updated_at=now()`,
    [tenantId, userId, agentId, prefs.hidden, prefs.scale],
  );
  return prefs;
}
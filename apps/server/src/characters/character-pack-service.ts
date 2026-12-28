import verifier from 'stream-json/utils/verifier.js';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { withArchive, type ArchiveItem } from './archive.js';
import { live2dAssets, characterPackManifestSchema, type CharacterPackManifest } from '@pilgrim/contracts';
import { query, withTransaction } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { newId } from '../lib/ids.js';


export interface ImportedAsset {
  path: string;
  mime: 'image/png' | 'image/webp' | 'application/json' | 'text/plain' | 'application/octet-stream';
  width: number | null;
  height: number | null;
  sizeBytes: number;
  sha256: string;
  open: ArchiveItem['open'];
}

export interface CharacterPackValidationResult {
  ok: boolean;
  manifest: CharacterPackManifest | null;
  warnings: Array<{ field: string; file?: string; reason: string }>;
  errors: Array<{ field: string; file?: string; reason: string; fix: string }>;
  assets: ImportedAsset[];
  zipSha256?: string;
}

const MAX_PIXELS = 4096 ** 2;
const ALLOWED_EXT = /\.(png|webp|json|txt|md|moc3)$/i;
const EXECUTABLE_EXT = /\.(js|mjs|cjs|ts|html|htm|svg|exe|dll|so|dylib|sh|bat|cmd|ps1|php|py|rb|jar|wasm|zip)$/i;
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

function autoManifest(files: Map<string, Buffer>, sha: string) {
  const models = [...files.keys()].filter(p => p.endsWith('.model3.json'));
  if (models.length !== 1) throw Error('请提供唯一的 .model3.json 或在根目录添加 character.json');
  const model = models[0];
  const posters = [...files.keys()].filter(p => /(^|\/)(poster|portrait|base|calm)\.(png|webp)$/i.test(p));
  if (posters.length !== 1) throw Error('请放入一张名为 poster.png 或 poster.webp 的日常立绘，或用 character.json 指定 base');
  const base = posters[0];
  const dims = imageDimensions(files.get(base)!, /png$/i.test(base) ? 'image/png' : 'image/webp');
  if (!dims) throw Error('日常立绘无法识别');
  return {
    schemaVersion: 1, id: 'live-' + sha.slice(0,24), version: '1.0.0',
    name: model.split('/').pop()!.replace(/\.model3\.json$/, '') || 'Live2D',
    renderer: 'live2d', model, base, canvas: { ...dims, anchorX: 0.5, anchorY: 1 },
  };
}

async function validate(entries: ArchiveItem[], sha: string): Promise<CharacterPackValidationResult> {
  const errors: CharacterPackValidationResult['errors'] = [];
  const warnings: CharacterPackValidationResult['warnings'] = [];
  const err = (field: string, reason: string, fix: string, file?: string) => errors.push({ field, ...(file ? { file } : {}), reason, fix });
  const items = new Map(entries.map(e => [e.name, e]));
  const files = new Map<string, Buffer>();
  for (const e of entries) {
    const name = e.name;
    if (EXECUTABLE_EXT.test(name) || !ALLOWED_EXT.test(name)) {
      err('file', `形象包不允许该文件类型：${name}`, '仅接受图片、清单、Live2D 模型及说明文本', name);
      continue;
    }
    if (e.secret) err('file', '疑似包含密钥或凭据', '删除凭据/私人数据，形象包只含可分享素材', name);
    files.set(name, e.header);
  }
  const manifestBytes = files.get('character.json');
  let raw: unknown;
  try {
    raw = manifestBytes ? JSON.parse(manifestBytes.toString('utf8')) : autoManifest(files, sha);
  } catch (e) {
    err('character.json', e instanceof Error ? e.message : '无法识别形象包', '检查清单或模型目录');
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
  for (const p of referenced) {
    const item = items.get(p);
    const data = files.get(p);
    if (!data || !item) {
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
      if (!dims.width || !dims.height || dims.width > 4096 || dims.height > 4096 || dims.width * dims.height > MAX_PIXELS) {
        err('canvas', `图片像素超限：${p} (${dims.width}x${dims.height})`, '缩放到 4096 边以内', p);
        continue;
      }
      if (p === manifest.base || p === manifest.avatar || p === manifest.preview || manifest.speaking?.active === p || Object.values(manifest.expressions ?? {}).includes(p)) {
        if (p !== manifest.preview && p !== manifest.avatar && (dims.width !== manifest.canvas.width || dims.height !== manifest.canvas.height)) {
          err('canvas', `立绘/差分尺寸 ${dims.width}x${dims.height} 与 canvas ${manifest.canvas.width}x${manifest.canvas.height} 不一致`, '统一差分画布，避免切表情时人物跳位', p);
        }
      }
      assets.push({ path: p, mime, width: dims.width, height: dims.height, sizeBytes: item.size, sha256: item.sha256, open: item.open });
    } else if (/\.moc3$/i.test(p)) {
      assets.push({ path: p, mime: 'application/octet-stream', width: null, height: null,
        sizeBytes: item.size, sha256: item.sha256, open: item.open });
    } else if (/\.json$/i.test(p)) {
      try {
        let j: unknown;
        if (p === manifest.mappingFile || p === manifest.voiceFile) {
          if (item.size > 512 * 1024) throw Error('别名配置超过 512 KiB');
          j = JSON.parse((await buffer(await item.open())).toString('utf8'));
          if (!j || typeof j !== 'object' || Array.isArray(j)) throw new Error('必须为 JSON 对象');
        } else {
          // Motion curves can be large. Verify JSON syntax without materializing their arrays.
          let first = '';
          await pipeline(await item.open(), async function* (source) {
            for await (const part of source) {
              if (!first) first = part.toString('latin1').trimStart().charAt(0);
              yield part;
            }
          }, verifier.asStream());
          if (first !== '{') throw Error('必须为 JSON 对象');
        }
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
        assets.push({ path: p, mime: 'application/json', width: null, height: null, sizeBytes: item.size, sha256: item.sha256, open: item.open });
      } catch (e) {
        err(p, `资源 JSON 非法：${e instanceof Error ? e.message : String(e)}`, '仅使用合法参数或动作别名，不放敏感信息', p);
      }
    } else {
      if (/https?:\/\//.test(data.toString('utf8'))) {
        warnings.push({ field: 'license', file: p, reason: '授权说明包含外部链接（不会自动下载，仅作文字记录）' });
      }
      assets.push({ path: p, mime: 'text/plain', width: null, height: null, sizeBytes: item.size, sha256: item.sha256, open: item.open });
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
    zipSha256: sha,
  };
}

export async function validateCharacterPackZip(zip: Buffer | string) {
  try {
    const { assets, ...report } = await withArchive(zip, validate);
    return { ...report, assets: assets.map(({ open, ...asset }) => asset) };
  } catch (error) {
    return {
      ok: false, manifest: null, assets: [], warnings: [], zipSha256: undefined,
      errors: [{ field: 'file', reason: error instanceof Error ? error.message : '无效 ZIP', fix: '请重新打包运行资源' }],
    };
  }
}

const CHUNK = 4 * 1024 ** 2;

async function* chunks(asset: ImportedAsset) {
  let batch: Buffer[] = [], size = 0;
  for await (const part of await asset.open()) {
    batch.push(part);
    size += part.length;
    if (size >= CHUNK) {
      yield Buffer.concat(batch);
      batch = [];
      size = 0;
    }
  }
  if (size) yield Buffer.concat(batch);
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

export async function importCharacterPack(input: { tenantId: string; createdBy: string | null; zip: Buffer | string }) {
  let saving = false;
  try {
    return await withArchive(input.zip, async (items, sha) => {
      const v = await validate(items, sha);
      saving = true;
      return savePack(input, v);
    });
  } catch (err) {
    if (saving || err instanceof AppError) throw err;
    throw AppError.validation('无法读取形象包，请检查 ZIP 完整性与格式');
  }
}

async function savePack(input: { tenantId: string; createdBy: string | null }, v: CharacterPackValidationResult) {
  if (!v.ok || !v.manifest) {
    throw new AppError('CHARACTER_PACK_INVALID', '形象包校验失败', {
      details: { errors: v.errors, warnings: v.warnings },
    });
  }
  const manifest = v.manifest;
  const id = newId();
  return withTransaction(async (client) => {
    const dup = await client.query(
      `SELECT * FROM character_packs WHERE tenant_id=$1 AND pack_key=$2 AND version=$3 FOR UPDATE`,
      [input.tenantId, manifest.id, manifest.version],
    );
    if (dup.rows[0]?.deleted_at && dup.rows[0].zip_sha256 === v.zipSha256) {
      await client.query('UPDATE character_packs SET deleted_at=NULL WHERE id=$1', [dup.rows[0].id]);
      return summaryFromRow(dup.rows[0], v.assets.map(a => a.path));
    }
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
        [id, a.path, a.mime, a.width, a.height, a.sizeBytes, a.sha256, a.sizeBytes <= CHUNK ? await buffer(await a.open()) : Buffer.alloc(0)],
      );
      if (a.sizeBytes > CHUNK) {
        let index = 0;
        for await (const part of chunks(a)) {
          await client.query('INSERT INTO character_asset_chunks(pack_id,path,ordinal,content) VALUES ($1,$2,$3,$4)',
            [id, a.path, index++, part]);
        }
      }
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
  const asset = await query<{ mime: string; content: Buffer; size_bytes: string }>(
    `SELECT mime, content, size_bytes FROM character_pack_assets WHERE pack_id=$1 AND path=$2`,
    [packId, path],
  );
  if (!asset.rows[0]) throw new AppError('MEDIA_NOT_FOUND', '形象资源不存在');
  const row = asset.rows[0];
  const size = Number(row.size_bytes);
  if (row.content.length || !size) return row;
  async function* parts() {
    let read = 0;
    for (let index = 0; read < size; index++) {
      const result = await query<{content: Buffer}>(
        'SELECT content FROM character_asset_chunks WHERE pack_id=$1 AND path=$2 AND ordinal=$3',
        [packId, path, index]);
      const data = result.rows[0]?.content;
      if (!data?.length || read + data.length > size) throw Error('形象数据不完整');
      read += data.length;
      yield data;
    }
  }
  return { mime: row.mime, size_bytes: row.size_bytes, content: Readable.from(parts(), { highWaterMark: 1 }) };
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
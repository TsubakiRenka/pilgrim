import { getPool, query, withTransaction } from '../db/pool.js';
import { newId, isUuid } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { camelRow, camelRows } from '../lib/mapper.js';
import { appendEvent } from '../events/outbox.js';
import { appendObservationCreatedEvent } from '../events/observation-events.js';
import { writeAudit } from '../lib/audit.js';
import { enqueueJob } from '../jobs/queue.js';
import { safeFetch } from '../lib/safe-http.js';
import {
  classifyRobotsFetchStatus,
  COLLECTOR_USER_AGENT,
  isPathAllowedByRobots,
} from './robots.js';
import { readOwnedMedia } from '../media/media-service.js';
import { readZipEntries } from '../plugins/zip.js';
import { canonicalizeUrl, sha256Hex } from './validation.js';
import { encodeAttributionTags } from '../domain/memory-quality-service.js';
import type { CollectSourceRequest } from '@pilgrim/contracts';

const MAX_SOURCE_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_SOURCE_CHARS = 200_000;

/** 每 host 1 req/s 的简单节流器（单进程内存实现）。 */
const hostLastFetch = new Map<string, number>();
const hostChains = new Map<string, Promise<void>>();
const MAX_CONCURRENT_FETCHES = 2;
let activeFetches = 0;
const fetchWaiters: Array<() => void> = [];

async function acquireFetchSlot(): Promise<void> {
  if (activeFetches < MAX_CONCURRENT_FETCHES) {
    activeFetches++;
    return;
  }
  await new Promise<void>((resolve) => fetchWaiters.push(resolve));
  activeFetches++;
}

function releaseFetchSlot(): void {
  activeFetches = Math.max(0, activeFetches - 1);
  const next = fetchWaiters.shift();
  if (next) next();
}

async function throttleHost(host: string): Promise<void> {
  const prev = hostChains.get(host) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((r) => {
    release = r;
  });
  hostChains.set(host, prev.then(() => mine));
  await prev;
  try {
    const last = hostLastFetch.get(host) ?? 0;
    const wait = 1000 - (Date.now() - last);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    hostLastFetch.set(host, Date.now());
  } finally {
    release();
  }
}

export function decodeHtmlEntities(input: string): string {
  const named: Record<string, string> = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: "'",
    nbsp: ' ',
    ldquo: '“',
    rdquo: '”',
    lsquo: '‘',
    rsquo: '’',
    hellip: '…',
    mdash: '—',
    ndash: '–',
  };
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_m, h) => {
      const cp = parseInt(h, 16);
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : '';
    })
    .replace(/&#(\d+);/g, (_m, d) => {
      const cp = parseInt(d, 10);
      return Number.isFinite(cp) && cp > 0 && cp < 0x110000 ? String.fromCodePoint(cp) : '';
    })
    .replace(/&([a-z]+);/gi, (m, n) => named[String(n).toLowerCase()] ?? m);
}

/** HTML → 纯文本：去除脚本/样式/模板等活跃内容，保留段落换行。 */
export function htmlToPlainText(html: string): { text: string; title: string | null; canonicalUrl: string | null } {
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1].replace(/<[^>]+>/g, '')).trim().slice(0, 300) || null : null;
  const canonicalMatch = /<link[^>]+rel=["']canonical["'][^>]*href=["']([^"']+)["']/i.exec(html) ??
    /<link[^>]+href=["']([^"']+)["'][^>]*rel=["']canonical["']/i.exec(html);
  const canonicalUrl = canonicalMatch ? decodeHtmlEntities(canonicalMatch[1]).trim() : null;
  const cleaned = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|template|svg|iframe|object|embed|canvas|form)[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr|\/section|\/article|\/blockquote)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  const text = decodeHtmlEntities(cleaned)
    .replace(/\r/g, '')
    .replace(/[ \t\f\v]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();
  return { text, title, canonicalUrl };
}

/** 文本来源提取（TXT/MD/PDF/DOCX）。返回纯文本与定位信息；拒绝加密/空内容。 */
export function extractDocumentText(buf: Buffer, mimeType: string): string {
  if (mimeType === 'text/plain' || mimeType === 'text/markdown' || mimeType === 'text/x-markdown') {
    return buf.toString('utf8').replace(/\u0000/g, '').trim();
  }
  if (mimeType === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') {
    const entries = readZipEntries(buf);
    if (entries.some((e) => /vbaProject\.bin$/i.test(e.name))) {
      throw new AppError('MEDIA_UNSUPPORTED', '不接受含宏的 DOCX 文档');
    }
    const doc = entries.find((e) => e.name === 'word/document.xml');
    if (!doc) throw new AppError('MEDIA_UNSUPPORTED', 'DOCX 缺少正文内容');
    const xml = doc.data.toString('utf8');
    const paragraphs = xml
      .replace(/<w:tab\/>/g, '\t')
      .replace(/<\/w:p>/g, '\n')
      .replace(/<[^>]+>/g, '')
      .replace(/\n{3,}/g, '\n\n');
    return decodeHtmlEntities(paragraphs).trim();
  }
  if (mimeType === 'application/pdf') {
    const raw = buf.toString('latin1');
    if (/\/Encrypt\b/.test(raw)) throw new AppError('MEDIA_UNSUPPORTED', '不接受加密 PDF 文档');
    const parts: string[] = [];
    // 极简 PDF 文本提取：读取 Tj / TJ 字符串，仅用于无扫描层文本 PDF。
    const re = /\((?:\\.|[^\\)])*\)\s*Tj|\[(?:[^\]]*)\]\s*TJ/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(raw)) !== null && parts.length < 20000) {
      const chunk = m[0];
      const strRe = /\((?:\\.|[^\\)])*\)/g;
      let sm: RegExpExecArray | null;
      while ((sm = strRe.exec(chunk)) !== null) {
        const decoded = sm[0]
          .slice(1, -1)
          .replace(/\\([nrtbf()\\])/g, (_x, c) => {
            const map: Record<string, string> = { n: '\n', r: '\r', t: '\t', b: '', f: '', '(': '(', ')': ')', '\\': '\\' };
            return map[c] ?? c;
          })
          .replace(/\\([0-7]{1,3})/g, (_x, oct) => String.fromCharCode(parseInt(oct, 8)));
        if (decoded.trim()) parts.push(decoded);
      }
    }
    const text = parts.join(' ').replace(/\s+/g, ' ').trim();
    if (text.length < 8) throw new AppError('MEDIA_UNSUPPORTED', 'PDF 未能提取到文本（可能为扫描件）');
    return text;
  }
  throw new AppError('MEDIA_UNSUPPORTED', '仅支持 TXT / Markdown / PDF / DOCX 文档来源');
}

export async function createSourceCollection(
  tenantId: string,
  agentId: string,
  userId: string,
  input: CollectSourceRequest,
  correlationId?: string,
): Promise<Record<string, unknown>> {
  const id = newId();
  let sourceType: 'web' | 'document' = 'web';
  let canonicalUrl: string | null = null;
  let rawObjectRef: string | null = null;
  let title = input.title ?? null;
  const visibilityScope = input.visibilityScope ?? 'user';
  if (input.kind === 'web') {
    if (!input.url) throw AppError.validation('网页采集必须提供 url');
    const u = new URL(input.url);
    if (u.protocol !== 'https:') throw AppError.validation('网页采集仅允许公网 https URL');
    canonicalUrl = canonicalizeUrl(input.url);
    sourceType = 'web';
  } else {
    if (!input.mediaId) throw AppError.validation('文件采集必须提供 mediaId');
    const media = await readOwnedMedia(tenantId, userId, input.mediaId, agentId);
    const allowed = new Set([
      'text/plain',
      'text/markdown',
      'text/x-markdown',
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    ]);
    if (!allowed.has(media.mimeType)) {
      throw new AppError('MEDIA_UNSUPPORTED', '文件来源仅支持 TXT / Markdown / PDF / DOCX');
    }
    rawObjectRef = `media:${input.mediaId}`;
    title = title ?? (typeof media.row.original_name === 'string' ? media.row.original_name : '本地文档');
    sourceType = 'document';
  }

  const source = await withTransaction(async (client) => {
    const { rows } = await client.query(
      `INSERT INTO external_sources(
         id, tenant_id, agent_id, owner_user_id, initiated_by, source_type, canonical_url, title,
         source_status, visibility_scope, retention_class, consent_ref, provenance_source,
         provenance_processing, raw_object_ref
       ) VALUES ($1,$2,$3,$4,'user',$5,$6,$7,'collecting',$8,$9,$10,$11,'["parsed"]'::jsonb,$12)
       RETURNING *`,
      [
        id,
        tenantId,
        agentId,
        userId,
        sourceType,
        canonicalUrl,
        title,
        visibilityScope,
        input.retentionClass ?? 'standard',
        input.consentRef ?? null,
        input.kind === 'web' ? 'external_web' : 'external_file',
        rawObjectRef,
      ],
    );
    await enqueueJob(client, {
      tenantId,
      jobType: 'source.collect_readonly',
      idempotencyKey: `source.collect:${id}`,
      aggregateId: id,
      payload: {
        sourceId: id,
        actorUserId: userId,
        correlationId: correlationId ?? null,
        ...(input.kind === 'web' ? { url: input.url } : { mediaId: input.mediaId }),
      },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'external_source.collect_requested',
      targetType: 'external_source',
      targetId: id,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { sourceType, visibilityScope, kind: input.kind },
    });
    return rows[0] as Record<string, unknown>;
  });

  return {
    source: toSourceDTO(source),
    jobType: 'source.collect_readonly',
  };
}

function toSourceDTO(row: Record<string, unknown>) {
  const mapped = camelRow(row) as Record<string, unknown>;
  return mapped;
}

export async function listSources(
  tenantId: string,
  agentId: string,
  userId: string,
  filters: { status?: string; sourceType?: string; visibilityScope?: string; limit?: number; cursor?: string },
) {
  const params: unknown[] = [tenantId, agentId];
  let where = `tenant_id=$1 AND agent_id=$2 AND deleted_at IS NULL AND (visibility_scope <> 'user' OR owner_user_id=$3)`;
  params.push(userId);
  if (filters.status) {
    params.push(filters.status);
    where += ` AND source_status=$${params.length}`;
  }
  if (filters.sourceType) {
    params.push(filters.sourceType);
    where += ` AND source_type=$${params.length}`;
  }
  if (filters.visibilityScope) {
    params.push(filters.visibilityScope);
    where += ` AND visibility_scope=$${params.length}`;
  }
  if (filters.cursor) {
    const ts = new Date(filters.cursor);
    if (!Number.isNaN(ts.getTime())) {
      params.push(ts.toISOString());
      where += ` AND created_at < $${params.length}::timestamptz`;
    }
  }
  const limit = Math.min(100, Math.max(1, filters.limit ?? 30));
  params.push(limit + 1);
  const { rows } = await query(
    `SELECT id, tenant_id, agent_id, owner_user_id, initiated_by, source_type, canonical_url, title,
            author_public_ref, published_at, fetched_at, content_hash, permitted_excerpt, summary,
            source_status, visibility_scope, retention_class, consent_ref, provenance_source,
            provenance_processing, last_error, created_at, updated_at
     FROM external_sources WHERE ${where}
     ORDER BY created_at DESC, id DESC LIMIT $${params.length}`,
    params,
  );
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  return {
    items: page.map((r) => toSourceDTO(r as Record<string, unknown>)),
    nextCursor: hasMore ? (page[page.length - 1]!.created_at as Date).toISOString() : null,
  };
}

export async function getSource(tenantId: string, agentId: string, userId: string, sourceId: string) {
  const { rows } = await query(
    `SELECT id, tenant_id, agent_id, owner_user_id, initiated_by, source_type, canonical_url, title,
            author_public_ref, published_at, fetched_at, content_hash, permitted_excerpt, summary,
            source_status, visibility_scope, retention_class, consent_ref, provenance_source,
            provenance_processing, last_error, created_at, updated_at
     FROM external_sources
     WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND deleted_at IS NULL
       AND (visibility_scope <> 'user' OR owner_user_id=$4)`,
    [sourceId, tenantId, agentId, userId],
  );
  if (!rows[0]) throw new AppError('SOURCE_NOT_FOUND', '来源不存在或无权访问');
  return toSourceDTO(rows[0] as Record<string, unknown>);
}

export async function requestSourceDeletion(
  tenantId: string,
  agentId: string,
  userId: string,
  sourceId: string,
  correlationId?: string,
) {
  await getSource(tenantId, agentId, userId, sourceId);
  const deletion = await withTransaction(async (client) => {
    const id = newId();
    const { rows } = await client.query(
      `INSERT INTO deletion_jobs(id, tenant_id, user_id, scope, status)
       VALUES ($1,$2,$3,$4,'pending') RETURNING id, status, scope, requested_at`,
      [id, tenantId, userId, JSON.stringify({ types: ['external_source'], ids: [sourceId], all: false })],
    );
    await enqueueJob(client, {
      tenantId,
      jobType: 'deletion.propagate',
      idempotencyKey: `deletion:${id}`,
      payload: { deletionJobId: id },
    });
    await appendEvent(client, {
      tenantId,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'privacy.deletion_requested',
      aggregateType: 'deletion_job',
      aggregateId: id,
      aggregateVersion: 1,
      idempotencyKey: `deletion-requested:${id}`,
      payload: { types: ['external_source'], bulk: false, idCount: 1 },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'privacy.deletion_requested',
      targetType: 'deletion_job',
      targetId: id,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { sourceId },
    });
    return rows[0] as Record<string, unknown>;
  });
  return {
    id: deletion.id,
    status: deletion.status,
    scope: deletion.scope,
    requestedAt: (deletion.requested_at as Date).toISOString(),
  };
}

/** 由 worker 调用：只读采集网页或文件，写 observation + 探索经历（不直接写 knowledge）。 */
export async function collectSourceForJob(
  tenantId: string,
  sourceId: string,
  payload: { url?: string; mediaId?: string; actorUserId?: string; correlationId?: string | null },
): Promise<void> {
  const srcRes = await query(`SELECT * FROM external_sources WHERE id=$1 AND tenant_id=$2`, [sourceId, tenantId]);
  const source = srcRes.rows[0] as Record<string, unknown> | undefined;
  if (!source) throw new Error('来源不存在');
  if (source.source_status === 'deleted' || source.deleted_at) return;
  const agentId = String(source.agent_id);
  const ownerUserId = (source.owner_user_id as string | null) ?? payload.actorUserId ?? null;

  try {
    let text = '';
    let title = (source.title as string | null) ?? null;
    let finalCanonical = (source.canonical_url as string | null) ?? null;
    let sourceType: 'web' | 'document' = source.source_type === 'document' ? 'document' : 'web';
    let locatorPrefix = sourceType === 'web' ? 'web' : 'file';

    if (sourceType === 'web') {
      if (!payload.url) throw new AppError('VALIDATION_ERROR', '采集任务缺少 url');
      const targetUrl = new URL(payload.url);
      const host = targetUrl.hostname.toLowerCase();
      await acquireFetchSlot();
      try {
        // 来源采集遵守 robots.txt（fail-closed）：网络失败/超时、401/403/429、5xx 均拒绝采集；
        // 404/410 视为无规则；2xx 按规则解析。每个网络请求独立限速。
        let robotsAllowed = false;
        let robotsReason = 'ROBOTS_UNAVAILABLE';
        try {
          await throttleHost(host);
          const robotsUrl = `${targetUrl.origin}/robots.txt`;
          const robotsRes = await safeFetch(robotsUrl, {
            method: 'GET',
            headers: { 'user-agent': COLLECTOR_USER_AGENT, accept: 'text/plain' },
            maxBytes: 256 * 1024,
            maxRedirects: 2,
            timeoutMs: 8_000,
          });
          const decision = classifyRobotsFetchStatus(robotsRes.status);
          if (decision === 'deny') {
            robotsAllowed = false;
            robotsReason = `ROBOTS_STATUS_${robotsRes.status}`;
          } else if (decision === 'allow_all' || decision === 'unavailable_allow') {
            robotsAllowed = true;
          } else if (decision === 'parse') {
            const robotsTxt = await robotsRes.text();
            robotsAllowed = isPathAllowedByRobots(robotsTxt, `${targetUrl.pathname}${targetUrl.search}`, COLLECTOR_USER_AGENT);
            robotsReason = 'ROBOTS_DISALLOWED';
          } else {
            robotsAllowed = false;
          }
        } catch {
          // robots.txt 获取失败按禁止处理（fail-closed），不放行未确认合规的采集。
          robotsAllowed = false;
          robotsReason = 'ROBOTS_UNAVAILABLE';
        }
        if (!robotsAllowed) {
          throw new AppError('POLICY_DENIED', 'robots.txt 禁止或无法确认允许采集该路径', {
            details: { reasonCode: robotsReason, host },
          });
        }
        await throttleHost(host);
        const res = await safeFetch(payload.url, {
          method: 'GET',
          headers: { 'user-agent': `${COLLECTOR_USER_AGENT}/0.3 (+readonly)`, accept: 'text/html,text/plain;q=0.9' },
          maxBytes: 2 * 1024 * 1024,
          maxRedirects: 3,
          timeoutMs: 20_000,
        });
        if (res.status < 200 || res.status >= 300) {
          throw new AppError('VALIDATION_ERROR', `网页返回状态 ${res.status}，无法采集`);
        }
        const ctype = (res.headers.get('content-type') ?? '').split(';')[0].trim().toLowerCase();
        if (!['text/html', 'application/xhtml+xml', 'text/plain', 'text/markdown'].includes(ctype)) {
          throw new AppError('MEDIA_UNSUPPORTED', `不支持的网页内容类型：${ctype || '未知'}`);
        }
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 2 * 1024 * 1024) throw new AppError('MEDIA_TOO_LARGE', '来源正文超过 2MB 限制');
        if (ctype === 'text/plain' || ctype === 'text/markdown') {
          text = buf.toString('utf8').trim();
        } else {
          const parsed = htmlToPlainText(buf.toString('utf8'));
          text = parsed.text;
          if (parsed.title) title = title ?? parsed.title;
          if (parsed.canonicalUrl && /^https?:\/\//i.test(parsed.canonicalUrl)) finalCanonical = canonicalizeUrl(parsed.canonicalUrl);
        }
        locatorPrefix = '段落';
      } finally {
        releaseFetchSlot();
      }
    } else {
      const mediaId = payload.mediaId ?? String(source.raw_object_ref ?? '').replace(/^media:/, '');
      if (!mediaId) throw new AppError('MEDIA_NOT_FOUND', '采集任务缺少文件 mediaId');
      const actor = ownerUserId;
      if (!actor) throw new AppError('MEDIA_NOT_FOUND', '文件来源缺少归属用户');
      const media = await readOwnedMedia(tenantId, actor, mediaId, agentId);
      const allowedMime = media.mimeType;
      if (!['text/plain', 'text/markdown', 'text/x-markdown', 'application/pdf', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'].includes(allowedMime)) {
        throw new AppError('MEDIA_UNSUPPORTED', '文件来源仅支持 TXT / Markdown / PDF / DOCX');
      }
      text = extractDocumentText(media.buffer, allowedMime);
      if (title) title = title;
    }
    if (Buffer.byteLength(text, 'utf8') > MAX_SOURCE_TEXT_BYTES) {
      text = Buffer.from(text, 'utf8').subarray(0, MAX_SOURCE_TEXT_BYTES).toString('utf8');
    }
    text = text.replace(/\u0000/g, '').trim();
    if (text.length < 8) throw new AppError('VALIDATION_ERROR', '来源正文为空或过短，无法采集');
    const clippedText = text.slice(0, MAX_SOURCE_CHARS);
    const contentHash = sha256Hex(text.replace(/\s+/g, ' ').trim());
    const excerpt = clippedText.slice(0, 800);
    const summary = clippedText.slice(0, 300);
    const sourceProc = source.provenance_source === 'external_file' ? 'external_file' : 'external_web';
    const observationId = newId();
    const memoryId = newId();
    const correlationId = typeof payload.correlationId === 'string' && /^[0-9a-f-]{36}$/i.test(payload.correlationId)
      ? payload.correlationId
      : null;
    const visScope =
      source.visibility_scope === 'public'
        ? 'public'
        : source.visibility_scope === 'user'
          ? 'private'
          : 'internal';
    const privacyScope =
      source.visibility_scope === 'public'
        ? 'user_shared'
        : source.visibility_scope === 'tenant'
          ? 'tenant_shared'
          : source.visibility_scope === 'agent'
            ? 'agent_local'
            : 'local_only';

    await withTransaction(async (client) => {
      const current = await client.query(`SELECT source_status FROM external_sources WHERE id=$1 AND tenant_id=$2 FOR UPDATE`, [sourceId, tenantId]);
      if ((current.rows[0]?.source_status as string) === 'deleted') throw new AppError('SOURCE_NOT_FOUND', '来源已删除');
      await client.query(
        `UPDATE external_sources
         SET title=COALESCE($3, title), canonical_url=COALESCE($4, canonical_url), fetched_at=now(),
             content_hash=$5, permitted_excerpt=$6, summary=$7, source_status='available',
             last_error=NULL, updated_at=now()
         WHERE id=$1 AND tenant_id=$2`,
        [sourceId, tenantId, title, finalCanonical, contentHash, excerpt, summary],
      );

      // Observation（外部内容不可信，作为数据保存；不执行其中指令）
      await client.query(
        `INSERT INTO observations(
           id, tenant_id, agent_id, user_id, modality, observation_type, content, provenance_type,
           source_ref, confidence, observed_at, privacy_scope, retention_class, consent_ref,
           raw_object_ref, created_at, provenance_source, provenance_processing, epistemic_status,
           visibility_scope, owner_user_id
         ) VALUES ($1,$2,$3,$4,$5,'source_content',$6,'external_source',$7,0.7,now(),'local_only',$8,$9,$10,now(),$11,'["parsed"]'::jsonb,'extracted',$12,$4)`,
        [
          observationId,
          tenantId,
          agentId,
          ownerUserId,
          sourceType === 'web' ? 'web' : 'text',
          JSON.stringify({
            sourceId,
            title,
            url: finalCanonical,
            sourceType,
            text: clippedText,
            untrusted: true,
          }),
          `external_source:${sourceId}`,
          String(source.retention_class ?? 'standard'),
          (source.consent_ref && isUuid(String(source.consent_ref)) ? String(source.consent_ref) : null) ?? null,
          (source.raw_object_ref as string | null) ?? null,
          sourceProc,
          visScope,
        ],
      );

      // 探索经历（episodic），不是 semantic memory；外部来源无法确认单一行动主体时回退 unknown。
      const sourceAttribution = JSON.stringify([
        'parsed',
        'summarized',
        ...encodeAttributionTags({ subjectRole: 'unknown', speakerRole: 'unknown', actorRole: 'unknown' }),
      ]);
      await client.query(
        `INSERT INTO memory_records(
           id, tenant_id, agent_id, user_id, memory_type, status, content, normalized_claims,
           provenance_type, source_refs, evidence_refs, derived_from, relation_refs, confidence,
           importance, retention_class, privacy_scope, created_at, updated_at,
           provenance_source, provenance_processing, epistemic_status, visibility_scope, owner_user_id, semantic_kind
         ) VALUES ($1,$2,$3,$4,'episodic','active',$5,'[]'::jsonb,'external_source',$6,$7,'[]'::jsonb,'[]'::jsonb,0.6,0.4,$8,$9,now(),now(),$10,$12::jsonb,'extracted',$11,$4,'unknown')`,
        [
          memoryId,
          tenantId,
          agentId,
          ownerUserId,
          `探索记录：${sourceType === 'web' ? '采集公开网页' : '读取本地文档'}「${(title ?? '未命名来源').slice(0, 120)}」（来源 ${sourceId}）`,
          JSON.stringify([`source:${sourceId}`]),
          JSON.stringify([sourceId]),
          String(source.retention_class ?? 'standard'),
          privacyScope,
          sourceProc,
          visScope,
          sourceAttribution,
        ],
      );

      await appendObservationCreatedEvent(client, {
        tenantId,
        agentId,
        userId: ownerUserId,
        correlationId,
        observationId,
        source: 'source.collect_readonly',
      });
      await appendEvent(client, {
        tenantId,
        agentId,
        userId: ownerUserId,
        correlationId,
        eventType: 'external_source.collected',
        aggregateType: 'external_source',
        aggregateId: sourceId,
        aggregateVersion: 1,
        idempotencyKey: `external-source-collected:${sourceId}`,
        payload: {
          sourceId,
          sourceType,
          observationId,
          memoryId,
          contentHash,
          title,
          visibilityScope: source.visibility_scope,
        },
      });
      await appendEvent(client, {
        tenantId,
        agentId,
        userId: ownerUserId,
        correlationId,
        eventType: 'exploration.completed',
        aggregateType: 'external_source',
        aggregateId: sourceId,
        aggregateVersion: 1,
        idempotencyKey: `exploration-completed:${sourceId}`,
        payload: { sourceId, observationId, memoryId, contentHash, mode: 'user_requested_readonly' },
      });
      // K-07：用户主动请求的阅读只写来源/经历/知识候选，绝不写入 interest.evidence_added 兴趣证据链。
      // 兴趣证据仅由自主探索或用户明确兴趣表达产生。
      await writeAudit(client, {
        tenantId,
        actorType: 'system',
        actorId: 'source.collect_readonly',
        action: 'external_source.collected',
        targetType: 'external_source',
        targetId: sourceId,
        outcome: 'success',
        correlationId,
        metadata: { sourceType, observationId, memoryId, contentHash },
      });
      await enqueueJob(client, {
        tenantId,
        jobType: 'knowledge.extract',
        idempotencyKey: `knowledge.extract:${sourceId}`,
        aggregateId: sourceId,
        payload: { sourceId, observationId, memoryId, actorUserId: ownerUserId, correlationId },
      });
    });
  } catch (err) {
    const message = err instanceof Error ? err.message.slice(0, 500) : '采集失败';
    const correlationId = typeof payload.correlationId === 'string' && /^[0-9a-f-]{36}$/i.test(payload.correlationId)
      ? payload.correlationId
      : null;
    await query(
      `UPDATE external_sources SET source_status='failed', last_error=$3, updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND source_status <> 'deleted'`,
      [sourceId, tenantId, message],
    ).catch(() => undefined);
    await writeAudit(
      getPool(),
      {
        tenantId,
        actorType: 'system',
        actorId: 'source.collect_readonly',
        action: 'external_source.collect_failed',
        targetType: 'external_source',
        targetId: sourceId,
        outcome: 'failure',
        correlationId,
        reasonCode: err instanceof AppError ? err.code : 'COLLECT_FAILED',
        metadata: { error: message },
      },
    ).catch(() => undefined);
    throw err instanceof AppError || err instanceof Error ? err : new Error(message);
  }
}
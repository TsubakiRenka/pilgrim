import { embedText } from '../capabilities/gateway.js';
import { query } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { cosineSimilarity, tokenizeQuery } from './validation.js';

export type KnowledgeVisibilityScope = 'user' | 'agent' | 'tenant' | 'public';

/** A6：向量相似度相关性门槛；低于该值的向量记录不能仅凭“存在”入选。 */
export const MIN_VECTOR_SIMILARITY = 0.35;

export interface KnowledgeVisibilityContext {
  tenantId: string;
  agentId: string;
  userId: string;
  /** 可选的可见域白名单（群聊/私聊等场景由调用方收窄；默认按 user/agent/tenant/public 规则）。 */
  allowedScopes?: KnowledgeVisibilityScope[];
  /** 群组成员等外部受众；MVP 仅 user/agent 私有域，群共享留待 Phase5。 */
  groupId?: string | null;
}

/** 纯函数可见域判定（与 SQL 过滤保持同一口径，单测可直接验证不越权）。 */
export function isKnowledgeVisible(
  item: { tenantId: string; agentId: string; ownerUserId?: string | null; visibilityScope: string },
  ctx: KnowledgeVisibilityContext,
): boolean {
  if (item.tenantId !== ctx.tenantId) return false;
  const scope = item.visibilityScope as KnowledgeVisibilityScope;
  if (ctx.allowedScopes && !ctx.allowedScopes.includes(scope)) return false;
  switch (scope) {
    case 'public':
    case 'tenant':
      return true;
    case 'agent':
      return item.agentId === ctx.agentId;
    case 'user':
      return item.agentId === ctx.agentId && !!item.ownerUserId && item.ownerUserId === ctx.userId;
    default:
      return false;
  }
}

/** candidate 仅在 research / planning / reflection 任务中可作为“候选·未验证”参考；conversation 不命中（K-03）。 */
export function mayUseCandidateStatus(taskType?: string | null): boolean {
  return taskType === 'research' || taskType === 'planning' || taskType === 'reflection';
}

export interface RetrievedKnowledgeItem {
  id: string;
  knowledgeType: string;
  statement: string;
  summary: string | null;
  domainTags: string[];
  epistemicStatus: string;
  confidence: number | null;
  visibilityScope: string;
  evidenceCount: number;
  independentSupportCount: number;
  sourceIds: string[];
  sourceLabels: string[];
  score: number;
  matchMode: 'keyword' | 'hybrid' | 'vector';
}

export interface RetrieveKnowledgeInput {
  tenantId: string;
  agentId: string;
  userId: string;
  query: string;
  taskType?: string | null;
  tokenBudget?: number;
  limit?: number;
  visibilityContext?: Partial<KnowledgeVisibilityContext>;
  /** 测试/调用方可显式指定允许的 embedding 模型与版本，避免混用不同模型向量。 */
  embeddingModel?: string | null;
  embeddingVersion?: string | null;
}

export interface RetrieveKnowledgeResult {
  items: RetrievedKnowledgeItem[];
  usedVector: boolean;
  embeddingModel: string | null;
  warnings: string[];
  totalCandidates: number;
}

/** A6：关键词命中或向量相似度达标才算达到相关性要求；空查询沿用旧行为。 */
export function passesKnowledgeRelevance(
  kw: number,
  vec: number,
  hasKeywordTokens: boolean,
  hasQuery: boolean,
): boolean {
  if (!hasQuery) return true;
  return (hasKeywordTokens && kw > 0) || vec >= MIN_VECTOR_SIMILARITY;
}

/** A6：可信度状态只在达到相关性门槛后参与微调排序。 */
export function credibilityBonus(epistemicStatus: string): number {
  return epistemicStatus === 'supported' || epistemicStatus === 'validated' ? 0.02 : 0;
}
export function credibilityMultiplier(epistemicStatus: string): number {
  return epistemicStatus === 'candidate' ? 0.9 : 1;
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 2.5));
}

/**
 * 第三层知识检索（Phase 4）：
 * 1) 先做租户/Agent/用户可见域与状态过滤（SQL + 纯函数复核）；
 * 2) 关键词全文（中英文简单分词 + ILIKE/包含评分）；
 * 3) 有 embedding 路由时对 query 向量化，仅与同一 model/version 的 knowledge_embeddings 做余弦；
 *    路由缺失/不可用不阻塞，退化为纯关键词检索（K-11）。
 * 4) 合并去重、可选轻量重排、token 预算截断。
 */
export async function retrieveKnowledge(input: RetrieveKnowledgeInput): Promise<RetrieveKnowledgeResult> {
  const warnings: string[] = [];
  const visCtx: KnowledgeVisibilityContext = {
    tenantId: input.tenantId,
    agentId: input.agentId,
    userId: input.userId,
    allowedScopes: input.visibilityContext?.allowedScopes,
    groupId: input.visibilityContext?.groupId ?? null,
  };
  const allowCandidate = mayUseCandidateStatus(input.taskType);
  const statuses = allowCandidate
    ? ['candidate', 'supported', 'validated', 'conflicted']
    : ['supported', 'validated', 'conflicted'];

  const allowedScopes =
    input.visibilityContext?.allowedScopes && input.visibilityContext.allowedScopes.length > 0
      ? input.visibilityContext.allowedScopes
      : null;
  const params: unknown[] = [input.tenantId, input.agentId, input.userId, statuses];
  let scopeParam = '';
  if (allowedScopes) {
    params.push(allowedScopes);
    scopeParam = ` AND {prefix}visibility_scope = ANY($${params.length}::text[])`;
  }
  const sourceScopeCond = scopeParam.replace('{prefix}', 's.');
  let sql = `SELECT k.*,
      (SELECT COUNT(*)::int FROM knowledge_evidence e
         JOIN external_sources s ON s.id=e.external_source_id AND s.tenant_id=e.tenant_id
       WHERE e.knowledge_item_id=k.id AND e.tenant_id=k.tenant_id AND s.deleted_at IS NULL
         AND (s.visibility_scope IN ('public','tenant')
              OR (s.visibility_scope='agent' AND s.agent_id=$2)
              OR (s.visibility_scope='user' AND s.owner_user_id=$3))${sourceScopeCond}) AS evidence_count,
      (SELECT COUNT(DISTINCT COALESCE(e.independence_group, e.id::text))::int
         FROM knowledge_evidence e
         JOIN external_sources s ON s.id=e.external_source_id AND s.tenant_id=e.tenant_id
       WHERE e.knowledge_item_id=k.id AND e.tenant_id=k.tenant_id AND e.evidence_role='supports' AND s.deleted_at IS NULL
         AND (s.visibility_scope IN ('public','tenant')
              OR (s.visibility_scope='agent' AND s.agent_id=$2)
              OR (s.visibility_scope='user' AND s.owner_user_id=$3))${sourceScopeCond}) AS independent_support_count
    FROM knowledge_items k
    WHERE k.tenant_id=$1 AND k.agent_id=$2 AND k.deleted_at IS NULL
      AND k.epistemic_status = ANY($4::text[])
      AND (k.visibility_scope='public' OR k.visibility_scope='tenant'
           OR (k.visibility_scope='agent' AND k.agent_id=$2)
           OR (k.visibility_scope='user' AND k.owner_user_id=$3))`;
  if (allowedScopes) {
    sql += ` AND k.visibility_scope = ANY($${params.length}::text[])`;
  }
  sql += ` ORDER BY k.updated_at DESC LIMIT 400`;
  const { rows } = await query(sql, params);

  const candidates = rows
    .map((r) => r as Record<string, unknown>)
    .filter((r) =>
      isKnowledgeVisible(
        {
          tenantId: String(r.tenant_id),
          agentId: String(r.agent_id),
          ownerUserId: (r.owner_user_id as string | null) ?? null,
          visibilityScope: String(r.visibility_scope),
        },
        visCtx,
      ),
    )
    .map((r) => ({
      id: String(r.id),
      knowledgeType: String(r.knowledge_type),
      statement: String(r.statement),
      summary: (r.summary as string | null) ?? null,
      domainTags: Array.isArray(r.domain_tags) ? (r.domain_tags as unknown[]).filter((x): x is string => typeof x === 'string') : [],
      epistemicStatus: String(r.epistemic_status),
      confidence: r.confidence === null || r.confidence === undefined ? null : Number(r.confidence),
      visibilityScope: String(r.visibility_scope),
      evidenceCount: Number(r.evidence_count ?? 0),
      independentSupportCount: Number(r.independent_support_count ?? 0),
      sourceRefsRaw: Array.isArray(r.evidence_refs) ? (r.evidence_refs as unknown[]).filter((x): x is string => typeof x === 'string') : [],
      rawText: `${r.statement ?? ''} ${r.summary ?? ''} ${Array.isArray(r.domain_tags) ? (r.domain_tags as unknown[]).join(' ') : ''} ${r.subject ?? ''} ${r.predicate ?? ''}`.toLowerCase(),
    }));

  const tokens = tokenizeQuery(input.query ?? '');
  const keywordScores = new Map<string, number>();
  for (const c of candidates) {
    let score = 0;
    for (const t of tokens) {
      if (!t) continue;
      if (c.rawText.includes(t)) {
        score += 1;
      }
    }
    if (tokens.length > 0 && score > 0) score = score / tokens.length;
    keywordScores.set(c.id, score);
  }

  // 向量召回：仅在配置了 embedding 路由时进行；失败退化纯关键词。
  let queryVec: number[] | null = null;
  let queryModel: string | null = input.embeddingModel ?? null;
  let queryVersion: string | null = input.embeddingVersion ?? null;
  let usedVector = false;
  if (candidates.length > 0) {
    try {
      const res = await embedText(
        input.tenantId,
        {
          agentId: input.agentId,
          userId: input.userId,
          source: 'knowledge.retrieve',
        },
        (input.query ?? '').slice(0, 2000) || ' ',
      );
      if (Array.isArray(res.embedding) && res.embedding.length === 1536) {
        queryVec = res.embedding;
        queryModel = queryModel ?? res.model ?? null;
        queryVersion = queryVersion ?? '1';
      } else {
        warnings.push('embedding 维度不匹配，已降级为关键词检索');
      }
    } catch (err) {
      const code = err instanceof AppError ? err.code : '';
      warnings.push(
        ['ROUTE_NOT_CONFIGURED', 'CAPABILITY_NOT_FOUND', 'CONSENT_REQUIRED', 'CONNECTION_DISABLED'].includes(code)
          ? '未配置可用 embedding 路由，仅使用关键词检索'
          : 'embedding 调用失败，已降级为关键词检索',
      );
    }
  }

  const vectorScores = new Map<string, number>();
  if (queryVec && queryModel) {
    const ids = candidates.map((c) => c.id);
    const embRows = await query<{ knowledge_item_id: string; embedding: string; model: string; embedding_version: string }>(
      `SELECT knowledge_item_id, embedding::text AS embedding, model, embedding_version
       FROM knowledge_embeddings
       WHERE tenant_id=$1 AND knowledge_item_id = ANY($2::uuid[]) AND model=$3 AND embedding_version=$4 AND dimension=1536`,
      [input.tenantId, ids, queryModel, queryVersion ?? '1'],
    );
    for (const row of embRows.rows) {
      try {
        const parsed = JSON.parse(row.embedding) as number[];
        if (!Array.isArray(parsed) || parsed.length !== 1536) continue;
        const cos = cosineSimilarity(queryVec, parsed);
        if (cos > 0) {
          vectorScores.set(row.knowledge_item_id, cos);
          usedVector = true;
        }
      } catch {
        // 忽略损坏的向量行，不混用其他模型
      }
    }
  }

  // A6：先判断相关性门槛（关键词命中或向量相似度达标），再按 supported 等可信度状态重排。
  // 固定加分/仅存在向量行不能让无关知识入选。
  const scored = candidates.map((c) => {
    const kw = keywordScores.get(c.id) ?? 0;
    const vec = vectorScores.get(c.id) ?? 0;
    let relevance = 0;
    let matchMode: RetrievedKnowledgeItem['matchMode'] = 'keyword';
    if (vec > 0 && kw > 0) {
      relevance = kw * 0.55 + vec * 0.45;
      matchMode = 'hybrid';
    } else if (vec >= MIN_VECTOR_SIMILARITY) {
      relevance = vec;
      matchMode = 'vector';
    } else {
      relevance = kw;
    }
    const hasQuery = tokens.length > 0 || !!queryVec;
    const relevant = passesKnowledgeRelevance(kw, vec, tokens.length > 0, hasQuery);
    let score = relevance;
    // 仅在达到相关性要求后，supported/validated 才略微靠前；conflicted 不加权，候选轻微降权。
    score = (score + credibilityBonus(c.epistemicStatus)) * credibilityMultiplier(c.epistemicStatus);
    return { c, relevance, score, matchMode, relevant };
  });

  const filtered = scored.filter((s) => s.relevant);
  filtered.sort((a, b) => b.score - a.score || (b.c.confidence ?? 0) - (a.c.confidence ?? 0));

  const limit = Math.min(20, Math.max(1, input.limit ?? 6));
  const budget = Math.max(64, input.tokenBudget ?? 800);
  const picked: RetrievedKnowledgeItem[] = [];
  let used = 0;
  for (const s of filtered) {
    if (picked.length >= limit) break;
    const sources = await resolveSources(input.tenantId, s.c.id, visCtx);
    const item: RetrievedKnowledgeItem = {
      id: s.c.id,
      knowledgeType: s.c.knowledgeType,
      statement: s.c.statement,
      summary: s.c.summary,
      domainTags: s.c.domainTags,
      epistemicStatus: s.c.epistemicStatus,
      confidence: s.c.confidence,
      visibilityScope: s.c.visibilityScope,
      evidenceCount: s.c.evidenceCount,
      independentSupportCount: s.c.independentSupportCount,
      sourceIds: sources.ids,
      sourceLabels: sources.labels,
      score: Number(s.score.toFixed(4)),
      matchMode: s.matchMode,
    };
    const cost = estimateTokens(item.statement) + estimateTokens(item.summary ?? '') + 12;
    if (used + cost > budget && picked.length > 0) break;
    picked.push(item);
    used += cost;
  }

  return {
    items: picked,
    usedVector,
    embeddingModel: usedVector ? queryModel : null,
    warnings,
    totalCandidates: candidates.length,
  };
}

async function resolveSources(
  tenantId: string,
  knowledgeItemId: string,
  visCtx: KnowledgeVisibilityContext,
): Promise<{ ids: string[]; labels: string[] }> {
  const params: unknown[] = [tenantId, knowledgeItemId, visCtx.agentId, visCtx.userId];
  let allowedCond = '';
  if (visCtx.allowedScopes && visCtx.allowedScopes.length > 0) {
    params.push(visCtx.allowedScopes);
    allowedCond = ` AND s.visibility_scope = ANY($${params.length}::text[])`;
  }
  const { rows } = await query<{ external_source_id: string; title: string | null; canonical_url: string | null; source_type: string }>(
    `SELECT DISTINCT s.id AS external_source_id, s.title, s.canonical_url, s.source_type
     FROM knowledge_evidence e JOIN external_sources s ON s.id=e.external_source_id
     WHERE e.tenant_id=$1 AND e.knowledge_item_id=$2 AND s.deleted_at IS NULL AND s.source_status <> 'deleted'
       AND (s.visibility_scope IN ('public','tenant')
            OR (s.visibility_scope='agent' AND s.agent_id=$3)
            OR (s.visibility_scope='user' AND s.owner_user_id=$4))${allowedCond}
     LIMIT 4`,
    params,
  );
  return {
    ids: rows.map((r) => r.external_source_id),
    labels: rows.map((r) => formatSourceLabel(r)),
  };
}

function formatSourceLabel(s: { title: string | null; canonical_url: string | null; source_type: string }): string {
  if (s.title) return `${s.title.slice(0, 60)}${s.canonical_url ? ` (${hostOf(s.canonical_url)})` : ''}`;
  if (s.canonical_url) return hostOf(s.canonical_url);
  return s.source_type === 'document' ? '本地文档' : '外部来源';
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url.slice(0, 40);
  }
}
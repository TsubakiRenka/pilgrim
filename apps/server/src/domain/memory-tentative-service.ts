/**
 * FIX-053：候选记忆的受限情境使用。
 * - 只在私聊受众、当前用户关键词命中时最多读取 2 条候选；
 * - 返回值必须由调用方以“未确认候选，不得当作事实/关系依据”显式标注；
 * - 绝不把候选混入已确认记忆卡，也不在群聊/跨可见域使用。
 */
import { query } from '../db/pool.js';
import type { ContextAudience } from '../context/types.js';
import { renderFirstPersonMemory, semanticKindLabel } from './memory-quality-service.js';

export interface TentativeMemoryItem {
  id: string;
  content: string;
  firstPersonText: string;
  semanticKind: string;
  semanticKindLabel: string;
  confidence: number;
  status: 'candidate';
  uncertainty: 'unconfirmed';
}

function queryTokens(text: string): string[] {
  const raw = String(text ?? '');
  const parts = raw.match(/[\u4e00-\u9fff]{2,}|[A-Za-z0-9_]{3,}/g) ?? [];
  const stop = new Set(['我们', '你们', '他们', '这个', '那个', '什么', '怎么', '可以', '一下', '今天', '明天', '昨天', '就是', '不是', '没有', '还是', '然后', '觉得', '知道']);
  return Array.from(new Set(parts.filter((p) => !stop.has(p)).slice(0, 5)));
}

export async function loadTentativeMemoriesForContext(params: {
  tenantId: string;
  agentId: string;
  userId: string;
  queryText?: string | null;
  audience?: ContextAudience;
  limit?: number;
}): Promise<TentativeMemoryItem[]> {
  const audience = params.audience ?? { scope: 'private' };
  if (audience.scope !== 'private') return [];
  const tokens = queryTokens(params.queryText ?? '');
  if (tokens.length === 0) return [];
  const limit = Math.min(2, Math.max(1, params.limit ?? 2));
  const escaped = tokens.map((t) => `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
  const topicSql = escaped.map((_, i) => `content ILIKE $${4 + i} ESCAPE '\\'`).join(' OR ');
  const res = await query<{
    id: string; content: string; status: string; semantic_kind: string | null; provenance_type: string | null; confidence: string | number | null;
  }>(
    `SELECT id, content, status, semantic_kind, provenance_type, confidence
     FROM memory_records
     WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
       AND deleted_at IS NULL AND status='candidate' AND clarity <> 'forgotten'
       AND COALESCE(visibility_scope,'private')='private'
       AND (owner_user_id=$3 OR owner_user_id IS NULL)
       -- 反馈说明生成的候选（message_feedback:）属于用户私下反馈草稿，不进入对话上下文（M13 既有不变量）。
       AND NOT EXISTS (
         SELECT 1 FROM jsonb_array_elements_text(COALESCE(source_refs, '[]'::jsonb)) sr
         WHERE sr LIKE 'message_feedback:%'
       )
       AND (${topicSql})
     ORDER BY importance DESC, updated_at DESC, id LIMIT ${limit}`,
    [params.tenantId, params.agentId, params.userId, ...escaped],
  );
  return res.rows.filter((r) => r.status === 'candidate').map((r) => ({
    id: r.id,
    content: r.content,
    firstPersonText: renderFirstPersonMemory({
      content: r.content,
      semanticKind: r.semantic_kind,
      status: 'candidate',
      provenanceType: r.provenance_type,
    }),
    semanticKind: String(r.semantic_kind ?? 'unknown'),
    semanticKindLabel: semanticKindLabel(r.semantic_kind),
    confidence: Number(r.confidence ?? 0.4),
    status: 'candidate' as const,
    uncertainty: 'unconfirmed' as const,
  }));
}

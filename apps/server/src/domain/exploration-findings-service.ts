import { query } from '../db/pool.js';

export type FindingClassification =
  | 'question'
  | 'unverified_claim'
  | 'supporting_evidence'
  | 'conflicting_evidence'
  | 'verified_fact';

export interface ExplorationFinding {
  id: string;
  knowledgeId: string | null;
  questionId: string | null;
  classification: FindingClassification;
  statement: string;
  epistemicStatus: string;
  confidence: number | null;
  limitations: unknown[];
  evidence: Array<{
    evidenceId: string;
    role: 'supports' | 'refutes' | 'qualifies' | 'context';
    sourceId: string;
    sourceTitle: string | null;
    sourceUrl: string | null;
    excerpt: string | null;
  }>;
  evidenceCounts: { supports: number; refutes: number; qualifies: number; context: number };
  sourceRefs: string[];
  createdAt: string;
  updatedAt: string;
}

function classify(status: string, counts: { supports: number; refutes: number; qualifies: number; context: number }): FindingClassification {
  if (status === 'validated') return 'verified_fact';
  if (status === 'conflicted' || counts.refutes > 0) return 'conflicting_evidence';
  if (status === 'supported' && counts.supports > 0) return 'supporting_evidence';
  return 'unverified_claim';
}

/**
 * 探索结果只读分类：
 * - 未解决问题保持 question；
 * - 未验证候选保持 unverified_claim，绝不升级为已确认事实；
 * - 正/反/限定证据分列并保留来源引用；只有 validated 才是 verified_fact。
 */
export async function listExplorationFindings(
  tenantId: string,
  agentId: string,
  userId: string,
  opts: { topic?: string | null; limit?: number } = {},
) {
  const limit = Math.max(1, Math.min(100, Number(opts.limit ?? 50)));
  const topic = (opts.topic ?? '').trim().toLowerCase();
  const [questionsRes, knowledgeRes] = await Promise.all([
    query(
      `SELECT id, question, state, reason_code, conclusion, missing_evidence, remaining_questions,
              rounds_used, max_rounds, created_at, updated_at
       FROM research_questions
       WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
         AND state IN ('open','researching','answered','conflicted','insufficient','stale')
       ORDER BY updated_at DESC LIMIT 100`,
      [tenantId, agentId, userId],
    ),
    query(
      `SELECT k.id, k.knowledge_type, k.statement, k.summary, k.epistemic_status, k.confidence,
              k.limitations, k.domain_tags, k.evidence_refs, k.created_at, k.updated_at,
              COALESCE(ev.supports,0)::int AS supports, COALESCE(ev.refutes,0)::int AS refutes,
              COALESCE(ev.qualifies,0)::int AS qualifies, COALESCE(ev.context,0)::int AS context
       FROM knowledge_items k
       LEFT JOIN (
         SELECT knowledge_item_id,
           count(*) FILTER (WHERE evidence_role='supports') AS supports,
           count(*) FILTER (WHERE evidence_role='refutes') AS refutes,
           count(*) FILTER (WHERE evidence_role='qualifies') AS qualifies,
           count(*) FILTER (WHERE evidence_role='context') AS context
         FROM knowledge_evidence WHERE tenant_id=$1 GROUP BY knowledge_item_id
       ) ev ON ev.knowledge_item_id=k.id
       WHERE k.tenant_id=$1 AND k.agent_id=$2 AND k.owner_user_id=$3 AND k.deleted_at IS NULL
         AND k.epistemic_status <> 'retracted'
       ORDER BY k.updated_at DESC LIMIT 200`,
      [tenantId, agentId, userId],
    ),
  ]);

  const findings: ExplorationFinding[] = [];
  const unanswered: Array<Record<string, unknown>> = [];
  for (const r of questionsRes.rows) {
    const qText = String(r.question ?? '');
    if (topic && !qText.toLowerCase().includes(topic)) continue;
    if (['open', 'researching', 'insufficient', 'stale'].includes(String(r.state))) {
      // 未解决问题保持 question 分类；不伪造结论。
      unanswered.push({
        questionId: String(r.id),
        question: qText,
        state: String(r.state),
        reasonCode: r.reason_code ? String(r.reason_code) : null,
        missingEvidence: r.missing_evidence ? String(r.missing_evidence) : null,
        remainingQuestions: Array.isArray(r.remaining_questions) ? r.remaining_questions : [],
        roundsUsed: Number(r.rounds_used ?? 0),
        maxRounds: Number(r.max_rounds ?? 0),
        createdAt: new Date(String(r.created_at)).toISOString(),
        updatedAt: new Date(String(r.updated_at)).toISOString(),
      });
      findings.push({
        id: `question:${r.id}`,
        knowledgeId: null,
        questionId: String(r.id),
        classification: 'question',
        statement: qText,
        epistemicStatus: String(r.state),
        confidence: null,
        limitations: r.missing_evidence ? [String(r.missing_evidence)] : [],
        evidence: [],
        evidenceCounts: { supports: 0, refutes: 0, qualifies: 0, context: 0 },
        sourceRefs: [],
        createdAt: new Date(String(r.created_at)).toISOString(),
        updatedAt: new Date(String(r.updated_at)).toISOString(),
      });
    } else if (String(r.state) === 'conflicted' || String(r.state) === 'answered') {
      const qKey = `${String(r.id)}`;
      findings.push({
        id: `research:${qKey}`,
        knowledgeId: null,
        questionId: qKey,
        classification: String(r.state) === 'conflicted' ? 'conflicting_evidence' : 'supporting_evidence',
        statement: r.conclusion ? String(r.conclusion) : qText,
        epistemicStatus: String(r.state),
        confidence: null,
        limitations: r.missing_evidence ? [String(r.missing_evidence)] : [],
        evidence: [],
        evidenceCounts: { supports: 0, refutes: 0, qualifies: 0, context: 0 },
        sourceRefs: [],
        createdAt: new Date(String(r.created_at)).toISOString(),
        updatedAt: new Date(String(r.updated_at)).toISOString(),
      });
    }
  }

  // 批量加载知识证据和来源，避免 N+1；再按 topic 过滤。
  const knowledgeRows = knowledgeRes.rows.filter((r) => {
    if (!topic) return true;
    const tags = Array.isArray(r.domain_tags) ? r.domain_tags.map((t) => String(t).toLowerCase()) : [];
    const text = `${String(r.statement ?? '')} ${String(r.summary ?? '')}`.toLowerCase();
    return tags.includes(topic) || text.includes(topic);
  }).slice(0, limit);
  const ids = knowledgeRows.map((r) => String(r.id));
  const evidenceMap = new Map<string, ExplorationFinding['evidence']>();
  if (ids.length > 0) {
    const evRes = await query(
      `SELECT ke.id, ke.knowledge_item_id, ke.evidence_role, ke.external_source_id, ke.excerpt_ref,
              s.title, s.canonical_url
       FROM knowledge_evidence ke
       JOIN external_sources s ON s.id=ke.external_source_id AND s.tenant_id=ke.tenant_id
       WHERE ke.tenant_id=$1 AND ke.knowledge_item_id = ANY($2::uuid[])
       ORDER BY ke.created_at ASC LIMIT 1000`,
      [tenantId, ids],
    );
    for (const e of evRes.rows) {
      const kid = String(e.knowledge_item_id);
      const list = evidenceMap.get(kid) ?? [];
      list.push({
        evidenceId: String(e.id),
        role: String(e.evidence_role) as 'supports' | 'refutes' | 'qualifies' | 'context',
        sourceId: String(e.external_source_id),
        sourceTitle: e.title ? String(e.title) : null,
        sourceUrl: e.canonical_url ? String(e.canonical_url) : null,
        excerpt: e.excerpt_ref ? String(e.excerpt_ref) : null,
      });
      evidenceMap.set(kid, list);
    }
  }

  for (const r of knowledgeRows) {
    const counts = {
      supports: Number(r.supports ?? 0),
      refutes: Number(r.refutes ?? 0),
      qualifies: Number(r.qualifies ?? 0),
      context: Number(r.context ?? 0),
    };
    const evidence = evidenceMap.get(String(r.id)) ?? [];
    const refs = Array.from(new Set([
      ...evidence.map((e) => `external_source:${e.sourceId}`),
      ...(Array.isArray(r.evidence_refs) ? r.evidence_refs.map(String) : []),
    ]));
    findings.push({
      id: `knowledge:${r.id}`,
      knowledgeId: String(r.id),
      questionId: null,
      classification: classify(String(r.epistemic_status), counts),
      statement: String(r.statement),
      epistemicStatus: String(r.epistemic_status),
      confidence: r.confidence === null || r.confidence === undefined ? null : Number(r.confidence),
      limitations: Array.isArray(r.limitations) ? r.limitations : [],
      evidence,
      evidenceCounts: counts,
      sourceRefs: refs,
      createdAt: new Date(String(r.created_at)).toISOString(),
      updatedAt: new Date(String(r.updated_at)).toISOString(),
    });
  }

  const summary = {
    total: findings.length,
    questions: findings.filter((f) => f.classification === 'question').length,
    unverifiedClaims: findings.filter((f) => f.classification === 'unverified_claim').length,
    supportingEvidence: findings.filter((f) => f.classification === 'supporting_evidence').length,
    conflictingEvidence: findings.filter((f) => f.classification === 'conflicting_evidence').length,
    verifiedFacts: findings.filter((f) => f.classification === 'verified_fact').length,
    unansweredQuestionCount: unanswered.length,
  };
  return { items: findings, summary, unansweredQuestions: unanswered };
}
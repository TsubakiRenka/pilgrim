import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { buildFeedbackMemory } from '../../src/domain/message-feedback-service.js';
import {
  contextQueryTokens,
  memoryRelevance,
  selectContextMemoryRows,
} from '../../src/domain/memory-card-service.js';
import {
  MIN_VECTOR_SIMILARITY,
  credibilityBonus,
  credibilityMultiplier,
  passesKnowledgeRelevance,
} from '../../src/knowledge/retrieval-service.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const src = (rel: string) => readFileSync(join(root, 'apps/server/src', rel), 'utf8');

describe('A4 反馈摘要忠实保留原始信号', () => {
  const messageId = '11111111-1111-4111-8111-111111111111';
  for (const signal of ['positive', 'negative', 'correction', 'preference'] as const) {
    it(`${signal} 有备注时包含补充说明`, () => {
      const out = buildFeedbackMemory(signal, messageId, '请以后先确认时间');
      expect(out.content).toContain('请以后先确认时间');
      expect(out.content).toContain('补充');
    });
    it(`${signal} 无备注时仍能按原信号生成完整句子`, () => {
      const out = buildFeedbackMemory(signal, messageId, null);
      expect(out.content.endsWith('。')).toBe(true);
      expect(out.content).not.toContain('undefined');
      expect(out.content).not.toContain('补充');
    });
  }

  it('负面反馈无论有无备注都不得写成“表示认可”', () => {
    expect(buildFeedbackMemory('negative', messageId, null).content).not.toContain('表示认可');
    expect(buildFeedbackMemory('negative', messageId, '说得不对').content).not.toContain('表示认可');
    expect(buildFeedbackMemory('negative', messageId, null).memoryType).toBe('procedural');
  });

  it('纠正反馈明确表达纠正语义，偏好/认可走偏好类型', () => {
    expect(buildFeedbackMemory('correction', messageId, null).content).toContain('纠正');
    expect(buildFeedbackMemory('correction', messageId, null).memoryType).toBe('procedural');
    expect(buildFeedbackMemory('preference', messageId, null).content).toContain('偏好');
    expect(buildFeedbackMemory('preference', messageId, null).memoryType).toBe('preference');
    expect(buildFeedbackMemory('positive', messageId, null).content).toContain('认可');
  });
});

describe('A6 记忆主题匹配不被固定前 16 条高权重挤出', () => {
  const row = (id: string, content: string, importance: number, pinned = false, updated = '2026-01-01T00:00:00Z') => ({
    id,
    content,
    importance,
    pinned,
    updated_at: updated,
  });

  it('16 条高权重无关记忆之后，第 17 条低权重的“蓝色背带的相机”仍能命中', () => {
    const high = Array.from({ length: 16 }, (_, i) => row(`h${i}`, `色卡编号 ${i} 的颜色样本`, 0.95));
    const target = row('target', '用户有一台蓝色背带的相机', 0.1);
    const selected = selectContextMemoryRows([], [...high, target], '蓝色背带的相机', 16);
    // M15.1 C1：查询有命中时仅保留置顶与直接相关项，不再用无关高权重记忆填满预算。
    expect(selected.length).toBe(1);
    expect(selected.map((x) => x.id)).toContain('target');
    expect(selected[0]?.id).toBe('target');
  });

  it('置顶记忆优先、去重且不重复占位', () => {
    const pinned = row('p1', '置顶的生日', 0.2, true);
    const rows = [pinned, row('p2', '置顶的生日', 0.2, true), row('x', '喜欢晨光', 0.8)];
    const selected = selectContextMemoryRows([pinned], rows, '生日', 2);
    expect(selected.map((x) => x.id)).toEqual(['p1', 'p2']);
  });

  it('空闲查询无主题命中时回退高权重池', () => {
    const rows = [row('a', '普通记忆 A', 0.4), row('b', '普通记忆 B', 0.9)];
    const selected = selectContextMemoryRows([], rows, '', 2);
    expect(selected.map((x) => x.id).sort()).toEqual(['a', 'b']);
  });

  it('相关度函数能区分主题命中与无关文本', () => {
    const tokens = contextQueryTokens('蓝色背带的相机');
    expect(memoryRelevance('蓝色背带的相机', '蓝色背带的相机', tokens)).toBeGreaterThan(0.5);
    expect(memoryRelevance('色卡编号 1 的颜色样本', '蓝色背带的相机', tokens)).toBe(0);
  });
});

describe('A6 知识检索先过相关性门槛再做可信度重排', () => {
  it('仅有 aperture 资料时：aperture 命中，volcanology 零命中', () => {
    expect(passesKnowledgeRelevance(1, 0, true, true)).toBe(true);
    expect(passesKnowledgeRelevance(0, 0, true, true)).toBe(false);
  });

  it('向量记录存在不等于相关：低于阈值不得仅凭向量行入选', () => {
    expect(MIN_VECTOR_SIMILARITY).toBeGreaterThan(0.2);
    expect(passesKnowledgeRelevance(0, MIN_VECTOR_SIMILARITY - 0.01, true, true)).toBe(false);
    expect(passesKnowledgeRelevance(0, MIN_VECTOR_SIMILARITY, true, true)).toBe(true);
    expect(passesKnowledgeRelevance(0, 0, true, false)).toBe(true);
  });

  it('可信度只作为相关性达标后的微调，不能把 0 相关度变成入选理由', () => {
    const relevance = passesKnowledgeRelevance(0, 0, true, true);
    const boosted = 0 + credibilityBonus('supported');
    expect(relevance).toBe(false);
    expect(boosted).toBeGreaterThan(0);
    expect(credibilityBonus('conflicted')).toBe(0);
    expect(credibilityMultiplier('candidate')).toBeLessThan(credibilityMultiplier('supported'));
  });
});

describe('A1–A7 关键缺口回归断言（源码级）', () => {
  it('A2 关系迁移查询与事件/审计统一使用 status 字段', () => {
    const code = src('domain/goal-relationship-service.ts');
    expect(code).toContain('SELECT status, version FROM relationship_states');
    expect(code).not.toContain('SELECT state, version FROM relationship_states');
    expect(code).toContain('fromStatus');
    expect(code).toContain('toStatus');
    expect(code).toContain('payload: { fromStatus, toStatus: p.toState }');
  });

  it('A1 审批事务内保持 ProposalRow snake_case，仅在响应边界转驼峰', () => {
    const code = src('domain/proposal-service.ts');
    expect(code).toContain('export interface ProposalRow');
    expect(code).toContain('proposal.proposed_patch');
    expect(code).toContain('proposal.target_type');
    expect(code).toContain('proposal.expected_target_version');
    expect(code).not.toContain('const proposal = camelRow(cur.rows[0])');
  });

  it('A7 终态失败结果可按同键重放并保留原 result.id', () => {
    const code = src('actions/gateway.ts');
    expect(code).toContain("['succeeded', 'failed', 'timed_out'].includes(action.state)");
    expect(code).toContain('existing.rows[0].action_request_id !== actionId');
    expect(code).toContain('savedPayload');
    expect(code).toContain('idempotentReplay: true');
  });

  it('A3 世界抽取提案携带 entryId/statement/sourceRefs/expectedVersion', () => {
    const auto = src('autonomy/autonomy-service.ts');
    expect(auto).toContain("mode: 'single_entry'");
    expect(auto).toContain('entryId,');
    expect(auto).toContain('sourceRefs,');
    expect(auto).toContain('expectedVersion,');
    expect(auto).toContain('expectedTargetVersion: expectedVersion');
    const proposal = src('domain/proposal-service.ts');
    expect(proposal).toContain("SET status='dismissed'");
    expect(proposal).toContain("SET status='confirmed'");
    expect(proposal).toContain('旧格式世界状态提案缺少可可靠映射的候选条目');
  });

  it('A5 路由/渠道显式传 triggerMessageId，构建器按该 ID 截止历史并重建附件', () => {
    expect(src('http/routes-chat.ts')).toContain('triggerMessageId: String(userMessage.id)');
    expect(src('channels/channel-service.ts')).toContain('triggerMessageId: messageId');
    const builder = src('context/builder.ts');
    expect(builder).toContain('getMessageForContext');
    expect(builder).toContain('trigger ? { createdAt: trigger.createdAt, id: trigger.id } : null');
    expect(builder).toContain('observationRefs');
    expect(builder).toContain('triggerMediaIds');
    const chat = src('domain/chat-service.ts');
    expect(chat).toContain('export async function getMessageForContext');
    expect(chat).toContain('(m.created_at, m.id) < ($${n}::timestamptz, $${n + 1}::uuid)');
    expect(src('jobs/handlers.ts') + src('jobs/memory-extract-handler.ts')).toContain('visibilityScope: derivedVis');
  });

  it('A6 记忆上下文先排除删除/遗忘/不可见并做主题合并', () => {
    const code = src('domain/memory-card-service.ts');
    expect(code).toContain('clarity <>');
    expect(code).toContain("visibility_scope='private'");
    expect(code).toContain('selectContextMemoryRows');
    expect(code).toContain('topicSqlParts');
    const retrieval = src('knowledge/retrieval-service.ts');
    expect(retrieval).toContain('passesKnowledgeRelevance');
    expect(retrieval).toContain('credibilityBonus');
  });
  it('A6 记忆卡为空时的 searchMemories 回退同样排除遗忘/非私有/非本人归属', () => {
    const code = src('domain/memory-service.ts');
    const keywordFn = code.slice(
      code.indexOf('export async function searchMemories('),
      code.indexOf('export async function searchMemoriesByVector('),
    );
    expect(keywordFn).toContain("clarity <> 'forgotten'");
    expect(keywordFn).toContain("visibility_scope='private'");
    expect(keywordFn).toContain('owner_user_id=$3 OR owner_user_id IS NULL OR owner_user_id=user_id');
    const vectorFn = code.slice(code.indexOf('export async function searchMemoriesByVector('));
    expect(vectorFn).toContain("m.clarity <> 'forgotten'");
    expect(vectorFn).toContain("m.visibility_scope='private'");
    expect(vectorFn).toContain('m.owner_user_id=$3 OR m.owner_user_id IS NULL OR m.owner_user_id=m.user_id');
  });
});
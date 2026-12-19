import { describe, it, expect, vi, beforeEach } from 'vitest';

const q = vi.fn();
const txQuery = vi.fn();
vi.mock('../../src/db/pool.js', () => ({
  query: (...args: unknown[]) => q(...args),
  getPool: () => ({ query: vi.fn() }),
  withTransaction: async (fn: (client: unknown) => Promise<unknown>) => fn({ query: txQuery }),
}));
const embedText = vi.fn();
const enqueueJob = vi.fn();
vi.mock('../../src/capabilities/gateway.js', () => ({
  completeChat: vi.fn(),
  embedText: (...args: unknown[]) => embedText(...args),
}));
vi.mock('../../src/events/outbox.js', () => ({ appendEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../src/lib/audit.js', () => ({ writeAudit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('../../src/jobs/queue.js', () => ({ enqueueJob: (...args: unknown[]) => enqueueJob(...args) }));
vi.mock('../../src/config.js', () => ({ getConfig: () => ({}) }));

import { embedKnowledgeForJob, performKnowledgeAction } from '../../src/knowledge/knowledge-service.js';

const ITEM = {
  id: '11111111-1111-4111-8111-111111111111',
  tenant_id: '22222222-2222-4222-8222-222222222222',
  agent_id: '33333333-3333-4333-8333-333333333333',
  owner_user_id: '44444444-4444-4444-8444-444444444444',
  visibility_scope: 'user',
  epistemic_status: 'supported',
  statement: '摄影构图三分法',
  summary: '',
  domain_tags: [],
  version: 1,
};

describe('主干 P1：knowledge.embed 任务级行为', () => {
  beforeEach(() => {
    q.mockReset();
    txQuery.mockReset();
    embedText.mockReset();
    enqueueJob.mockReset();
    txQuery.mockResolvedValue({ rows: [{ id: 'emb-1' }] });
  });

  it('旧任务 payload 缺少 agentId 时从 knowledge_items.agent_id 回退并正常刷新 embedding', async () => {
    q.mockResolvedValueOnce({ rows: [ITEM] });
    embedText.mockResolvedValueOnce({ embedding: Array(1536).fill(0.01), model: 'fake-embed', meta: { connectionId: 'c1' } });
    const res = await embedKnowledgeForJob(ITEM.tenant_id, {
      itemIds: [ITEM.id],
      actorUserId: ITEM.owner_user_id,
      correlationId: null,
    });
    expect(res.embedded).toBe(1);
    expect(res.skipped).toBe(false);
    expect(embedText).toHaveBeenCalledTimes(1);
    expect(txQuery).toHaveBeenCalledTimes(1);
    // SQL 允许 agentId 缺省（$3::uuid IS NULL）并用 owner 参数限制 user 私有域。
    const [sql, params] = q.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('$3::uuid IS NULL OR k.agent_id=$3::uuid');
    expect(sql).toContain("k.visibility_scope='user' AND k.owner_user_id=$4::uuid");
    expect(params[2]).toBeNull();
    expect(params[3]).toBe(ITEM.owner_user_id);
  });

  it('user 私有知识项对非 owner 仍不可加载（ACL 查询返回空则跳过）', async () => {
    q.mockResolvedValueOnce({ rows: [] });
    const res = await embedKnowledgeForJob(ITEM.tenant_id, {
      itemIds: [ITEM.id],
      actorUserId: '55555555-5555-4555-8555-555555555555',
      correlationId: null,
    });
    expect(res.embedded).toBe(0);
    expect(embedText).not.toHaveBeenCalled();
  });

  it('显式传 agentId 时按 agent 过滤', async () => {
    q.mockResolvedValueOnce({ rows: [ITEM] });
    embedText.mockResolvedValueOnce({ embedding: Array(1536).fill(0.02), model: 'fake-embed', meta: {} });
    const res = await embedKnowledgeForJob(ITEM.tenant_id, {
      itemIds: [ITEM.id],
      agentId: ITEM.agent_id,
      actorUserId: ITEM.owner_user_id,
    });
    expect(res.embedded).toBe(1);
    const [, params] = q.mock.calls[0] as [string, unknown[]];
    expect(params[2]).toBe(ITEM.agent_id);
  });

  it('performKnowledgeAction(revalidate) 证据查询带来源 ACL，且入队 payload 带 agentId', async () => {
    txQuery
      .mockResolvedValueOnce({ rows: [{ ...ITEM, epistemic_status: 'supported', evidence_refs: ['e1'] }] })
      .mockResolvedValueOnce({ rows: [{ evidence_role: 'supports', independence_group: 'g1', excerpt_hash: 'h1' }] })
      .mockResolvedValueOnce({ rows: [{ ...ITEM, epistemic_status: 'supported', version: 2 }] });
    const res = await performKnowledgeAction(
      ITEM.tenant_id,
      ITEM.agent_id,
      ITEM.owner_user_id,
      ITEM.id,
      { action: 'revalidate', expectedVersion: 1 },
      null,
      'owner',
    );
    expect((res.item as { version: number }).version).toBe(2);
    const evCall = txQuery.mock.calls[1] as [string, unknown[]];
    expect(evCall[0]).toContain("s.visibility_scope='user' AND s.owner_user_id=$4::uuid");
    expect(evCall[1]).toEqual([ITEM.tenant_id, ITEM.id, ITEM.agent_id, ITEM.owner_user_id]);
    expect(enqueueJob).toHaveBeenCalledTimes(1);
    const jobArg = enqueueJob.mock.calls[0][1] as { jobType: string; payload: { agentId?: string; itemIds?: string[] } };
    expect(jobArg.jobType).toBe('knowledge.embed');
    expect(jobArg.payload.agentId).toBe(ITEM.agent_id);
    expect(jobArg.payload.itemIds).toEqual([ITEM.id]);
  });
});
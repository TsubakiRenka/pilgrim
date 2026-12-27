import { beforeEach, describe, expect, it, vi } from 'vitest';

const queryMock = vi.fn();
const preflightMock = vi.fn();
const completeChatMock = vi.fn();
const writeAuditMock = vi.fn();

vi.mock('../../src/db/pool.js', () => ({
  query: (...args: unknown[]) => queryMock(...args),
  withTransaction: (fn: (client: { query: (...a: unknown[]) => unknown }) => unknown) =>
    fn({ query: (...args: unknown[]) => queryMock(...args) }),
}));
vi.mock('../../src/capabilities/gateway.js', () => ({
  preflightCapability: (...args: unknown[]) => preflightMock(...args),
  completeChat: (...args: unknown[]) => completeChatMock(...args),
}));
vi.mock('../../src/lib/audit.js', () => ({ writeAudit: (...args: unknown[]) => writeAuditMock(...args) }));

const { generateGrowthDayDiary } = await import('../../src/domain/growth-day-service.js');
const { scanLifeDailyCandidates } = await import('../../src/domain/life-data-pipeline.js');

describe('S3 · WP05 日记门禁（F004/005/006/026/027/028/059）与跨日补偿（F025）', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    preflightMock.mockResolvedValue({ allowed: true });
    writeAuditMock.mockResolvedValue(undefined);
  });

  it('F028：输入指纹未变化时 0 次模型调用直接复用最新正式日记', async () => {
    const msgs = [{
      id: 'msg-1', role: 'user', content: '今天在湖边拍到了晚霞，很开心。',
      created_at: '2026-12-24T12:00:00.000Z', conversation_id: 'conv-1', meta: {},
    }];
    let savedFingerprint = '';
    queryMock.mockImplementation(async (sql: string, params?: unknown[]) => {
      const s = String(sql);
      if (s.includes('to_regclass')) return { rows: [{ reg: 'public.table' }] };
      if (s.includes('FROM messages')) return { rows: msgs };
      if (s.includes('INSERT INTO growth_day_journals')) {
        const l1 = JSON.parse(String(params?.[18] ?? '{}')) as { inputFingerprint?: string };
        savedFingerprint = l1.inputFingerprint ?? '';
        return { rows: [], rowCount: 1 };
      }
      if (s.includes('FROM growth_day_journals') && savedFingerprint) {
        return {
          rows: [{
            id: 'j-1', version: 1, state: 'generated', tier: 'L2', generation_status: 'generated',
            source_hash: 'h1', content: '今天湖边晚霞让我觉得很温暖。', facts: [], feelings: [], speculation: [],
            evidence_refs: [], created_at: '2026-12-24T14:00:00Z', updated_at: '2026-12-24T14:00:00Z',
            model_calls: 2, visibility: 'private', content_kind: 'diary',
            l1_material: { inputFingerprint: savedFingerprint },
          }],
        };
      }
      return { rows: [] };
    });
    completeChatMock
      .mockResolvedValueOnce({ text: JSON.stringify({ content: '湖边拍晚霞', facts: [{ text: '湖边拍到了晚霞', refs: ['msg-1'] }], feelings: [], speculation: [] }) })
      .mockResolvedValueOnce({ text: JSON.stringify({ content: '听你说今天在湖边拍到了晚霞，我也替你感到平静开心。', facts: [{ text: '湖边拍到了晚霞', refs: ['msg-1'] }], feelings: ['平静'], speculation: [] }) });

    await generateGrowthDayDiary('t', 'a', 'u', '2026-12-24', 'Asia/Shanghai', { useModel: true, modelTier: 'L2' });
    expect(completeChatMock).toHaveBeenCalledTimes(2);
    expect(savedFingerprint.length).toBeGreaterThan(10);

    // 第二次调用相同候选：模型调用前即按输入指纹命中缓存，不再调用模型！
    const second = await generateGrowthDayDiary('t', 'a', 'u', '2026-12-24', 'Asia/Shanghai', { useModel: true, modelTier: 'L2' });
    expect(completeChatMock).toHaveBeenCalledTimes(2);
    expect((second as { reusedByFingerprint?: boolean }).reusedByFingerprint).toBe(true);
  });

  it('F027：完全脱离候选事实的幻觉正文被 grounding 门禁拒绝，不落正式日记', async () => {
    queryMock.mockImplementation(async (sql: string) => {
      const s = String(sql);
      if (s.includes('to_regclass')) return { rows: [{ reg: 'public.table' }] };
      if (s.includes('FROM messages')) {
        return {
          rows: [{
            id: 'msg-1', role: 'user', content: '今天一起去天文馆看星空展。',
            created_at: '2026-12-24T12:00:00.000Z', conversation_id: 'conv-1', meta: {},
          }],
        };
      }
      return { rows: [] };
    });
    completeChatMock
      .mockResolvedValueOnce({ text: JSON.stringify({ content: '去天文馆看星空展', facts: [{ text: '去天文馆看星空展', refs: ['msg-1'] }], feelings: [], speculation: [] }) })
      .mockResolvedValueOnce({ text: JSON.stringify({ content: '在火星殖民地开采矿石并驾驶飞船穿越虫洞。', facts: [{ text: '去天文馆看星空展', refs: ['msg-1'] }], feelings: [], speculation: [] }) });

    const res = await generateGrowthDayDiary('t', 'a', 'u', '2026-12-24', 'Asia/Shanghai', { useModel: true, modelTier: 'L2' });
    const inserts = queryMock.mock.calls.filter((c) => String(c[0]).includes('INSERT INTO growth_day_journals'));
    expect(inserts.length).toBe(0);
    expect((res as { reasonCode?: string }).reasonCode).toBe('L2_MODEL_OUTPUT_INVALID_OR_UNGROUNDED');
  });

  it('F025：跨日凌晨扫描补齐未生成的昨日日记，且跳过已公开发布/分享的昨日版本', async () => {
    const prevEnabled = process.env.LIFE_PIPELINE_ENABLED;
    process.env.LIFE_PIPELINE_ENABLED = 'true';
    try {
      const dbMock = {
        query: vi.fn(async (sql: string, params?: unknown[]) => {
          const s = String(sql);
          if (s.includes('FROM relationship_states')) {
            return { rows: [{ agent_id: 'a-1', user_id: 'u-1' }, { agent_id: 'a-2', user_id: 'u-2' }] };
          }
          if (s.includes('FROM growth_day_journals')) {
            if (params?.[1] === 'a-2') {
              return { rows: [{ visibility: 'shared', shared_at: '2026-12-24T15:00:00Z', published_at: null }] };
            }
            return { rows: [] };
          }
          return { rows: [] };
        }),
      };
      // 北京时间 2026-12-25 01:30 -> 昨日 2026-12-24 缺失的 a-1 应进入 catchup，已分享的 a-2 不被覆盖
      const cands = await scanLifeDailyCandidates(dbMock as never, 't-1', new Date('2026-12-24T17:30:00.000Z'));
      expect(cands).toHaveLength(1);
      expect(cands[0]!.agentId).toBe('a-1');
      expect(cands[0]!.dateKey).toBe('2026-12-24');
      expect(cands[0]!.slotKey).toBe('catchup');
    } finally {
      if (prevEnabled === undefined) delete process.env.LIFE_PIPELINE_ENABLED;
      else process.env.LIFE_PIPELINE_ENABLED = prevEnabled;
    }
  });
});

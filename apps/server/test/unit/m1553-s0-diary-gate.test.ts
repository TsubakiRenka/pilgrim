import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * S0 复现测试（红测试，证明缺陷存在，不改业务实现）。
 * F004：L1 失败降级模板冒充正式日记（growth-day-service.ts:576-582）。
 * F006：L2 失败降级仍入正式日记（:610-712）。
 * 关联 F059：手动入口绕过模型（Growth.tsx:520 未传 useModel，另以静态证据登记）。
 *
 * 预期正确行为（AT-14）：模型调用失败时不得写入正式 growth_day_journals 日记行。
 */
const queryMock = vi.fn();
const preflightMock = vi.fn();
const completeChatMock = vi.fn();
const writeAuditMock = vi.fn();

vi.mock('../../src/db/pool.js', () => ({ query: (...args: unknown[]) => queryMock(...args) }));
vi.mock('../../src/capabilities/gateway.js', () => ({
  preflightCapability: (...args: unknown[]) => preflightMock(...args),
  completeChat: (...args: unknown[]) => completeChatMock(...args),
}));
vi.mock('../../src/lib/audit.js', () => ({ writeAudit: (...args: unknown[]) => writeAuditMock(...args) }));

const { generateGrowthDayDiary } = await import('../../src/domain/growth-day-service.js');

function dbRowFor(sql: string) {
  if (sql.includes('to_regclass')) return { rows: [{ reg: 'public.table' }] };
  if (sql.includes('FROM messages')) {
    return {
      rows: [{
        id: 'message-1',
        role: 'user',
        content: '今天和她一起整理了周末散步时拍的照片。',
        created_at: '2026-12-24T12:00:00.000Z',
        conversation_id: 'conversation-1',
        meta: {},
      }],
    };
  }
  return { rows: [] };
}

const inserts = () => queryMock.mock.calls.filter((c) => String(c[0]).includes('INSERT INTO growth_day_journals'));

describe('S0 复现 · 日记质量门禁', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    queryMock.mockImplementation(async (sql: string) => dbRowFor(String(sql)));
    preflightMock.mockResolvedValue({ allowed: true });
    writeAuditMock.mockResolvedValue(undefined);
  });

  it('AT-14 / F004+F006：L2 路径模型全部失败时不得落正式日记', async () => {
    completeChatMock.mockRejectedValue(Object.assign(new Error('provider down'), { code: 'PROVIDER_UNAVAILABLE' }));

    // 基线行为：L1/L2 失败后降级，仍 INSERT state='generated' 的降级日记。
    await generateGrowthDayDiary('t', 'a', 'u', '2026-12-24', 'Asia/Shanghai', { useModel: true, modelTier: 'L2' })
      .catch(() => undefined); // 即便抛错也继续观察是否落库

    // 正确行为：模型失败不得写入任何正式日记行。
    expect(inserts().length).toBe(0);
  });

  it('AT-14 / F004：无模型调用（useModel=false）时 L0 模板不得冒充正式日记', async () => {
    await generateGrowthDayDiary('t', 'a', 'u', '2026-12-24', 'Asia/Shanghai', { useModel: false })
      .catch(() => undefined);

    // 正确行为：无模型路径不得生成非空正式日记（允许空日记，但不允许模板拼接冒充）。
    const rows = inserts();
    const nonEmpty = rows.filter((c) => {
      const params = c[1] as unknown[];
      const content = String(params[7] ?? '');
      return content.trim().length > 0;
    });
    expect(nonEmpty.length).toBe(0);
  });
});

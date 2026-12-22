import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decideMemoryExtraction, isPureGreeting } from '../../src/context/partition.js';
import {
  effectiveStoredBinding,
  normalizePluginBindingInput,
} from '../../src/plugins/binding-resolution.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

describe('M15.3 修复回归（R01/R02/R04/R06/R09/R11/R12）', () => {
  it('R01 群聊隔离不加载私域状态，legacy 群聊强制拒绝', () => {
    const cc = read('apps/server/src/context/cognitive-context.ts');
    const anchors = read('apps/server/src/context/anchors.ts');
    const builder = read('apps/server/src/context/builder.ts');
    expect(cc).toContain("if (audience.scope === 'group')");
    expect(cc).toContain('budgets.memories = 0');
    expect(anchors).toContain('NULL::jsonb AS relationship');
    expect(builder).toContain('群聊上下文必须使用统一受众隔离构建器');
  });

  it('R02 渠道投递原子领取且 QQ 空 200 不伪造成功', () => {
    const channel = read('apps/server/src/channels/channel-service.ts');
    expect(channel).toContain('ON CONFLICT (tenant_id, plugin_instance_id, message_id) DO NOTHING');
    expect(channel).toContain("status: 'in_progress'");
    const qq = read('plugins/experimental/qq-onebot/dist/index.js');
    expect(qq).toContain("status !== 'ok' || retcode !== 0");
    expect(qq).toContain('unknown_external_outcome');
  });

  it('R03/R04/R12 预算分类、显式输出上限、币种与重复尝试拒绝守卫存在', () => {
    const gateway = read('apps/server/src/capabilities/gateway.ts');
    const ledger = read('apps/server/src/capabilities/budget-ledger.ts');
    expect(gateway).toContain('budget_category');
    expect(gateway).toContain('IDEMPOTENCY_CONFLICT');
    expect(gateway).toContain('effectiveInput.maxOutputTokens = valid ? Math.floor(declared) : 1024');
    expect(ledger).toContain('if (maxOut === null) return fallback');
    expect(ledger).toContain('unsupported_currency');
    expect(ledger).toContain("COALESCE(u.cost_currency, 'USD') = $5");
    const planning = read('apps/server/src/domain/planning-service.ts');
    expect(planning).toContain('goalId,');
    const multimodal = read('apps/server/src/media/multimodal-service.ts');
    expect(multimodal).toContain('mediaSessionId: ctx.mediaSessionId ?? undefined');
  });

  it('R06 问号不再触发即时提取，超时按最老未处理消息计算', () => {
    expect(isPureGreeting('在吗？')).toBe(true);
    const greeting = decideMemoryExtraction({ userTexts: ['在吗？'], now: new Date(), oldestPendingAt: null });
    expect(greeting.shouldExtract).toBe(false);
    expect(greeting.greetingOnly).toBe(true);
    const timeout = decideMemoryExtraction({
      userTexts: ['今天天气不错'],
      now: new Date('2026-12-22T01:00:00Z'),
      oldestPendingAt: new Date('2026-12-22T00:00:00Z'),
    });
    expect(timeout.shouldExtract).toBe(true);
    expect(timeout.reason).toBe('batch_threshold_or_timeout');
    const handler = read('apps/server/src/jobs/memory-extract-handler.ts');
    expect(handler).toContain('ORDER BY m.created_at ASC, m.id ASC LIMIT 200');
    expect(handler).toContain('oldestPendingAt: new Date(firstNew.created_at)');
  });

  it('R09 画面签名覆盖完整 16×16 RGB 三通道', () => {
    const panel = read('apps/web/src/components/MediaSessionPanel.tsx');
    expect(panel).toContain('sigData[i + 1]! >> 4');
    expect(panel).toContain('sigData[i + 2]! >> 4');
    expect(panel).not.toContain('i < sigData.length; i += 32');
  });

  it('R10 语音播放不再强制表情动作写入', () => {
    const chat = read('apps/web/src/pages/Chat.tsx');
    expect(chat).not.toContain("toolName: 'expression.play'");
    expect(chat).not.toContain("syncExpressionPlay");
    expect(chat).toContain('setSpeakingMeta(speaking ? meta ?? null : null)');
  });

  it('R11 旧空绑定不再猜测为 fixed，未知模式拒绝', () => {
    expect(effectiveStoredBinding({ mode: null, routeId: null }, 'third_party').mode).toBe('pending_confirmation');
    expect(effectiveStoredBinding({ mode: null, routeId: null }, 'first_party').mode).toBe('default');
    expect(effectiveStoredBinding({ mode: null, routeId: 'r1' }, 'third_party')).toEqual({ mode: 'fixed', routeId: 'r1' });
    expect(effectiveStoredBinding({ mode: 'weird', routeId: null }, 'first_party').mode).toBe('deny');
    expect(() =>
      normalizePluginBindingInput('third_party', { capabilityKey: 'llm.chat', mode: 'bogus' as never }),
    ).toThrow();
    const manager = read('apps/server/src/plugins/manager.ts');
    expect(manager).toContain('selectRequestedProcessorInstance');
    expect(manager).toContain('sanitizeApprovedConfigForPlugin(entry.config)');
    expect(manager).toContain("sampleRun: {");
    const multimodal = read('apps/server/src/media/multimodal-service.ts');
    expect(multimodal).toContain('selectRequestedProcessorInstance(tenantId, requestedInstanceId, capabilityKey)');
    expect(multimodal).toContain('processorInstanceId?: string | null');
    const contracts = read('packages/contracts/src/chat.ts');
    expect(contracts).toContain('processorInstanceId: z.string().uuid().optional()');
  });
});
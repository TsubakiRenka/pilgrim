import { describe, expect, it } from 'vitest';
import {
  buildActionFeedbackMemory,
  classifyFailureForGoal,
  isFeedbackTerminalState,
  sanitizeFeedbackText,
} from '../../src/domain/feedback-service.js';
import {
  parseReflectionOutput,
  reflectionIdempotencyKey,
  validateReflectionItem,
} from '../../src/domain/reflection-service.js';
import { generateReflectionSchema } from '@companion/contracts';

const UUID = '11111111-1111-4111-8111-111111111111';
const UUID2 = '22222222-2222-4222-8222-222222222222';

describe('M5.6 反馈摘要（脱敏/截断/映射）', () => {
  it('去除 Bearer 令牌、api_key/password 与 URL 凭据', () => {
    const out = sanitizeFeedbackText(
      'Authorization: Bearer abc.def.ghi password=hunter2 api_key=sk-1234567890 https://user:pass@example.com/a',
    );
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('sk-1234567890');
    expect(out).not.toContain('abc.def.ghi');
    expect(out).not.toContain('user:pass');
    expect(out).toContain('[REDACTED]');
  });

  it('压缩控制字符与空白并按上限截断', () => {
    const out = sanitizeFeedbackText('a\n\t b\u0000c   d'.padEnd(100, 'x'), 20);
    expect(out.length).toBeLessThanOrEqual(20);
    expect(out.endsWith('…')).toBe(true);
    expect(out).not.toMatch(/[\u0000-\u001f]/);
  });

  it('成功动作 → procedural/tool_result 低置信度候选，仅含工具名与结果摘要', () => {
    const fb = buildActionFeedbackMemory(
      { actionId: UUID, toolName: 'web.fetch_readonly', status: 'succeeded' },
      UUID2,
    );
    expect(fb.memoryType).toBe('procedural');
    expect(fb.provenanceType).toBe('tool_result');
    expect(fb.confidence).toBeLessThanOrEqual(0.5);
    expect(fb.content).toContain('web.fetch_readonly');
    expect(fb.content).toContain('执行成功');
    expect(fb.evidenceRefs).toEqual([UUID2]);
  });

  it('同一毫秒生成的 v7 ID 前缀相同，摘要内容仍必须可区分（避免去重键碰撞）', () => {
    const a = buildActionFeedbackMemory(
      { actionId: '01a28a92-1111-733f-be06-aaaaaaaaaaaa', toolName: 'web.fetch_readonly', status: 'succeeded' },
      '01a28a92-2222-733d-b8d8-bbbbbbbbbbbb',
    );
    const b = buildActionFeedbackMemory(
      { actionId: '01a28a92-3333-733f-be06-cccccccccccc', toolName: 'web.fetch_readonly', status: 'succeeded' },
      '01a28a92-4444-733d-b8d8-dddddddddddd',
    );
    expect(a.content).not.toBe(b.content);
  });

  it('失败/超时/取消动作映射到对应摘要并携带错误码', () => {
    const failed = buildActionFeedbackMemory(
      { actionId: UUID, toolName: 'web.fetch_readonly', status: 'failed', errorCode: 'POLICY_DENIED' },
      UUID2,
    );
    expect(failed.content).toContain('执行失败');
    expect(failed.content).toContain('POLICY_DENIED');
    const timedOut = buildActionFeedbackMemory(
      { actionId: UUID, toolName: 'web.fetch_readonly', status: 'timed_out', errorCode: 'PROVIDER_TIMEOUT' },
      null,
    );
    expect(timedOut.content).toContain('执行超时');
    expect(timedOut.evidenceRefs).toEqual([UUID]);
    const cancelled = buildActionFeedbackMemory(
      { actionId: UUID, toolName: 'web.fetch_readonly', status: 'cancelled' },
      UUID2,
    );
    expect(cancelled.content).toContain('已取消');
  });

  it('反馈终态判定排除 unknown_external_outcome 与非终态', () => {
    expect(isFeedbackTerminalState('succeeded')).toBe(true);
    expect(isFeedbackTerminalState('failed')).toBe(true);
    expect(isFeedbackTerminalState('timed_out')).toBe(true);
    expect(isFeedbackTerminalState('cancelled')).toBe(true);
    expect(isFeedbackTerminalState('unknown_external_outcome')).toBe(false);
    expect(isFeedbackTerminalState('executing')).toBe(false);
  });

  it('失败归因区分权限类/资源类/其他', () => {
    expect(classifyFailureForGoal('POLICY_DENIED')).toBe('permission');
    expect(classifyFailureForGoal('CONSENT_REQUIRED')).toBe('permission');
    expect(classifyFailureForGoal('PROVIDER_TIMEOUT')).toBe('resource');
    expect(classifyFailureForGoal('EXECUTION_ERROR')).toBeNull();
    expect(classifyFailureForGoal(null)).toBeNull();
  });
});

describe('M5.6 反思输出校验', () => {
  const valid = {
    targetType: 'memory',
    operation: 'add',
    proposedPatch: { content: '记住用户喜欢抹茶', memoryType: 'preference' },
    evidenceRefs: [UUID],
    confidence: 0.4,
    rationale: '基于最近对话',
  };

  it('接受合法 JSON 及 ```json 围栏，并应用默认值', () => {
    const parsed = parseReflectionOutput(
      '```json\n' + JSON.stringify({ proposals: [{ ...valid, confidence: undefined }] }) + '\n```',
    );
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.items).toHaveLength(1);
      expect(parsed.items[0]!.confidence).toBe(0.4);
      expect(validateReflectionItem(parsed.items[0]!)).toBeNull();
    }
  });

  it('接受单个提案对象与提案数组', () => {
    expect(parseReflectionOutput(JSON.stringify(valid)).ok).toBe(true);
    expect(parseReflectionOutput(JSON.stringify([valid])).ok).toBe(true);
    expect(parseReflectionOutput(JSON.stringify({ proposals: [] })).ok).toBe(true);
  });

  it('拒绝非法 JSON 与缺少 proposals 的输出', () => {
    expect(parseReflectionOutput('不是 JSON').ok).toBe(false);
    expect(parseReflectionOutput('{"foo":1}').ok).toBe(false);
    expect(parseReflectionOutput('{"proposals":"x"}').ok).toBe(false);
  });

  it('拒绝伪造 targetType / 非法 operation / 超量提案', () => {
    expect(parseReflectionOutput(JSON.stringify({ proposals: [{ ...valid, targetType: 'system_prompt' }] })).ok).toBe(false);
    expect(parseReflectionOutput(JSON.stringify({ proposals: [{ ...valid, operation: 'execute_now' }] })).ok).toBe(false);
    expect(parseReflectionOutput(JSON.stringify({ proposals: Array(6).fill(valid) })).ok).toBe(false);
  });

  it('拒绝缺失证据、非 UUID 证据与空证据', () => {
    const missing = parseReflectionOutput(JSON.stringify({ proposals: [{ ...valid, evidenceRefs: [] }] }));
    expect(missing.ok).toBe(false);
    const bad = parseReflectionOutput(JSON.stringify({ proposals: [{ ...valid, evidenceRefs: ['not-a-uuid'] }] }));
    expect(bad.ok).toBe(true);
    if (bad.ok) expect(validateReflectionItem(bad.items[0]!)).toMatch(/UUID/);
  });

  it('拒绝指定 state=applied / 显式 state 字段', () => {
    const patchState = parseReflectionOutput(
      JSON.stringify({ proposals: [{ ...valid, proposedPatch: { ...valid.proposedPatch, state: 'applied' } }] }),
    );
    expect(patchState.ok).toBe(true);
    if (patchState.ok) expect(validateReflectionItem(patchState.items[0]!)).toMatch(/生效状态/);

    const topState = parseReflectionOutput(JSON.stringify({ proposals: [{ ...valid, state: 'applied' }] }));
    expect(topState.ok).toBe(true);
    if (topState.ok) expect(validateReflectionItem(topState.items[0]!)).toMatch(/state/);
  });

  it('拒绝身份提案修改 Core Invariants（含嵌套字段）', () => {
    const top = parseReflectionOutput(
      JSON.stringify({
        proposals: [{ ...valid, targetType: 'identity', operation: 'modify', proposedPatch: { invariants: [] } }],
      }),
    );
    expect(top.ok).toBe(true);
    if (top.ok) expect(validateReflectionItem(top.items[0]!)).toMatch(/Core Invariants/);

    const nested = parseReflectionOutput(
      JSON.stringify({
        proposals: [
          {
            ...valid,
            targetType: 'identity',
            operation: 'modify',
            proposedPatch: { meta: { coreInvariants: ['x'] } },
          },
        ],
      }),
    );
    expect(nested.ok).toBe(true);
    if (nested.ok) expect(validateReflectionItem(nested.items[0]!)).toMatch(/Core Invariants/);

    const okIdentity = parseReflectionOutput(
      JSON.stringify({
        proposals: [{ ...valid, targetType: 'identity', operation: 'modify', proposedPatch: { displayName: '小助' } }],
      }),
    );
    expect(okIdentity.ok).toBe(true);
    if (okIdentity.ok) expect(validateReflectionItem(okIdentity.items[0]!)).toBeNull();
  });

  it('幂等键稳定：patch 键顺序与证据顺序不影响结果，内容变化则改变', () => {
    const a = reflectionIdempotencyKey('u1', {
      targetType: 'memory',
      operation: 'add',
      proposedPatch: { content: 'x', memoryType: 'procedural' },
      evidenceRefs: [UUID, UUID2],
    });
    const b = reflectionIdempotencyKey('u1', {
      targetType: 'memory',
      operation: 'add',
      proposedPatch: { memoryType: 'procedural', content: 'x' },
      evidenceRefs: [UUID2, UUID],
    });
    const c = reflectionIdempotencyKey('u1', {
      targetType: 'memory',
      operation: 'add',
      proposedPatch: { content: 'y', memoryType: 'procedural' },
      evidenceRefs: [UUID, UUID2],
    });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(a.startsWith('reflection:')).toBe(true);
  });

  it('generateReflectionSchema 默认 trigger=manual 且校验 conversationId', () => {
    expect(generateReflectionSchema.parse({}).trigger).toBe('manual');
    expect(generateReflectionSchema.parse({ trigger: 'session', conversationId: UUID }).trigger).toBe('session');
    expect(generateReflectionSchema.safeParse({ conversationId: 'bad' }).success).toBe(false);
    expect(generateReflectionSchema.safeParse({ trigger: 'auto' }).success).toBe(false);
  });
});
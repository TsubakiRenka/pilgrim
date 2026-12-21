import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SESSION_GRACE_CONFIG,
  computePollGraceDeadlineMs,
  formatSessionElapsed,
  isSessionTimerVisibleState,
  mediaClaimKinds,
  normalizeSessionGraceConfig,
  shouldTripPollGrace,
  submitMediaSessionTurnSchema,
} from '@pilgrim/contracts';
import { decodeLatestCursor, encodeLatestCursor } from '../../src/lib/pagination.js';
import {
  detectTemporaryPreferenceOverride,
  occasionMatches,
  selectPreferencesForContext,
  type PreferenceCandidate,
} from '../../src/domain/preference-rules.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');
const src = (rel: string) => read(`apps/server/src/${rel}`);

const candidate = (over: Partial<PreferenceCandidate>): PreferenceCandidate => ({
  id: 'p1',
  profileId: 'profile-1',
  versionNo: 1,
  statement: '拍照点评时多谈参数与构图',
  normalizedClaims: ['多谈参数'],
  category: 'format',
  scopeKind: 'occasion',
  scopeKey: '照片点评',
  explicitRequest: false,
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  profileState: 'active',
  versionStatus: 'active',
  ...over,
});

describe('M15.1 迁移与契约', () => {
  it('0040 只追加列/索引，不改旧迁移与草稿 0028', () => {
    const m = read('apps/server/migrations/0040_m15_1_turns_history_claims.sql');
    expect(m).toContain('request_id');
    expect(m).toContain('request_fingerprint');
    expect(m).toContain('through_seq');
    expect(m).toContain('observation_refs');
    expect(m).toContain('reason_code text');
    expect(m).toContain('turn_id');
    expect(m).toContain("claim_kind");
    expect(m).toContain('supersedes_observation_id');
    expect(m).toContain('correlation_id');
    expect(m).toContain('next_review_at');
    expect(m).not.toContain('DROP TABLE');
    expect(m).not.toContain('DELETE FROM');
    expect(read('apps/server/migrations/0032_motivation_review_constraints.sql')).toContain('docs/progress/M10.md');
    expect(read('docs/progress/M10.md')).toContain('0032');
  });

  it('发送轮次 schema strict 且校验 requestId/throughSeq/retryTurnId', () => {
    expect(submitMediaSessionTurnSchema.safeParse({}).success).toBe(true);
    expect(submitMediaSessionTurnSchema.safeParse({ requestId: '12345678', throughSeq: 0 }).success).toBe(true);
    expect(submitMediaSessionTurnSchema.safeParse({ requestId: 'short' }).success).toBe(false);
    expect(submitMediaSessionTurnSchema.safeParse({ throughSeq: -1 }).success).toBe(false);
    expect(submitMediaSessionTurnSchema.safeParse({ retryTurnId: 'not-uuid' }).success).toBe(false);
    expect(submitMediaSessionTurnSchema.safeParse({ extra: true }).success).toBe(false);
    expect(mediaClaimKinds).toEqual(['statement', 'confirmation', 'correction']);
  });
});

describe('M15.1 会话计时/失联宽限纯函数', () => {
  it('默认宽限 5s/3 次/1500ms，非法输入被下限收敛', () => {
    expect(normalizeSessionGraceConfig()).toEqual(DEFAULT_SESSION_GRACE_CONFIG);
    expect(normalizeSessionGraceConfig({ pollGraceMs: 1, pollFailureThreshold: 0, pollIntervalMs: -5 })).toEqual({
      pollGraceMs: 500, pollFailureThreshold: 1, pollIntervalMs: 250,
    });
  });

  it('宽限截止不晚于 expiresAt，且按次数/时间/授权到期触发', () => {
    expect(computePollGraceDeadlineMs({ nowMs: 1000, expiresAtMs: 10_000 })).toBe(6000);
    expect(computePollGraceDeadlineMs({ nowMs: 1000, expiresAtMs: 2500 })).toBe(2500);
    expect(shouldTripPollGrace({ failures: 3, firstFailureAtMs: 1000, nowMs: 1100, expiresAtMs: 10_000 })).toBe(true);
    expect(shouldTripPollGrace({ failures: 1, firstFailureAtMs: 1000, nowMs: 6000, expiresAtMs: 10_000 })).toBe(true);
    expect(shouldTripPollGrace({ failures: 1, firstFailureAtMs: 1000, nowMs: 2000, expiresAtMs: 1800 })).toBe(true);
    expect(shouldTripPollGrace({ failures: 1, firstFailureAtMs: 1000, nowMs: 2000, expiresAtMs: 10_000 })).toBe(false);
  });

  it('计时仅在非终态显示，格式 mm:ss 且负值归零', () => {
    for (const s of ['active', 'paused', 'disconnected']) expect(isSessionTimerVisibleState(s)).toBe(true);
    for (const s of ['ended', 'revoked', 'expired', null]) expect(isSessionTimerVisibleState(s)).toBe(false);
    expect(formatSessionElapsed('2026-12-21T00:00:00.000Z', Date.parse('2026-12-21T00:01:05.999Z'))).toBe('01:05');
    expect(formatSessionElapsed('2026-12-21T00:00:10.000Z', Date.parse('2026-12-21T00:00:00.000Z'))).toBe('00:00');
    expect(formatSessionElapsed('bad', 1)).toBe('00:00');
  });
});

describe('M15.1 历史分页与偏好规则', () => {
  it('latest 键集游标往返且拒绝伪造/非法游标', () => {
    const c = { createdAt: '2026-12-21T00:00:00.000Z', id: '11111111-1111-4111-8111-111111111111' };
    expect(decodeLatestCursor(encodeLatestCursor(c))).toEqual(c);
    expect(decodeLatestCursor(undefined)).toBeNull();
    expect(decodeLatestCursor('not-base64')).toBeNull();
    expect(decodeLatestCursor(Buffer.from('{"v":"latest:1","t":"bad","id":"x"}').toString('base64url'))).toBeNull();
    expect(decodeLatestCursor(Buffer.from('{"v":"o:1","t":"2026-01-01T00:00:00Z","id":"' + c.id + '"}').toString('base64url'))).toBeNull();
  });

  it('场合同义词命中、维修屏蔽照片场合、临时覆盖仅本轮生效', () => {
    expect(occasionMatches('照片点评', '聊聊拍照', '这张构图如何')).toBe(true);
    expect(occasionMatches('照片点评', '相机维修', '镜头故障拆修')).toBe(false);
    expect(occasionMatches('摄影 参数', '摄影交流', '看看光圈和快门')).toBe(true);
    expect(occasionMatches('照片点评', '随便聊天', '你好')).toBe(false);
    expect(detectTemporaryPreferenceOverride('这次只说参数').active).toBe(true);
    expect(detectTemporaryPreferenceOverride('平时也可以说说氛围').active).toBe(false);
    const global = candidate({ id: 'g', profileId: 'pg', scopeKind: 'global', scopeKey: null, statement: '中文简洁回答' });
    const photo = candidate({});
    const ctx = { conversationTitle: '聊聊拍照', latestUserText: '这次只说参数', sceneText: '照片点评' };
    const selected = selectPreferencesForContext([global, photo], ctx);
    expect(selected.map((c) => c.id)).toEqual(['g']);
    const normal = selectPreferencesForContext([global, photo], { conversationTitle: '聊聊拍照', latestUserText: '帮我看看构图' });
    expect(normal.map((c) => c.id)).toContain('p1');
  });

  it('会话范围严格隔离、仅 active 版本可注入、遵守条数上限', () => {
    const a = candidate({ id: 'c1', profileId: 'pc1', scopeKind: 'conversation', scopeKey: '11111111-1111-4111-8111-111111111111' });
    const b = candidate({ id: 'c2', profileId: 'pc2', scopeKind: 'conversation', scopeKey: '22222222-2222-4222-8222-222222222222' });
    const inactive = candidate({ id: 'c3', profileId: 'pc3', versionStatus: 'superseded' });
    expect(selectPreferencesForContext([a, b, inactive], { conversationId: a.scopeKey }).map((x) => x.id)).toEqual(['c1']);
    const many = Array.from({ length: 25 }, (_, i) => candidate({ id: `m${i}`, profileId: `pm${i}`, scopeKind: 'global', scopeKey: null }));
    expect(selectPreferencesForContext(many, {})).toHaveLength(20);
  });
});

describe('M15.1 后端/前端实现契约（静态防回归）', () => {
  it('会话轮次冻结/幂等/重试/失败保留与多模态删除脱敏已接线', () => {
    const svc = src('media/media-session-service.ts');
    expect(svc).toContain('throughSeq');
    expect(svc).toContain('IDEMPOTENCY_CONFLICT');
    expect(svc).toContain('no_new_chunks');
    expect(svc).toContain('retryTurnId');
    expect(svc).toContain('recordAssistantMessageInTx');
    expect(svc).toContain('details: { turnId, retryable: true, state: \'failed\' }');
    expect(svc).toContain('maxChunksPerEpoch');
    expect(svc).toContain('maxEpochBytes');
    expect(svc).not.toContain('recording voice cloning');
    expect(src('http/routes-media-sessions.ts')).toContain('submitMediaSessionTurnSchema');
    expect(src('http/routes-media-sessions.ts')).toContain('idempotency-key');
    expect(src('media/media-claims-service.ts')).toContain('supersedesObservationId');
    expect(src('media/media-deletion-service.ts')).toContain('[媒体内容已删除]');
  });

  it('聊天 latest/搜索/定位与前端草稿/分页/搜索接线', () => {
    const chatSvc = src('domain/chat-service.ts');
    expect(chatSvc).toContain('listMessagesLatest');
    expect(chatSvc).toContain('searchConversationMessages');
    expect(chatSvc).toContain('locateConversationMessage');
    expect(chatSvc).toContain('chat.system_context');
    const routes = src('http/routes-chat.ts');
    expect(routes).toContain('/messages/search');
    expect(routes).toContain('/messages/locate');
    expect(routes).toContain('FORBIDDEN');
    const chat = read('apps/web/src/pages/Chat.tsx');
    expect(chat).toContain('drafts');
    expect(chat).toContain('attachedByAgent');
    expect(chat).toContain('sendAbortRef');
    expect(chat).toContain('uploadAbortRef');
    expect(chat).toContain('isComposing');
    expect(chat).toContain('direction=latest');
    expect(chat).toContain('/messages/search');
    expect(chat).toContain('/messages/locate');
    expect(chat).toContain('load-older-messages');
    expect(chat).toContain('jump-to-latest');
    expect(chat).toContain('chat-search-panel');
    expect(read('apps/web/src/pages/ChatMessage.tsx')).toContain('feedback-more-menu');
    expect(read('apps/web/src/pages/ChatMessage.tsx')).toContain('message-copy');
  });

  it('认知/成本/研究/偏好上下文改造存在', () => {
    const cog = src('context/cognitive-context.ts');
    expect(cog).toContain('optional_source_failed');
    expect(cog).toContain('RESOURCE_BUDGET_EXCEEDED');
    expect(read('apps/server/src/config.ts')).toContain('PAID_DAILY_BUDGET_USD');
    const gw = src('capabilities/gateway.ts');
    // M15.2 B2：预算检查改为预算账本按尝试原子预留/结算。
    expect(gw).toContain('reserveBudgetForAttempt');
    expect(gw).toContain('estimateBudgetReserve');
    expect(gw).toContain('BUDGET_EXCEEDED');
    const ledger = src('capabilities/budget-ledger.ts');
    expect(ledger).toContain('PAID_UNKNOWN_COST_RESERVE_USD');
    expect(ledger).toContain('BUDGET_EXCEEDED');
    expect(src('ops/ops-service.ts')).toContain('breakdown');
    const research = src('knowledge/research-service.ts');
    expect(research).toContain('extractResearchSourceEvidence');
    expect(research).toContain('independence_group');
    expect(research).toContain('next_review_at');
    expect(src('domain/preference-service.ts')).toContain('temporaryOverride');
  });

  it('四区导航、移动端无悬浮退出、媒体面板清理/计时/撤销待确认', () => {
    const nav = read('apps/web/src/navigation.ts');
    for (const t of ['陪伴', '她的世界', '共同回忆', '设置', '/companion', '/proposals', '/capabilities', '/channels']) {
      expect(nav).toContain(t);
    }
    const layout = read('apps/web/src/components/Layout.tsx');
    expect(layout).toContain('移动端四区主导航');
    expect(layout).toContain('account-logout');
    expect(layout).toContain('role="menu"');
    expect(read('apps/web/src/pages/SystemHub.tsx')).toContain('settings-logout');
    const panel = read('apps/web/src/components/MediaSessionPanel.tsx');
    expect(panel).toContain('data-testid="session-timer"');
    expect(panel).toContain('data-session-state');
    expect(panel).toContain('clearInterval');
    expect(panel).toContain('localStopAll(\'poll_grace_exhausted\')');
    expect(panel).toContain('revoke-pending');
    expect(panel).toContain('session-retry-turn');
    expect(panel).toContain('这段没有新的语音或画面内容');
    expect(panel).not.toContain('表情状态同步');
    const e2e = read('scripts/e2e-browser.mjs');
    expect(e2e).not.toContain('navPaths.length >= 18');
    expect(e2e).toContain('四区主导航');
    expect(e2e).toContain('timerAppearedAndAdvanced');
    expect(e2e).toContain('pausedTimerContinued');
    expect(e2e).toContain('timerStaysHiddenAfterEnd');
    expect(e2e).toContain('timerGoneAfterUnmount');
    expect(e2e).toContain('account-logout');
  });
});
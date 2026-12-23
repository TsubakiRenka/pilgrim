import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  evaluateSocialSelect,
  parseOneBotSegments,
  dedupeKeyForSocialEvent,
  socialContentHash,
} from '../../src/domain/social-service.js';
import { localDateRangeUtc, parseLocalDate } from '../../src/domain/growth-day-service.js';
import { decideGroupFilter } from '../../../../plugins/first-party/qq-onebot/group-filter.js';
import { canAttachVoiceFollowup, buildVoiceSendPayload } from '../../../../plugins/first-party/qq-onebot/voice.js';
import { guardQzonePublish } from '../../../../plugins/first-party/qq-onebot/qzone.js';
import { coverageMs, nextResumeProgress, selectNextVideoCandidates, canClaimWatched } from '../../../../plugins/first-party/bilibili/lib/watch.js';
import { validateCommentTarget, createNotificationGate } from '../../../../plugins/first-party/bilibili/lib/comments.js';
import { canDm, dmScopeKey } from '../../../../plugins/first-party/bilibili/lib/dm.js';
import { buildKnowledgeCandidate, classifyThirdPartyObservation } from '../../../../plugins/first-party/bilibili/lib/evidence.js';

const root = join(dirname(fileURLToPath(import.meta.url)), '../../../..');
const read = (rel: string) => readFileSync(join(root, rel), 'utf8');

function* socialFixture() {
  const text = (t: string) => ({ type: 'text', data: { text: t } });
  for (let w = 0; w < 100; w++) {
    for (let j = 0; j < 100; j++) {
      const id = 100 * w + j + 1;
      let message: unknown[] = j % 3 === 0 ? [{ type: 'image', data: { file: 'fixture-image' } }] : [text('普通闲聊 ' + id)];
      if (j === 40 && w % 2 === 0) message = [text('讨论胶片摄影')];
      if (j === 65 && w % 5 === 0) message = [{ type: 'at', data: { qq: '70001' } }, text('在吗')];
      if (j === 80 && w % 10 === 0) message = [{ type: 'reply', data: { id: '601' } }, text('再说说')];
      yield {
        window: w,
        event: {
          post_type: 'message',
          message_type: 'group',
          self_id: '70001',
          group_id: '88001',
          user_id: '79001',
          message_id: String(j === 99 ? id - 1 : id),
          message,
        },
      };
    }
  }
}

describe('M15.3 日常体验与社交插件', () => {
  it('P04 一万条群事件：先去重再点名/引用/兴趣匹配，未选中媒体零下载', () => {
    const seen = new Set<string>();
    const sentBySelf = new Set(['601']);
    let skipped = 0;
    let duplicates = 0;
    let interest = 0;
    let direct = 0;
    let candidatesWindows = 0;
    let directWindows = 0;
    let mediaSelected = 0;
    let currentWindow = -1;
    let windowCandidate = false;
    let windowDirect = false;
    for (const item of socialFixture()) {
      if (item.window !== currentWindow) {
        if (windowCandidate) candidatesWindows += 1;
        if (windowDirect) directWindows += 1;
        currentWindow = item.window;
        windowCandidate = false;
        windowDirect = false;
      }
      const parsed = parseOneBotSegments(item.event);
      const res = evaluateSocialSelect({
        platform: 'qq',
        accountRef: '70001',
        selfId: '70001',
        mode: 'natural',
        allowedGroups: ['88001'],
        actorRef: item.event.user_id,
        conversationRef: `group:${item.event.group_id}`,
        externalMessageId: item.event.message_id,
        segments: parsed.segments,
        seenMessageIds: seen,
        sentBySelfIds: sentBySelf,
        interestTerms: ['胶片摄影'],
      });
      seen.add(item.event.message_id);
      if (res.decision === 'drop' || res.decision === 'observe') skipped += 1;
      if (res.duplicate) duplicates += 1;
      if (res.decision === 'reply') {
        windowCandidate = true;
        mediaSelected += res.mediaSelected.length;
        if (res.directSignal) {
          direct += 1;
          windowDirect = true;
        } else {
          interest += 1;
        }
      }
      // 未入选时永远没有可选媒体。
      if (res.decision === 'drop' || res.decision === 'observe') expect(res.mediaSelected).toHaveLength(0);
    }
    if (windowCandidate) candidatesWindows += 1;
    if (windowDirect) directWindows += 1;
    expect({ skipped, duplicates, interest, direct, total: skipped + interest + direct }).toEqual({ skipped: 9920, duplicates: 100, interest: 50, direct: 30, total: 10000 });
    // 9,820 为去掉重复后的规则跳过量（重复 100 另列）。
    expect(skipped - duplicates).toBe(9820);
    expect(candidatesWindows).toBe(60);
    expect(directWindows).toBe(20);
    expect(mediaSelected).toBe(0);
  });

  it('Q2 保留 at/reply/image/record 结构，伪点名/手打号码/@全体不触发，去重键覆盖实例作用域', () => {
    const parsed = parseOneBotSegments({
      message: [
        { type: 'reply', data: { id: '99' } },
        { type: 'at', data: { qq: 'all' } },
        { type: 'text', data: { text: '@70001 手打号码' } },
        { type: 'record', data: { file: 'file-id-only' } },
      ],
    });
    expect(parsed.text).toBe('@70001 手打号码');
    expect(parsed.segments.some((s) => s.kind === 'reply')).toBe(true);
    expect(parsed.segments.some((s) => s.kind === 'audio' && s.handle === 'file-id-only')).toBe(true);
    const res = evaluateSocialSelect({
      platform: 'qq',
      accountRef: '70001',
      selfId: '70001',
      mode: 'mention',
      actorRef: '79001',
      conversationRef: 'group:88001',
      segments: parsed.segments,
      sentBySelfIds: new Set(['1']),
    });
    expect(res.decision).toBe('drop');
    expect(res.directSignal).toBe(false);
    expect(res.mediaSelected).toHaveLength(0);
    const k1 = dedupeKeyForSocialEvent({ platform: 'qq', accountRef: 'a', conversationRef: 'group:1', actorRef: 'u', externalEventId: 'e1' });
    const k2 = dedupeKeyForSocialEvent({ platform: 'qq', accountRef: 'b', conversationRef: 'group:1', actorRef: 'u', externalEventId: 'e1' });
    expect(k1).not.toBe(k2);
    expect(decideGroupFilter({ mode: 'mention', selfId: '70001', groupId: '88001', allowedGroups: ['88001'], segments: [], text: 'x' }).action).toBe('drop');
  });

  it('Q3 语音跟随要求同账号/同群/同人/10秒且未插话；只构造受控 record 段', () => {
    const base = { platform: 'qq', accountRef: '70001', groupId: '88001', actorRef: '79001', wasRealAt: true, intervened: false, at: 1000 };
    const ok = canAttachVoiceFollowup({ ...base, previous: base, current: { kind: 'audio' }, now: 6000 });
    expect(ok.ok).toBe(true);
    expect(canAttachVoiceFollowup({ ...base, previous: base, current: { kind: 'audio' }, now: 12001 }).reason).toBe('expired');
    expect(canAttachVoiceFollowup({ ...base, previous: { ...base, actorRef: 'other' }, current: { kind: 'audio' }, now: 6000 }).reason).toBe('speaker_changed');
    expect(canAttachVoiceFollowup({ ...base, previous: { ...base, intervened: true }, current: { kind: 'audio' }, now: 6000 }).reason).toBe('intervened');
    const payload = buildVoiceSendPayload({ conversationType: 'group', externalConversationId: 'group:88001', replyToExternalId: '421', handle: 'fixture-audio-01', idempotencyKey: 'k1' });
    expect(payload.endpoint).toBe('/send_group_msg');
    expect(payload.body.message[0]).toEqual({ type: 'record', data: { file: 'fixture-audio-01' } });
  });

  it('Q4 QQ空间仅好友不可保证时不外发，保留草稿零外发', () => {
    expect(guardQzonePublish({ audience: 'friends_only', implementation: null })).toMatchObject({ allowed: false, draftOnly: true, outboundCalls: 0 });
    expect(guardQzonePublish({ audience: 'friends_only', implementation: { qzoneVerified: true, friendsOnlyGuaranteed: false } }).reason).toBe('friends_only_not_guaranteed');
  });

  it('B2 进度区间并集/续看/版本与覆盖判断不把片尾事件当看完', () => {
    expect(coverageMs([[0, 246000], [100000, 300000]])).toBe(300000);
    const next = nextResumeProgress(
      { durationMs: 480000, playedRanges: [[0, 1000]], analyzedFrameMs: [100], evidenceRefs: ['a'], resumeAtMs: 1000 },
      { playedRanges: [[0, 246000]], paused: true, reason: 'budget', evidenceRefs: ['clip-192-210'], analyzedFrameMs: [192000] },
    );
    expect(next.playedRanges).toEqual([[0, 246000]]);
    expect(next.resumeAtMs).toBe(246000);
    expect(next.state).toBe('paused');
    expect(next.reason).toBe('budget');
    expect(next.evidenceRefs).toEqual(['a', 'clip-192-210']);
    expect(canClaimWatched({ durationMs: 480000, playedRanges: [[0, 480000]] }).watched).toBe(true);
    expect(canClaimWatched({ durationMs: 480000, playedRanges: [[0, 460000]] }).watched).toBe(false);
    expect(canClaimWatched({ durationMs: 0, playedRanges: [] })).toMatchObject({ watched: false });
    const sel = selectNextVideoCandidates([
      { videoRef: 'v1', partRef: 'p1', sourceVersion: 'r1', unresolvedQuestion: true },
      { videoRef: 'v1', partRef: 'p1', sourceVersion: 'r1' },
      { videoRef: 'v2', partRef: 'p1', sourceVersion: 'r1', paused: true },
    ]);
    expect(sel.selected).toHaveLength(1);
    expect(sel.skipped.map((s) => s.reason)).toEqual(['duplicate', 'stopped_or_paused']);
  });

  it('B3/B4/B5 证据门槛、评论父层校验、通知去重与私信隔离', () => {
    expect(buildKnowledgeCandidate({ statement: '慢门形成光轨', evidences: [] }).status).toBe('unsupported_candidate');
    expect(buildKnowledgeCandidate({ statement: '慢门形成光轨', evidences: [{ videoRef: 'v1', startMs: 1000, endMs: 2000 }] }).status).toBe('source_supported_candidate');
    expect(classifyThirdPartyObservation({ sourceType: 'comment', audience: 'public', content: 'x' }).observation).toMatchObject({ canAuthorize: false, canChangePersona: false, canBecomeUserFact: false });
    const okTarget = validateCommentTarget({ comment: { id: 'c1', videoRef: 'v1', accountRef: 'a1', parentId: 'c0', rootId: 'c0', threadId: 't1' }, rootId: 'c0', parentId: 'c0', videoRef: 'v1', accountRef: 'a1', expectedThreadId: 't1' });
    expect(okTarget.ok).toBe(true);
    expect(validateCommentTarget({ comment: { id: 'c1', videoRef: 'v1', deleted: true }, videoRef: 'v1' }).reason).toBe('comment_deleted');
    expect(validateCommentTarget({ comment: { id: 'c1', videoRef: 'v1' }, parentId: 'missing', videoRef: 'v1' }).reason).toBe('parent_missing');
    const gate = createNotificationGate({ maxRoundTrips: 2, cooldownMs: 1000 });
    expect(gate.evaluate({ notificationId: 'n1', rootId: 'r1' }, 0).canReply).toBe(true);
    expect(gate.evaluate({ notificationId: 'n1', rootId: 'r1' }, 2000).reason).toBe('duplicate_notification');
    expect(gate.evaluate({ notificationId: 'n2', rootId: 'r1' }, 2000).canReply).toBe(true);
    expect(gate.evaluate({ notificationId: 'n3', rootId: 'r1' }, 5000).reason).toBe('roundtrip_limit');
    expect(canDm({ mode: 'initiate', accountRef: 'a', peerId: 'p', stranger: true }).reason).toBe('stranger_no_initiate');
    expect(canDm({ mode: 'reply', accountRef: 'a', peerId: 'p', hasWritePermission: false })).toMatchObject({ allowed: false, draftOnly: true });
    expect(canDm({ mode: 'receive', accountRef: 'a', peerId: '78901', verifiedLocalUserId: 'owner', localUserId: 'other' })).toMatchObject({ scope: 'external_peer_only' });
    expect(dmScopeKey({ accountRef: 'a', peerId: 'p' })).toBe('bilibili:a:peer:p');
  });

  it('S1 本地日期生成 UTC 半开区间跨午夜按实际时区', () => {
    const r = localDateRangeUtc('2026-12-22', 'Asia/Shanghai');
    expect(r.startIso).toBe('2026-12-21T16:00:00.000Z');
    expect(r.endIso).toBe('2026-12-22T16:00:00.000Z');
    const ny = localDateRangeUtc('2026-03-08', 'America/New_York');
    expect(new Date(ny.endIso).getTime() - new Date(ny.startIso).getTime()).toBe(23 * 3600 * 1000);
    expect(() => parseLocalDate('2026-02-30')).toThrow();
    const growth = read('apps/web/src/pages/Growth.tsx');
    expect(growth).toContain("api.get<");
    expect(growth).toContain('/growth/day');
    expect(growth).toContain('她的世界');
    expect(growth).toContain('这一天发生的事');
    expect(read('apps/server/src/http/routes-m153.ts')).toContain("app.get('/growth/day'");
    expect(read('apps/server/src/domain/growth-day-service.ts')).toContain('modelCalls: 0');
    expect(socialContentHash('a', { kind: 'group' }, [])).toHaveLength(64);
  });

  it('H1/H2/H4/S6 第一方插件与接口存在且公开草稿绑定快照/审计', () => {
    const qqManifest = JSON.parse(read('plugins/first-party/qq-onebot/plugin.json'));
    expect(qqManifest.name).toBe('QQ插件');
    expect(qqManifest.id).toBe('qq-onebot');
    const biliManifest = JSON.parse(read('plugins/first-party/bilibili/plugin.json'));
    expect(biliManifest.name).toBe('B站插件');
    expect(biliManifest.id).toBe('bilibili');
    expect(biliManifest.kind).toBe('input_channel');
    expect(biliManifest.permissions.network).toBe(false);
    expect(() => read('plugins/experimental/qq-onebot/plugin.json')).toThrow();
    const routes = read('apps/server/src/http/routes-m153.ts');
    expect(routes).toContain('/social-capabilities');
    expect(routes).toContain('/social-policy');
    expect(routes).toContain('/social-replay');
    expect(routes).toContain('/social/drafts');
    expect(routes).toContain('/growth/day');
    const social = read('apps/server/src/domain/social-service.ts');
    expect(social).toContain('VERSION_CONFLICT');
    expect(social).toContain('approval_snapshot');
    expect(social).toContain('simulated: true');
    const engine = read('apps/server/src/policy/engine.ts');
    expect(engine).toContain("'social.publish'");
    expect(engine).toContain('delivered: false');
    const migration = read('apps/server/migrations/0049_m15_3_social_growth.sql');
    expect(migration).toContain('external_participants');
    expect(migration).toContain('social_inbound_events');
    expect(migration).toContain('growth_activities');
    expect(migration).toContain('growth_day_journals');
    expect(migration).toContain('social_drafts');
  });
});
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { classifyGroupAddress, parseQqDecision } from '../../src/domain/qq-group-service.js';
import { dedupeKeyForSocialEvent } from '../../src/domain/social-service.js';
import { parseBilibiliVideoRef, rankVideoCandidates } from '../../src/domain/bilibili-service.js';
import { parseVideoRef as pluginParseRef, rankVideoCandidates as pluginRank } from '../../../../plugins/first-party/bilibili/lib/catalog.js';
import { planSegmentWindows, planFrameSamples } from '../../../../plugins/first-party/bilibili/lib/watch.js';
import { parseOneBotMessage } from '../../../../plugins/first-party/qq-onebot/lib.js';

const read = (p: string) => readFileSync(path.resolve(process.cwd(), p), 'utf8');

describe('M15.4 QQ 群聊结构化指向与去重', () => {
  it('真实 at / 引用本人判 directed，手打 @ 文本不提升', () => {
    const realAt = classifyGroupAddress({ segments: [{ kind: 'at', target: '999' }, { kind: 'text', text: '在吗' }], selfId: '999' });
    expect(realAt.addressKind).toBe('directed');
    expect(realAt.directSignal).toBe(true);
    const typed = classifyGroupAddress({ segments: [{ kind: 'text', text: '@999 在吗' }], selfId: '999' });
    expect(typed.addressKind).toBe('ambient');
    expect(typed.directSignal).toBe(false);
  });

  it('引用未知/跨群消息降级 unknown，不误判点名；引用他人为 other_directed', () => {
    const unknown = classifyGroupAddress({ segments: [{ kind: 'reply', messageId: 'missing-1' }], selfId: '999', replyTarget: { id: 'missing-1', found: false } });
    expect(unknown.addressKind).toBe('unknown');
    expect(unknown.directSignal).toBe(false);
    const other = classifyGroupAddress({ segments: [{ kind: 'reply', messageId: 'm-other' }], selfId: '999', replyTarget: { id: 'm-other', found: true, actorRef: '888' } });
    expect(other.addressKind).toBe('other_directed');
    const selfReply = classifyGroupAddress({ segments: [{ kind: 'reply', messageId: 'm-self' }], selfId: '999', replyTarget: { id: 'm-self', found: true, actorRef: '999' } });
    expect(selfReply.addressKind).toBe('directed');
  });

  it('混合指向降级观察；自然接续要求已参与同话题与兴趣证据', () => {
    const mixed = classifyGroupAddress({ segments: [{ kind: 'at', target: '999' }, { kind: 'reply', messageId: 'm-other' }], selfId: '999', replyTarget: { id: 'm-other', found: true, actorRef: '888' } });
    expect(mixed.addressKind).toBe('unknown');
    const cont = classifyGroupAddress({ segments: [{ kind: 'text', text: '继续刚才的话题' }], selfId: '999', state: 'participating', continuationAllowed: true, interestSignal: true });
    expect(cont.addressKind).toBe('continuation');
    const notParticipating = classifyGroupAddress({ segments: [{ kind: 'text', text: '继续' }], selfId: '999', state: 'observing', continuationAllowed: true, interestSignal: true });
    expect(notParticipating.addressKind).toBe('ambient');
  });

  it('去重键优先账号+场合+消息 ID，不同账号隔离', () => {
    const a = dedupeKeyForSocialEvent({ platform: 'qq', accountRef: 'a', conversationRef: 'group:1', actorRef: 'u1', externalEventId: 'e1', externalMessageId: 'm1' });
    const b = dedupeKeyForSocialEvent({ platform: 'qq', accountRef: 'b', conversationRef: 'group:1', actorRef: 'u1', externalEventId: 'e2', externalMessageId: 'm1' });
    const c = dedupeKeyForSocialEvent({ platform: 'qq', accountRef: 'a', conversationRef: 'group:1', actorRef: 'u1', externalEventId: 'e9', externalMessageId: 'm1' });
    expect(a).not.toBe(b);
    expect(a).toBe(c);
  });

  it('主体决策必须为可校验 JSON，非法/空正文按沉默处理', () => {
    expect(parseQqDecision('{"action":"reply","text":"可以呀","reason":"点名","confidence":0.9}')).toMatchObject({ action: 'reply', text: '可以呀' });
    expect(parseQqDecision('```json\n{"action":"observe","text":"","reason":"无价值","confidence":0.2}\n```')).toMatchObject({ action: 'observe', text: '' });
    expect(parseQqDecision('我就随便说一句').action).toBe('observe');
    expect(parseQqDecision('{"action":"reply","text":"","confidence":0.9}').action).toBe('observe');
    expect(parseQqDecision('{"action":"unknown","text":"x"}').action).toBe('observe');
  });

  it('OneBot 解析保留 at 结构且不再拼进正文', () => {
    const parsed = parseOneBotMessage({ message: [{ type: 'at', data: { qq: '999' } }, { type: 'text', data: { text: '你好' } }], raw_message: '' });
    expect(parsed.text).toBe('你好');
    expect(parsed.segments[0]).toEqual({ kind: 'at', target: '999' });
    const qqSrc = read('plugins/first-party/qq-onebot/dist/index.js');
    expect(qqSrc).toContain('fetchMedia');
    expect(qqSrc).toContain('connectionState');
    expect(qqSrc).toContain('SELF_ID_MISMATCH');
  });
});

describe('M15.4 B站候选粗排与分段规划（离线）', () => {
  it('BV/av/可信 URL 解析与短链标记', () => {
    expect(parseBilibiliVideoRef('BV1xx411c7mD')).toEqual({ kind: 'bvid', value: 'BV1xx411c7mD' });
    expect(parseBilibiliVideoRef('av12345')).toEqual({ kind: 'aid', value: '12345' });
    expect(parseBilibiliVideoRef('https://www.bilibili.com/video/BV1xx411c7mD/?p=1')?.kind).toBe('bvid');
    expect(parseBilibiliVideoRef('https://b23.tv/abc')?.kind).toBe('short');
    expect(parseBilibiliVideoRef('http://127.0.0.1/video/BV1xx411c7mD')).toBeNull();
    expect(pluginParseRef('BV1xx411c7mD')).toEqual({ kind: 'bvid', value: 'BV1xx411c7mD' });
  });

  it('规则粗排去重、兴趣优先、同主题上限并保留探索名额', () => {
    const items = [
      { bvid: 'BV1', aid: '1', title: '胶片摄影入门', tags: ['摄影'], description: '', authorUid: 'u1', publishedAt: '2026-01-01' },
      { bvid: 'BV1', aid: '1', title: '重复', tags: ['摄影'], description: '', authorUid: 'u1', publishedAt: '2026-01-01' },
      { bvid: 'BV2', aid: '2', title: '胶片相机维修', tags: ['摄影'], description: '', authorUid: 'u1', publishedAt: '2026-01-02' },
      { bvid: 'BV3', aid: '3', title: '胶片冲洗教程', tags: ['摄影'], description: '', authorUid: 'u1', publishedAt: '2026-01-03' },
      { bvid: 'BV4', aid: '4', title: '天文观测', tags: ['天文'], description: '', authorUid: 'u2', publishedAt: '2026-01-04' },
    ];
    const ranked = rankVideoCandidates(items, { interests: ['胶片'], maxCandidates: 4, maxPerTopic: 2, explorationRatio: 0.25 });
    expect(ranked).toHaveLength(3);
    expect(ranked.filter((x) => x.tags[0] === '摄影').length).toBeLessThanOrEqual(2);
    expect(ranked.some((x) => x.tags[0] === '天文')).toBe(true);
    expect(pluginRank(items, { interests: ['胶片'], maxCandidates: 4, maxPerTopic: 2 }).length).toBeLessThanOrEqual(4);
  });

  it('分段默认 30s/单段上限 60s，均匀抽帧不超上限', () => {
    const windows = planSegmentWindows(125000, 30000);
    expect(windows.length).toBe(5);
    expect(windows[0]).toEqual({ index: 0, startMs: 0, endMs: 30000 });
    expect(planSegmentWindows(200000, 90000)[0].endMs).toBe(60000);
    const frames = planFrameSamples(0, 30000, { intervalMs: 5000, maxFrames: 3 });
    expect(frames.length).toBeLessThanOrEqual(3);
    expect(frames[0]).toBe(0);
  });

  it('routes/UI 接线存在且明确声明未验证边界', () => {
    const routes = read('apps/server/src/http/routes-m153.ts');
    for (const p of ["/plugins/instances/:id/qq/groups/:groupId", '/bilibili/discover', '/bilibili/evidence', '/bilibili/watch/progress', '/bilibili/comments/write', '/bilibili/actions/:action', '/bilibili/share-qq']) {
      expect(routes).toContain(p);
    }
    const service = read('apps/server/src/domain/bilibili-service.ts');
    expect(service).toContain('allowPlatformCookie');
    expect(service).toContain('UNSUPPORTED_');
    expect(service).toContain('publicly_visible');
    const ui = read('apps/web/src/components/PluginSpecialPanels.tsx');
    expect(ui).toContain('未授权群不接收、不落库、不下载媒体');
    expect(ui).toContain('真实 QQ/B站平台端到端');
    const migration = read('apps/server/migrations/0051_m15_4_plugin_special.sql');
    expect(migration).toContain('social_group_settings');
    expect(migration).toContain('bilibili_evidence');
    const manifest = JSON.parse(read('plugins/first-party/bilibili/plugin.json'));
    expect(manifest.permissions.network).toBe(false);
    expect(manifest.configSchema.properties.allowComment.default).toBe(false);
    expect(manifest.configSchema.properties.allowHistorySync.default).toBe(false);
  });
});

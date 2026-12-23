import { describe, expect, it } from 'vitest';
import {
  buildQqConnectionGuide,
  sanitizeOneBotFriends,
  sanitizeOneBotGroups,
} from '../../src/domain/qq-onebot-directory.js';

describe('M15.4.1 QQ OneBot directory helpers', () => {
  it('sanitizes and sorts real OneBot friend payloads, rejecting malformed ids', () => {
    const items = sanitizeOneBotFriends([
      { user_id: 10002, nickname: '甲', remark: 'Zed' },
      { user_id: '10001', nickname: '乙\u0000', remark: 'Alpha' },
      { user_id: 'abc', nickname: 'bad' },
      { user_id: 10002, nickname: '重复' },
      { user_id: '10003', nickname: '', remark: '' },
    ]);
    expect(items.map((i) => i.userId)).toEqual(['10001', '10003', '10002']);
    expect(items[0]).toEqual({ userId: '10001', nickname: '乙', remark: 'Alpha' });
    expect(items[1].nickname).toBe('QQ 10003');
  });

  it('sanitizes OneBot group payloads and preserves member counts', () => {
    const items = sanitizeOneBotGroups([
      { group_id: 70002, group_name: '摄影', member_count: '42', max_member_count: 500 },
      { group_id: '70001', group_name: '天文\n群', member_count: -1 },
      { group_id: '123', group_name: 'too short id' },
      { group_id: '70001', group_name: 'duplicate' },
    ]);
    expect(items).toEqual([
      { groupId: '70002', groupName: '摄影', memberCount: 42, maxMemberCount: 500 },
      { groupId: '70001', groupName: '天文群', memberCount: null, maxMemberCount: null },
    ]);
  });

  it('builds honest reverse-WS candidates without inventing public reachability', () => {
    const loopback = buildQqConnectionGuide(
      { listenHost: '127.0.0.1', listenPort: 8090, wsPath: 'onebot/v11/ws' },
      { tokenConfigured: false, interfaces: {} },
    );
    expect(loopback.wsPath).toBe('/onebot/v11/ws');
    expect(loopback.candidates).toEqual([
      { label: '仅本机', url: 'ws://127.0.0.1:8090/onebot/v11/ws', scope: 'loopback' },
    ]);
    expect(loopback.publicUrl).toBeNull();
    expect(loopback.tls.direct).toBe('none');
    expect(loopback.note).toContain('仅监听本机回环地址');
    expect(loopback.tokenConfigured).toBe(false);

    const wildcard = buildQqConnectionGuide(
      { listenHost: '0.0.0.0', listenPort: 9000, wsPath: '/ws' },
      {
        publicWsUrl: 'wss://pilgrim.example/ws',
        tokenConfigured: true,
        interfaces: {
          eth0: [{ address: '192.168.51.10', family: 'IPv4', internal: false } as never],
          lo: [{ address: '127.0.0.1', family: 'IPv4', internal: true } as never],
        },
      },
    );
    expect(wildcard.candidates.map((c) => c.url)).toContain('ws://192.168.51.10:9000/ws');
    expect(wildcard.candidates.some((c) => c.url === 'wss://pilgrim.example/ws' && c.scope === 'public')).toBe(true);
    expect(wildcard.publicUrl).toBe('wss://pilgrim.example/ws');
    expect(wildcard.tls.reverseProxyWss).toBe(true);
    expect(wildcard.tokenConfigured).toBe(true);
  });
});
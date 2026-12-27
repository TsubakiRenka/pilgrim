import { test, expect, vi } from 'vitest';
import { SpaceBridge, spaceConfig } from '../../src/connections/qzone-http.js';
import { parseLive } from '../../src/connections/qzone-service.js';
import { fixture } from '../qzone-fixture.js';
test('real space is opt-in, instance bound and not a generic HTTP tool', () => {
  try {
    vi.stubEnv('PILGRIM_QZONE_INSTANCE_ID', 'one');
    vi.stubEnv('PILGRIM_QZONE_TOKEN', 'x'.repeat(32));
    vi.stubEnv('PILGRIM_QZONE_WRITES', '0');
    for (const url of [
      'http://example.com',
      'http://localhost/redirect',
      'http://user@localhost',
      'file:///tmp',
      'http://localhost/?key=123',
    ]) {
      vi.stubEnv('PILGRIM_QZONE_ORIGIN', url);
      expect(spaceConfig('one')).toBeNull();
    }
    vi.stubEnv('PILGRIM_QZONE_ORIGIN', 'http://qzone-bridge:5700');
    expect(spaceConfig('two')).toBeNull();
    expect(spaceConfig('one')?.writes).toBe(false);
  } finally {
    vi.unstubAllEnvs();
  }
});
test('reject unsupported audiences, untrusted controls and destination overrides', () => {
  for (const audience of ['private', 'friends_only', undefined])
    expect(() => parseLive('live.qzone.publish', { text: 'x', audience })).toThrow();
  for (const extra of [
    { confirm: true },
    { url: 'file:///x' },
    { text: '[CQ:image,file=x]' },
    { text: '@{uin:12345}' },
  ])
    expect(() =>
      parseLive('live.qzone.comment', { text: 'x', author: '20001', postId: 'abc', ...extra }),
    ).toThrow();
});
test('only one authorized page, strict receipts, account and target validation', async () => {
  const { state, cfg, close } = await fixture();
  try {
    const b = new SpaceBridge(cfg, state.account);
    await b.verify();
    const page = await b.posts('20001');
    expect(page.items).toHaveLength(1);
    expect(JSON.stringify(page)).not.toContain(cfg.token);
    expect(JSON.stringify(page)).not.toContain('private-url');
    state.next = '';
    await expect(b.posts('20001')).rejects.toThrow();
    state.next = 'next';
    state.liked = true;
    await expect(b.preflight('like', { author: '20001', postId: 'abc' })).rejects.toThrow();
    await expect(
      b.preflight('reply', { author: '20001', postId: 'abc', parentId: '9', replyUin: '20002' }),
    ).rejects.toThrow();
    state.public = false;
    await expect(b.preflight('publish', { audience: 'public' })).rejects.toThrow();
    state.account = '12345';
    await expect(b.verify()).rejects.toThrow();
    await expect(new SpaceBridge(cfg, '99999', 0).verify()).rejects.toThrow();
    expect(state.writes).toHaveLength(0);
  } finally {
    close();
  }
});

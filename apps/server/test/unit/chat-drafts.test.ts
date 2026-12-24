import { afterEach, describe, expect, it } from 'vitest';
import {
  CHAT_DRAFT_STORAGE_PREFIX,
  chatDraftStorageKey,
  clearAllChatDrafts,
  readChatDraft,
  writeChatDraft,
} from '../../../web/src/lib/chat-drafts';

class MemoryStorage implements Storage {
  private map = new Map<string, string>();
  get length() { return this.map.size; }
  clear() { this.map.clear(); }
  getItem(key: string) { return this.map.has(key) ? this.map.get(key)! : null; }
  key(index: number) { return [...this.map.keys()][index] ?? null; }
  removeItem(key: string) { this.map.delete(key); }
  setItem(key: string, value: string) { this.map.set(key, String(value)); }
}

function installWindow(storage: Storage) {
  (globalThis as unknown as { window: { localStorage: Storage } }).window = { localStorage: storage };
}

afterEach(() => {
  delete (globalThis as unknown as { window?: unknown }).window;
});

describe('M15.5.2 Stage 3.1 closeout · Chat 输入框草稿持久化', () => {
  it('按用户+伙伴隔离读取/覆盖/清空草稿，不把 A 伙伴或 A 用户草稿带给 B', () => {
    const storage = new MemoryStorage();
    installWindow(storage);
    writeChatDraft('user-a', 'agent-1', '给伙伴一的草稿');
    writeChatDraft('user-a', 'agent-2', '给伙伴二的草稿');
    writeChatDraft('user-b', 'agent-1', '另一用户的草稿');
    expect(readChatDraft('user-a', 'agent-1')).toBe('给伙伴一的草稿');
    expect(readChatDraft('user-a', 'agent-2')).toBe('给伙伴二的草稿');
    expect(readChatDraft('user-b', 'agent-1')).toBe('另一用户的草稿');
    expect(readChatDraft('user-b', 'agent-2')).toBe('');
    expect(chatDraftStorageKey('user-a', 'agent-1')).not.toBe(chatDraftStorageKey('user-b', 'agent-1'));
    writeChatDraft('user-a', 'agent-1', '');
    expect(readChatDraft('user-a', 'agent-1')).toBe('');
    expect(readChatDraft('user-a', 'agent-2')).toBe('给伙伴二的草稿');
    expect(readChatDraft('user-b', 'agent-1')).toBe('另一用户的草稿');
  });

  it('退出登录清理全部草稿键，但保留主题/侧栏等非草稿偏好', () => {
    const storage = new MemoryStorage();
    installWindow(storage);
    storage.setItem('pilgrim:theme', 'dark');
    storage.setItem('pilgrim:sidebar-collapsed', '1');
    writeChatDraft('user-a', 'agent-1', 'draft-a');
    writeChatDraft('user-b', 'agent-2', 'draft-b');
    expect([...Array(storage.length)].map((_, i) => storage.key(i))).toContain(chatDraftStorageKey('user-a', 'agent-1'));
    clearAllChatDrafts();
    expect(readChatDraft('user-a', 'agent-1')).toBe('');
    expect(readChatDraft('user-b', 'agent-2')).toBe('');
    expect(storage.getItem('pilgrim:theme')).toBe('dark');
    expect(storage.getItem('pilgrim:sidebar-collapsed')).toBe('1');
    expect([...Array(storage.length)].map((_, i) => storage.key(i)).some((k) => String(k).startsWith(CHAT_DRAFT_STORAGE_PREFIX))).toBe(false);
  });

  it('localStorage 不可用或写入抛错时降级为空草稿且不抛异常', () => {
    expect(readChatDraft('user-a', 'agent-1')).toBe('');
    expect(() => writeChatDraft('user-a', 'agent-1', 'x')).not.toThrow();
    expect(() => clearAllChatDrafts()).not.toThrow();
    const storage = new MemoryStorage();
    storage.setItem = () => { throw new Error('QuotaExceededError'); };
    installWindow(storage);
    expect(() => writeChatDraft('user-a', 'agent-1', 'x')).not.toThrow();
    expect(readChatDraft('user-a', 'agent-1')).toBe('');
  });
});

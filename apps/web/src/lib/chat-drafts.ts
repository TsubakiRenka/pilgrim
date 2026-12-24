/**
 * M15.5.2 Stage 3.1 收尾：Chat 输入框草稿按 用户 + 伙伴 隔离持久化。
 * - 仅保存文字草稿，不持久化附件/待确认上传（避免跨页面恢复出已失效的本地文件预览）。
 * - localStorage 不可用或配额异常时静默降级为页面内存草稿，不阻塞聊天。
 * - 存储键包含 userId 与 agentId，切换伙伴/账户不会串草稿；退出登录调用 clearAllChatDrafts()。
 */
export const CHAT_DRAFT_STORAGE_PREFIX = 'pilgrim:chat-draft:v1:';

export function chatDraftStorageKey(userId: string, agentId: string): string {
  return `${CHAT_DRAFT_STORAGE_PREFIX}${encodeURIComponent(userId)}:${encodeURIComponent(agentId)}`;
}

function draftStorage(): Storage | null {
  try {
    if (typeof window === 'undefined') return null;
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

export function readChatDraft(userId: string, agentId: string): string {
  if (!userId || !agentId) return '';
  const storage = draftStorage();
  if (!storage) return '';
  try {
    return storage.getItem(chatDraftStorageKey(userId, agentId)) ?? '';
  } catch {
    return '';
  }
}

export function writeChatDraft(userId: string, agentId: string, value: string): void {
  if (!userId || !agentId) return;
  const storage = draftStorage();
  if (!storage) return;
  try {
    const key = chatDraftStorageKey(userId, agentId);
    if (value) storage.setItem(key, value);
    else storage.removeItem(key);
  } catch {
    /* 忽略隐私模式/配额异常：页面内存仍保留本次草稿。 */
  }
}

export function clearAllChatDrafts(): void {
  const storage = draftStorage();
  if (!storage) return;
  try {
    const keys: string[] = [];
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i);
      if (key && key.startsWith(CHAT_DRAFT_STORAGE_PREFIX)) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  } catch {
    /* 忽略存储访问异常 */
  }
}

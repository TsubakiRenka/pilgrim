import type { QueryClient } from '@tanstack/react-query';
import { api, setActiveAgentId } from '../api/client';

/** 删除 ['me'] 之外的伙伴相关/聊天/记忆卡/主动消息缓存，避免切换或退出后旧伙伴数据闪烁。 */
export async function invalidatePartnerScopedQueries(qc: QueryClient): Promise<void> {
  await qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'me' });
}

/**
 * F-03/F-09 共享的伙伴激活逻辑：先 POST activate，成功后才更新本地 activeAgentId、
 * 刷新 /auth/me 并失效聊天/记忆卡/伙伴详情等查询；失败时不改变当前伙伴并向上抛出。
 */
export async function activatePartnerAndRefresh(
  id: string,
  qc: QueryClient,
  refresh: () => Promise<unknown>,
): Promise<void> {
  await api.post(`/agents/${id}/activate`, {});
  setActiveAgentId(id);
  await refresh();
  await invalidatePartnerScopedQueries(qc);
}
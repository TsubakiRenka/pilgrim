import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { useAuth } from '../auth/auth';

export type PendingRecord = Record<string, any>;

export interface PendingCenterData {
  mcpTools: PendingRecord[];
  privateTools: PendingRecord[];
  proposals: PendingRecord[];
  actions: PendingRecord[];
  drafts: PendingRecord[];
  /** 日记公开发布审批（绑定 journalVersion 与 contentHash，待确认后由真实审批动作决定）。 */
  journalApprovals: PendingRecord[];
  /** 请求失败的来源名称；失败时不得把对应来源当成 0 条待办。 */
  errors: string[];
  /** 是否存在部分来源读取失败。 */
  partial: boolean;
  /** 统一铃铛计数：成长提案 + 操作请求；若操作请求读取失败则用待确认草稿兜底。 */
  total: number;
}

export const PENDING_CENTER_QUERY_KEY = 'pending-center';

function itemsOf(value: unknown): PendingRecord[] {
  const items = (value as { items?: unknown })?.items;
  return Array.isArray(items) ? (items as PendingRecord[]) : [];
}

function pendingState(item: PendingRecord): string {
  return String(item.state ?? item.status ?? '');
}

export function draftNeedsAttention(draft: PendingRecord): boolean {
  const state = pendingState(draft);
  return ['draft', 'pending_confirmation', 'rejected'].includes(state);
}

/**
 * 待确认中心统一数据源：铃铛与待确认页共用同一 query key，按用户 + 伙伴隔离。
 * 只请求 state=proposed；请求失败时保留 partial 标记，界面不得显示为“零待办”。
 */
export function usePendingCenter(options: { refetchInterval?: number } = {}) {
  const { me } = useAuth();
  const query = useQuery<PendingCenterData>({
    queryKey: [PENDING_CENTER_QUERY_KEY, me?.user?.id ?? null, me?.agent?.id ?? null],
    enabled: !!me,
    retry: false,
    refetchInterval: options.refetchInterval,
    queryFn: async () => {
      const [p, a, d, j, tools, mcp] = await Promise.allSettled([
        api.get<{ items: PendingRecord[] }>('/proposals?state=proposed'),
        api.get<{ items: PendingRecord[] }>('/actions?state=proposed'),
        api.get<{ items: PendingRecord[] }>('/social/drafts'),
        api.get<{ items: PendingRecord[] }>('/life/publish-requests?status=pending'),
        me?.user.role === 'owner' && me.agent?.id
          ? api.get<{ items: PendingRecord[] }>('/subject-tools/pending')
          : Promise.resolve({ items: [] }),
        me?.user.role === 'owner' && me.agent?.id
          ? api.get<{ items: PendingRecord[] }>('/mcp/pending')
          : Promise.resolve({ items: [] }),
      ]);
      const mcpTools = mcp.status === 'fulfilled' ? itemsOf(mcp.value) : [];
      const privateTools = tools.status === 'fulfilled' ? itemsOf(tools.value) : [];
      const errors: string[] = [];
      if (mcp.status === 'rejected') errors.push('MCP 工具');
      if (tools.status === 'rejected') errors.push('私聊工具');
      if (p.status === 'rejected') errors.push('成长提案');
      if (a.status === 'rejected') errors.push('操作请求');
      if (d.status === 'rejected') errors.push('社交草稿');
      if (j.status === 'rejected') errors.push('日记发布审批');
      if (
        p.status === 'rejected' &&
        a.status === 'rejected' &&
        d.status === 'rejected' &&
        j.status === 'rejected' &&
        !privateTools.length &&
        !mcpTools.length
      ) {
        throw new Error(`未能读取待确认事项（${errors.join('、')}）`);
      }
      const proposals =
        p.status === 'fulfilled' ? itemsOf(p.value).filter((x) => pendingState(x) === 'proposed') : [];
      const actions =
        a.status === 'fulfilled' ? itemsOf(a.value).filter((x) => pendingState(x) === 'proposed') : [];
      const drafts = d.status === 'fulfilled' ? itemsOf(d.value) : [];
      const journalApprovals =
        j.status === 'fulfilled' ? itemsOf(j.value).filter((x) => pendingState(x) === 'pending') : [];
      const pendingDrafts = drafts.filter((x) => pendingState(x) === 'pending_confirmation');
      const total =
        mcpTools.length +
        privateTools.length +
        proposals.length +
        journalApprovals.length +
        (a.status === 'fulfilled' ? actions.length : pendingDrafts.length);
      return {
        mcpTools,
        privateTools,
        proposals,
        actions,
        drafts,
        journalApprovals,
        errors,
        partial: errors.length > 0,
        total,
      };
    },
  });
  return query;
}

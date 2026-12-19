import { Link } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { useAuth } from '../auth/auth';
import { Badge, Card, Empty, PageHeader, Spinner, formatDate } from '../components/ui';
import { ProactiveSettingsCard } from './System';

const LINKS = [
  { to: '/memories', title: '记忆卡', desc: '查看/编辑/置顶/遗忘记忆条目，理解来源与可见域。' },
  { to: '/goals', title: '目标', desc: '目标进度、预算、动机与兴趣关联；可发起只读探索。' },
  { to: '/interests', title: '兴趣', desc: '兴趣画像、证据与状态转换。' },
  { to: '/proposals', title: '提案审批', desc: '反思、世界状态、兴趣与记忆提案，都需要你确认后才生效。' },
  { to: '/relationship', title: '关系', desc: '关系状态与边界；暂停/结束后停止非必要主动联系。' },
];

interface WorldEntry {
  id: string;
  statement?: string;
  confidence?: number;
  status?: string;
  created_at?: string;
  createdAt?: string;
}

export default function Growth() {
  const { me } = useAuth();
  const isOwner = me?.user.role === 'owner';
  const world = useQuery({
    queryKey: ['autonomy-world-entries'],
    queryFn: () => api.get<{ items: WorldEntry[] }>('/autonomy/world-entries'),
  });
  const attention = useQuery({
    queryKey: ['autonomy-attention'],
    queryFn: () =>
      api.get<{ items: { id: string; modality?: string; attention_score?: number; attention_reason?: string; attention_evaluated_at?: string }[] }>(
        '/autonomy/attention',
      ),
  });
  return (
    <div className="space-y-5">
      <PageHeader
        title="记忆与成长"
        description="把伙伴的记忆、目标、兴趣、反思提案和主动行为集中在一个入口；所有成长变更仍走提案审批与权限边界。"
      />
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {LINKS.map((l) => (
          <Link key={l.to} to={l.to} className="block rounded-xl border border-slate-200 bg-white p-4 hover:border-indigo-200 hover:bg-indigo-50/30">
            <div className="text-sm font-semibold text-slate-800">{l.title}</div>
            <p className="mt-1 text-xs leading-relaxed text-slate-600">{l.desc}</p>
          </Link>
        ))}
      </div>

      {isOwner && <ProactiveSettingsCard />}

      <Card className="space-y-3">
        <div>
          <div className="text-base font-semibold text-slate-800">世界模型候选（只读展示）</div>
          <p className="mt-1 text-xs text-slate-600">从对话中抽取的候选事实先进入提案审批，不会自动覆盖身份或核心事实。</p>
        </div>
        {world.isLoading ? (
          <Spinner />
        ) : world.data?.items?.length ? (
          <ul className="divide-y divide-slate-100 text-sm">
            {world.data.items.slice(0, 12).map((e) => (
              <li key={e.id} className="flex items-start justify-between gap-3 py-2">
                <div className="min-w-0">
                  <div className="text-slate-700">{e.statement}</div>
                  <div className="text-xs text-slate-600">{formatDate(e.createdAt ?? e.created_at)}</div>
                </div>
                <Badge tone="amber">{e.status ?? 'candidate'}</Badge>
              </li>
            ))}
          </ul>
        ) : (
          <Empty text="暂无候选世界条目" />
        )}
      </Card>

      <Card className="space-y-3">
        <div>
          <div className="text-base font-semibold text-slate-800">感知注意力最近评估</div>
          <p className="mt-1 text-xs text-slate-600">规则分仅用于调度与排序，不当作事实；低分仅留档。</p>
        </div>
        {attention.isLoading ? (
          <Spinner />
        ) : attention.data?.items?.length ? (
          <ul className="divide-y divide-slate-100 text-sm">
            {attention.data.items.slice(0, 10).map((o) => (
              <li key={o.id} className="flex items-center justify-between gap-3 py-2">
                <span className="truncate text-slate-700">
                  {o.modality ?? 'text'} · {o.attention_reason ?? 'baseline'}
                </span>
                <Badge tone={(o.attention_score ?? 0) >= 0.75 ? 'green' : 'gray'}>
                  显著度 {(o.attention_score ?? 0).toFixed(2)}
                </Badge>
              </li>
            ))}
          </ul>
        ) : (
          <Empty text="暂无注意力评估记录" />
        )}
      </Card>
    </div>
  );
}
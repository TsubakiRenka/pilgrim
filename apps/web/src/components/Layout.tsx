import { NavLink, useNavigate } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useAuth } from '../auth/auth';
import { api } from '../api/client';
import { cn } from './ui';

const NAV: { group: string; items: { to: string; label: string; icon: string }[] }[] = [
  {
    group: '陪伴',
    items: [
      { to: '/partners', label: '伙伴与人设卡', icon: '🎭' },
      { to: '/chat', label: '聊天', icon: '💬' },
    ],
  },
  {
    group: '认知',
    items: [
      { to: '/companion', label: '伙伴身份', icon: '🪪' },
      { to: '/memories', label: '记忆', icon: '🧠' },
      { to: '/goals', label: '目标', icon: '🎯' },
      { to: '/interests', label: '兴趣', icon: '✨' },
      { to: '/relationship', label: '关系', icon: '🤝' },
    ],
  },
  {
    group: '治理',
    items: [
      { to: '/proposals', label: '提案审批', icon: '📝' },
      { to: '/consents', label: '授权同意', icon: '🔐' },
      { to: '/actions', label: '行动网关', icon: '⚙️' },
    ],
  },
  {
    group: '系统',
    items: [
      { to: '/privacy', label: '隐私与数据', icon: '🗑️' },
      { to: '/audit', label: '审计日志', icon: '📜' },
      { to: '/ops', label: '运维与用量', icon: '📊' },
      { to: '/settings', label: '模型与能力', icon: '🧩' },
    ],
  },
];

export default function Layout({ children }: { children: React.ReactNode }) {
  const { me, logout } = useAuth();
  const navigate = useNavigate();
  // M6-5：导航红点——最近一条主动消息晚于本地已读时间时显示。
  const proactiveLatest = useQuery({
    queryKey: ['proactive-latest'],
    queryFn: () =>
      api.get<{ latest: { id: string; conversationId: string; createdAt: string } | null }>(
        '/proactive/latest',
      ),
    refetchInterval: 30_000,
  });
  const latestProactiveAt = proactiveLatest.data?.latest?.createdAt ?? null;
  const seenAt =
    typeof window !== 'undefined' ? window.localStorage.getItem('companion:proactive-seen') : null;
  const showProactiveDot = !!latestProactiveAt && (!seenAt || latestProactiveAt > seenAt);

  return (
    <div className="flex h-full min-h-0 flex-col md:flex-row">
      <aside className="flex shrink-0 flex-col border-b border-slate-200 bg-white md:h-full md:w-60 md:border-b-0 md:border-r">
        <NavLink to="/partners" className="flex items-center gap-2 px-5 py-4 hover:bg-slate-50">
          {me?.agent?.avatarUrl ? (
            <img
              src={me.agent.avatarUrl}
              alt={me.agent.name}
              className="h-8 w-8 rounded-full object-cover"
            />
          ) : (
            <span className="text-xl">🌱</span>
          )}
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold text-slate-800">
              {me?.agent?.name ?? '尚未创建伙伴'}
            </div>
            <div className="truncate text-xs text-slate-400">
              {me?.agent?.tagline || '陪伴型 AI'}
            </div>
          </div>
        </NavLink>
        <nav className="flex-1 overflow-x-auto px-2 pb-2 md:overflow-y-auto">
          {NAV.map((section) => (
            <div key={section.group} className="mb-2">
              <div className="hidden px-3 py-1 text-xs font-medium text-slate-400 md:block">
                {section.group}
              </div>
              <div className="flex gap-1 md:flex-col">
                {section.items.map((item) => (
                  <NavLink
                    key={item.to}
                    to={item.to}
                    className={({ isActive }) =>
                      cn(
                        'flex shrink-0 items-center gap-2 rounded-lg px-3 py-2 text-sm transition-colors',
                        isActive
                          ? 'bg-indigo-50 font-medium text-indigo-700'
                          : 'text-slate-600 hover:bg-slate-100',
                      )
                    }
                  >
                    <span>{item.icon}</span>
                    <span className="whitespace-nowrap">{item.label}</span>
                    {item.to === '/chat' && showProactiveDot && (
                      <span
                        className="ml-auto h-2 w-2 rounded-full bg-rose-500"
                        title="有新的主动消息"
                      />
                    )}
                  </NavLink>
                ))}
              </div>
            </div>
          ))}
        </nav>
        <div className="hidden border-t border-slate-100 px-4 py-3 md:block">
          <div className="flex items-center justify-between">
            <div className="min-w-0">
              <div className="truncate text-sm text-slate-700">{me?.user.username}</div>
              <div className="text-xs text-slate-400">
                {me?.user.role === 'owner' ? '所有者' : '成员'}
              </div>
            </div>
            <button
              onClick={() => logout()}
              className="rounded-md px-2 py-1 text-xs text-slate-500 hover:bg-slate-100"
            >
              退出
            </button>
          </div>
        </div>
      </aside>

      <main className="min-w-0 flex-1 overflow-y-auto p-4 md:p-7">
        <div className="mx-auto max-w-5xl">{children}</div>
      </main>

      {/* 移动端退出入口 */}
      <button
        onClick={() => {
          logout();
          navigate('/login');
        }}
        className="fixed bottom-3 right-3 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-500 shadow md:hidden"
      >
        退出登录
      </button>
    </div>
  );
}

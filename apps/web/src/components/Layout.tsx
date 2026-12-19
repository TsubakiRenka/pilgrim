import { useEffect, useState } from 'react';
import { NavLink, useLocation, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AgentSummaryDTO } from '@pilgrim/contracts';
import { useAuth } from '../auth/auth';
import { api } from '../api/client';
import { activatePartnerAndRefresh } from '../partners/partner-actions';
import { cn } from './ui';

// Phase 6 / D-19 导航 IA：对话 → 成长 → 能力与插件 → 治理 → 数据与系统；旧路由保留兼容。
const NAV: { group: string; items: { to: string; label: string; icon: string }[] }[] = [
  {
    group: '对话',
    items: [
      { to: '/chat', label: '对话', icon: '💬' },
      { to: '/partners', label: '伙伴与人设卡', icon: '🎭' },
    ],
  },
  {
    group: '记忆与成长',
    items: [
      { to: '/growth', label: '成长总览', icon: '🌱' },
      { to: '/companion', label: '伙伴身份', icon: '🪪' },
      { to: '/memories', label: '记忆', icon: '🧠' },
      { to: '/goals', label: '目标', icon: '🎯' },
      { to: '/interests', label: '兴趣', icon: '✨' },
      { to: '/relationship', label: '关系', icon: '🤝' },
      { to: '/proposals', label: '提案审批', icon: '📝' },
    ],
  },
  {
    group: '能力与插件',
    items: [
      { to: '/capabilities', label: '模型与能力', icon: '🧩' },
      { to: '/knowledge', label: '知识与来源', icon: '📚' },
      { to: '/plugins', label: '插件管理', icon: '🔌' },
      // 渠道/QQ OneBot 本轮延后（实验性后续内容），主入口隐藏；/channels 路由仅保留兼容直达。
    ],
  },
  {
    group: '治理',
    items: [
      { to: '/consents', label: '授权同意', icon: '🔐' },
      { to: '/actions', label: '行动网关', icon: '⚙️' },
    ],
  },
  {
    group: '数据与系统',
    items: [
      { to: '/privacy', label: '隐私与数据', icon: '🗑️' },
      { to: '/system', label: '系统与账户', icon: '🛠️' },
      { to: '/audit', label: '审计日志', icon: '📜' },
      { to: '/ops', label: '运维与用量', icon: '📊' },
    ],
  },
];

export default function Layout({ children }: { children: React.ReactNode }) {
  const { me, refresh, logout } = useAuth();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  // F-09：与 /partners 共用 ['agents'] 查询缓存（同一 URL），便于切换后统一失效同步。
  const agents = useQuery({
    queryKey: ['agents'],
    queryFn: () =>
      api.get<{ items: AgentSummaryDTO[]; activeAgentId: string | null }>('/agents?includeArchived=true'),
    enabled: !!me,
  });
  const activeAgents = (agents.data?.items ?? []).filter((a) => !a.isArchived);
  const currentId = me?.agent?.id ?? agents.data?.activeAgentId ?? null;
  useEffect(() => {
    setMenuOpen(false);
  }, [location.pathname]);

  const pickAgent = async (a: AgentSummaryDTO) => {
    if (switchingId) return;
    if (a.id === currentId) {
      setMenuOpen(false);
      return;
    }
    setSwitchError(null);
    setSwitchingId(a.id);
    try {
      await activatePartnerAndRefresh(a.id, qc, refresh);
      setMenuOpen(false);
    } catch (err) {
      // 失败时保持原伙伴（helper 在 POST 成功前不会改 activeAgentId）。
      setSwitchError(err instanceof Error ? err.message : '切换伙伴失败，请重试');
    } finally {
      setSwitchingId(null);
    }
  };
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
        <div className="relative">
          {activeAgents.length > 1 ? (
            <button
              type="button"
              onClick={() => setMenuOpen((v) => !v)}
              aria-haspopup="listbox"
              aria-expanded={menuOpen}
              className="flex w-full items-center gap-2 px-5 py-4 text-left hover:bg-slate-50"
            >
              {me?.agent?.avatarUrl ? (
                <img
                  src={me.agent.avatarUrl}
                  alt={me.agent.name}
                  className="h-8 w-8 shrink-0 rounded-full object-cover"
                />
              ) : (
                <span className="text-xl">🌱</span>
              )}
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold text-slate-800">
                  {me?.agent?.name ?? '尚未创建伙伴'}
                </div>
                <div className="truncate text-xs text-slate-600">
                  <span className="font-semibold text-indigo-700">pilgrim</span> · {me?.agent?.tagline || '当前伙伴'}
                </div>
              </div>
              <span className="text-xs text-slate-600">{switchingId ? '…' : menuOpen ? '▴' : '▾'}</span>
            </button>
          ) : (
            <NavLink
              to={activeAgents.length === 0 ? '/partners?onboarding=1' : '/partners'}
              className="flex items-center gap-2 px-5 py-4 hover:bg-slate-50"
            >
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
                  {me?.agent?.name ?? (agents.data && activeAgents.length === 0 ? '创建你的第一位伙伴' : '尚未创建伙伴')}
                </div>
                <div className="truncate text-xs text-slate-600">
                  <span className="font-semibold text-indigo-700">pilgrim</span> · {me?.agent?.tagline || (activeAgents.length === 0 ? '点击前往创建引导' : '当前伙伴')}
                </div>
              </div>
            </NavLink>
          )}
          {menuOpen && activeAgents.length > 1 && (
            <div
              role="listbox"
              className="absolute left-2 right-2 top-full z-40 max-h-80 max-w-[80vw] overflow-y-auto rounded-xl border border-slate-200 bg-white p-1.5 shadow-lg md:left-3 md:right-3"
            >
              {activeAgents.map((a) => (
                <button
                  key={a.id}
                  type="button"
                  role="option"
                  aria-selected={a.id === currentId}
                  disabled={!!switchingId}
                  onClick={() => void pickAgent(a)}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm hover:bg-slate-50 disabled:opacity-60',
                    a.id === currentId ? 'bg-indigo-50 font-medium text-indigo-700' : 'text-slate-700',
                  )}
                >
                  {a.avatarUrl ? (
                    <img src={a.avatarUrl} alt={a.name} className="h-7 w-7 shrink-0 rounded-full object-cover" />
                  ) : (
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-indigo-100 text-xs font-semibold text-indigo-700">
                      {a.name.slice(0, 1)}
                    </span>
                  )}
                  <span className="min-w-0 flex-1 truncate">{a.name}</span>
                  {switchingId === a.id ? (
                    <span className="text-xs text-slate-600">切换中…</span>
                  ) : a.id === currentId ? (
                    <span className="text-xs">✓</span>
                  ) : null}
                </button>
              ))}
              <div className="my-1 border-t border-slate-100" />
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  navigate('/partners');
                }}
                className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-slate-600 hover:bg-slate-50"
              >
                <span>⚙️</span>
                <span>管理 / 新建伙伴</span>
              </button>
            </div>
          )}
          {switchError && (
            <div className="px-5 pb-2 text-xs text-rose-600" role="alert">
              {switchError}
            </div>
          )}
        </div>
        <nav aria-label="主导航" className="flex gap-1 overflow-x-auto px-2 pb-2 md:block md:flex-1 md:overflow-y-auto">
          {NAV.map((section) => (
            <div key={section.group} className="flex shrink-0 gap-1 md:mb-2 md:block">
              <div className="hidden px-3 py-1 text-xs font-medium text-slate-600 md:block">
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
              <div className="text-xs text-slate-600">
                {me?.user.role === 'owner' ? '所有者' : '成员'}
              </div>
            </div>
            <button
              onClick={() => logout()}
              className="rounded-md px-2 py-1 text-xs text-slate-600 hover:bg-slate-100"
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
        className="fixed bottom-3 right-3 rounded-full border border-slate-200 bg-white px-3 py-1.5 text-xs text-slate-600 shadow md:hidden"
      >
        退出登录
      </button>
    </div>
  );
}

import { useEffect, useMemo, useState } from 'react';
import { Link, NavLink, useLocation, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AgentSummaryDTO } from '@pilgrim/contracts';
import { useAuth } from '../auth/auth';
import { api } from '../api/client';
import { activatePartnerAndRefresh } from '../partners/partner-actions';
import { cn } from './ui';
import { Icon } from './icons';
import {
  ZONES,
  activeItemForPath,
  visibleNavItems,
  zoneForPath,
} from '../navigation';
import { proactiveSeenKey, readProactiveSeen, writeProactiveSeen } from '../lib/proactive-seen';
import { usePendingCenter } from '../hooks/usePendingCenter';

export default function Layout({ children }: { children: React.ReactNode }) {
  const { me, refresh, logout } = useAuth();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const zone = zoneForPath(location.pathname);
  const activeItem = activeItemForPath(location.pathname, zone);
  const currentZone = ZONES.find((z) => z.key === zone) ?? ZONES[0]!;
  const isOwner = me?.user?.role === 'owner';
  const secondaryItems = visibleNavItems(zone, isOwner);
  const showMobileSecondary = secondaryItems.length > 1;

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

  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [menuOpen]);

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
      setSwitchError(err instanceof Error ? err.message : '切换伙伴失败，请重试');
    } finally {
      setSwitchingId(null);
    }
  };

  const proactiveLatest = useQuery({
    queryKey: ['proactive-latest', currentId],
    enabled: !!me && !!currentId,
    queryFn: () =>
      api.get<{ latest: { id: string; conversationId: string; createdAt: string } | null }>(
        '/proactive/latest',
      ),
    refetchInterval: 30_000,
  });
  // 已读标记按 用户 + 伙伴 隔离；首次读取时兼容迁移旧全局 key（避免 B 伙伴误吞 A 的新消息红点）。
  const seenAt = useMemo(() => {
    if (!me?.user?.id) return null;
    const seen = readProactiveSeen(me.user.id, currentId);
    if (!seen && typeof window !== 'undefined') {
      const legacy = window.localStorage.getItem('companion:proactive-seen');
      if (legacy) {
        writeProactiveSeen(me.user.id, currentId, legacy);
        window.localStorage.removeItem('companion:proactive-seen');
        return legacy;
      }
    }
    return seen;
  }, [me?.user?.id, currentId, proactiveLatest.data?.latest?.createdAt]);
  const latestProactiveAt = proactiveLatest.data?.latest?.createdAt ?? null;
  const showProactiveDot = !!latestProactiveAt && (!seenAt || latestProactiveAt > seenAt);
  // 兼容旧 key 命名（供调试/测试确认按伙伴隔离）。
  void proactiveSeenKey;

  const pending = usePendingCenter({ refetchInterval: 60_000 });
  const pendingData = pending.data;
  const pendingFailed = pending.isError || !!pendingData?.partial;
  const todoCount = pendingData?.total ?? 0;
  const bellLabel = pending.isLoading
    ? '待确认'
    : pending.isError
      ? '待确认事项读取失败'
      : pendingData?.partial
        ? `待确认，${todoCount} 项，部分来源读取失败`
        : todoCount > 0
          ? `待确认，${todoCount} 项等待确认`
          : '待确认，无待处理项';

  const renderBell = (mobile: boolean) => (
    <Link
      to="/proposals"
      data-testid="todo-bell"
      aria-label={bellLabel}
      title={bellLabel}
      className={cn(
        'relative flex items-center justify-center rounded-xl text-slate-600 transition-colors hover:bg-slate-100',
        mobile ? 'h-11 w-11' : 'mt-1 min-h-[44px] gap-2 px-3 py-2 text-sm',
      )}
    >
      <Icon name="bell" className="h-5 w-5" />
      {!mobile && <span>待确认</span>}
      {todoCount > 0 && (
        <span
          className={cn(
            'flex items-center justify-center rounded-full bg-rose-600 font-semibold text-white',
            mobile
              ? 'absolute right-1.5 top-1.5 h-4 min-w-4 px-1 text-[10px]'
              : 'ml-auto min-w-5 px-1.5 py-0.5 text-[11px]',
          )}
        >
          {todoCount > 99 ? '99+' : todoCount}
        </span>
      )}
      {todoCount === 0 && pendingFailed && !mobile && (
        <span className="ml-auto rounded-full bg-amber-100 px-1.5 py-0.5 text-[11px] font-semibold text-amber-900">
          读取失败
        </span>
      )}
      {todoCount === 0 && pendingFailed && mobile && (
        <span className="absolute right-1.5 top-1.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-500 px-1 text-[10px] font-bold text-white">
          !
        </span>
      )}
    </Link>
  );

  const renderAccountMenu = (mobile: boolean) => (
    <div
      role="menu"
      aria-label="账户与伙伴菜单"
      className={cn(
        'w-full rounded-2xl border border-slate-200 bg-white p-2 shadow-xl',
        mobile && 'flex max-h-[calc(100dvh-74px)] flex-col',
      )}
    >
      {activeAgents.length > 0 && (
        <>
          <div className="shrink-0 px-2 py-1 text-[11px] font-medium uppercase tracking-wide text-slate-600">
            切换伙伴
          </div>
          <div className={cn('overflow-y-auto', mobile ? 'min-h-0' : 'max-h-72')}>
            {activeAgents.map((a) => (
              <button
                key={a.id}
                type="button"
                role="menuitemradio"
                aria-checked={a.id === currentId}
                disabled={!!switchingId}
                onClick={() => void pickAgent(a)}
                className={cn(
                  'flex min-h-[44px] w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left text-sm hover:bg-slate-50 disabled:opacity-60',
                  a.id === currentId ? 'bg-brand-50 font-medium text-brand-700' : 'text-slate-700',
                )}
              >
                {a.avatarUrl ? (
                  <img src={a.avatarUrl} alt="" className="h-8 w-8 shrink-0 rounded-full object-cover" />
                ) : (
                  <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-slate-100 text-xs font-semibold text-slate-600">
                    {a.name.slice(0, 1)}
                  </span>
                )}
                <span className="min-w-0 flex-1 truncate">{a.name}</span>
                {switchingId === a.id ? (
                  <span className="text-xs text-slate-500">切换中…</span>
                ) : a.id === currentId ? (
                  <span className="text-xs text-brand-700">当前</span>
                ) : null}
              </button>
            ))}
          </div>
          <div className="my-1 shrink-0 border-t border-slate-100" />
        </>
      )}
      {switchError && (
        <div role="alert" className="mb-1 shrink-0 rounded-lg bg-rose-50 px-2.5 py-1.5 text-xs text-rose-700">
          {switchError}
        </div>
      )}
      {isOwner && (
        <Link
          role="menuitem"
          to="/partners"
          aria-label="管理 / 新建伙伴"
          onClick={() => setMenuOpen(false)}
          className="flex min-h-[44px] shrink-0 items-center gap-2 rounded-xl px-2.5 py-2 text-sm text-slate-700 hover:bg-slate-50"
        >
          <Icon name="user" className="h-4 w-4" /> 伙伴与人格
        </Link>
      )}
      <Link
        role="menuitem"
        to="/companion"
        onClick={() => setMenuOpen(false)}
        className="flex min-h-[44px] shrink-0 items-center gap-2 rounded-xl px-2.5 py-2 text-sm text-slate-700 hover:bg-slate-50"
      >
        <Icon name="book" className="h-4 w-4" /> 查看人物资料
      </Link>
      <Link
        role="menuitem"
        to="/system"
        onClick={() => setMenuOpen(false)}
        className="flex min-h-[44px] shrink-0 items-center gap-2 rounded-xl px-2.5 py-2 text-sm text-slate-700 hover:bg-slate-50"
      >
        <Icon name="settings" className="h-4 w-4" /> 账户与设置
      </Link>
      <div className="my-1 shrink-0 border-t border-slate-100" />
      <button
        type="button"
        role="menuitem"
        data-testid="account-logout"
        onClick={() => {
          setMenuOpen(false);
          logout();
          navigate('/login');
        }}
        className="flex min-h-[44px] w-full shrink-0 items-center gap-2 rounded-xl px-2.5 py-2 text-left text-sm text-rose-700 hover:bg-rose-50"
      >
        <Icon name="logout" className="h-4 w-4" /> 退出登录
      </button>
    </div>
  );

  const activeFor = (to: string) => activeItem === to || (!activeItem && currentZone.home === to);

  return (
    <div className="flex h-full min-h-0 flex-col bg-[#f3f5f9] text-slate-800 md:flex-row">
      {/* 移动端顶部栏：头像=伙伴切换，铃铛=待确认中心；退出仅在头像菜单/设置账户，不悬浮遮挡输入区。 */}
      <header className="relative z-40 flex h-14 shrink-0 items-center justify-between border-b border-slate-200/80 bg-white/95 px-3 backdrop-blur md:hidden">
        <button
          type="button"
          data-testid="partner-switcher"
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={() => setMenuOpen((v) => !v)}
          className="flex min-h-[44px] min-w-0 items-center gap-2 rounded-xl px-1.5 text-left"
        >
          {me?.agent?.avatarUrl ? (
            <img src={me.agent.avatarUrl} alt="" className="h-9 w-9 shrink-0 rounded-full object-cover shadow-sm ring-2 ring-white" />
          ) : (
            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-brand-50 text-sm font-semibold text-brand-700">
              {(me?.agent?.name ?? 'P').slice(0, 1)}
            </span>
          )}
          <span className="min-w-0">
            <span className="block truncate text-sm font-semibold text-slate-900">{me?.agent?.name ?? '尚未创建伙伴'}</span>
            <span className="block truncate text-[11px] text-slate-500">
              {me?.agent?.tagline || 'pilgrim'}
            </span>
          </span>
        </button>
        {renderBell(true)}
      </header>
      {/* 移动端菜单与遮罩必须作为 header 的兄弟节点：header 带 backdrop-blur，会成为 fixed 子元素的包含块，
          导致遮罩只覆盖 header、点击页面其余区域关不掉菜单。 */}
      {menuOpen && (
        <div className="md:hidden">
          <button
            type="button"
            aria-label="关闭菜单"
            className="fixed inset-0 z-40 cursor-default"
            onClick={() => setMenuOpen(false)}
          />
          <div className="fixed inset-x-3 top-[62px] z-50">{renderAccountMenu(true)}</div>
        </div>
      )}

      <aside className="hidden w-64 shrink-0 flex-col border-r border-slate-200/80 bg-white/90 backdrop-blur md:flex">
        <div className="px-3 pt-4">
          <Link to="/chat" className="mb-3 flex items-center gap-2 rounded-lg px-2 py-0.5">
            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-brand-600 text-xs font-bold text-white">
              P
            </span>
            <span className="min-w-0">
              <span className="block text-sm font-semibold leading-tight text-slate-900">pilgrim</span>
              <span className="block text-[11px] leading-tight text-slate-500">朝圣者</span>
            </span>
          </Link>
          <div className="relative">
            <button
              type="button"
              data-testid="partner-switcher"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((v) => !v)}
              className="flex min-h-[52px] w-full items-center gap-2.5 rounded-2xl px-2 py-2 text-left hover:bg-slate-50"
            >
              {me?.agent?.avatarUrl ? (
                <img src={me.agent.avatarUrl} alt="" className="h-10 w-10 shrink-0 rounded-full object-cover shadow-sm" />
              ) : (
                <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-brand-50 text-sm font-semibold text-brand-700">
                  {(me?.agent?.name ?? 'P').slice(0, 1)}
                </span>
              )}
              <div className="min-w-0 flex-1">
                <div className="truncate text-sm font-semibold text-slate-900">{me?.agent?.name ?? '尚未创建伙伴'}</div>
                <div className="truncate text-xs text-slate-500">
                  {me?.agent?.tagline || 'pilgrim · 本地优先陪伴'}
                </div>
              </div>
              <Icon name="chevron-down" className={cn('h-4 w-4 text-slate-500 transition-transform', menuOpen && 'rotate-180')} />
            </button>
            {menuOpen && (
              <>
                <button
                  type="button"
                  aria-label="关闭菜单"
                  className="fixed inset-0 z-40 cursor-default"
                  onClick={() => setMenuOpen(false)}
                />
                <div className="absolute left-3 top-[calc(100%+6px)] z-50 w-72 max-w-[calc(100vw-1.5rem)]">
                  {renderAccountMenu(false)}
                </div>
              </>
            )}
          </div>
          {renderBell(false)}
        </div>

        <nav aria-label="四区主导航" className="mt-3 grid grid-cols-2 gap-1.5 px-3">
          {ZONES.map((z) => (
            <Link
              key={z.key}
              to={z.home}
              data-zone={z.key}
              aria-current={zone === z.key ? 'page' : undefined}
              className={cn(
                'flex min-h-[44px] items-center gap-2 rounded-xl px-3 py-2 text-sm transition-colors',
                zone === z.key
                  ? 'bg-brand-50 font-semibold text-brand-700'
                  : 'text-slate-600 hover:bg-slate-100/80',
              )}
            >
              <Icon name={z.icon} className="h-4 w-4 shrink-0" />
              <span className="truncate">{z.label}</span>
              {z.key === 'companion' && showProactiveDot && (
                <span className="ml-auto h-2 w-2 rounded-full bg-rose-500" title="有新的主动消息" />
              )}
            </Link>
          ))}
        </nav>

        <nav aria-label={`${currentZone.label}二级导航`} className="mt-4 flex-1 overflow-y-auto border-t border-slate-100 px-3 py-3">
          <div className="px-2 pb-1.5 text-[11px] font-medium uppercase tracking-wider text-slate-500">
            {currentZone.label}
          </div>
          <div className="space-y-0.5">
            {secondaryItems.map((item) => {
              const isActive = activeFor(item.to);
              return (
                <NavLink
                  key={item.to}
                  to={item.to}
                  aria-current={isActive ? 'page' : undefined}
                  title={item.desc}
                  className={cn(
                    'flex min-h-[44px] items-center rounded-xl px-3 py-2 text-sm transition-colors',
                    isActive ? 'bg-slate-100 font-medium text-slate-900' : 'text-slate-600 hover:bg-slate-50',
                  )}
                >
                  <span className="truncate">{item.label}</span>
                </NavLink>
              );
            })}
          </div>
        </nav>

        <div className="border-t border-slate-100 px-3 py-3">
          <Link to="/system" className="flex min-h-[44px] items-center gap-2 rounded-xl px-2 py-1.5 hover:bg-slate-50">
            <span className="flex h-8 w-8 items-center justify-center rounded-full bg-slate-100 text-xs font-semibold text-slate-600">
              {(me?.user.username ?? 'U').slice(0, 1).toUpperCase()}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm text-slate-700">{me?.user.username}</span>
              <span className="block text-[11px] text-slate-500">{isOwner ? '所有者' : '成员'}</span>
            </span>
            <Icon name="chevron-right" className="h-4 w-4 text-slate-400" />
          </Link>
        </div>
      </aside>

      <main className="min-w-0 flex-1 overflow-y-auto px-0 pb-[calc(72px+env(safe-area-inset-bottom))] pt-2 md:p-6 md:pb-6">
        <div className="mx-auto h-full w-full max-w-6xl px-3 md:px-0">
          {showMobileSecondary && (
            <div className="mb-3 md:hidden">
              {location.pathname !== currentZone.home && (
                <div className="mb-2">
                  <Link
                    to={currentZone.home}
                    className="inline-flex items-center gap-1.5 rounded-lg px-1 py-1 text-xs font-medium text-brand-700"
                  >
                    <Icon name="arrow-left" className="h-4 w-4" />
                    返回{currentZone.label}首页
                  </Link>
                </div>
              )}
              <nav aria-label="移动端二级导航" className="pilgrim-scroll-x flex max-w-full gap-1.5 pb-0.5">
                {secondaryItems.map((item) => {
                  const isActive = activeFor(item.to);
                  return (
                    <NavLink
                      key={item.to}
                      to={item.to}
                      aria-current={isActive ? 'page' : undefined}
                      className={cn(
                        'flex min-h-[44px] shrink-0 items-center whitespace-nowrap rounded-full border px-3.5 py-1.5 text-sm transition-colors',
                        isActive
                          ? 'border-brand-200 bg-brand-50 font-semibold text-brand-700'
                          : 'border-slate-200 bg-white text-slate-600',
                      )}
                    >
                      {item.label}
                    </NavLink>
                  );
                })}
              </nav>
            </div>
          )}
          {children}
        </div>
      </main>

      {/* 移动端四区底栏：固定高度 + 安全区，退出入口不在底栏/不悬浮于输入区。 */}
      <nav
        aria-label="移动端四区主导航"
        className="fixed inset-x-0 bottom-0 z-30 grid grid-cols-4 border-t border-slate-200 bg-white/95 pb-[env(safe-area-inset-bottom)] backdrop-blur md:hidden"
      >
        {ZONES.map((z) => (
          <Link
            key={z.key}
            to={z.home}
            data-zone={z.key}
            aria-current={zone === z.key ? 'page' : undefined}
            className={cn(
              'relative flex min-h-[56px] flex-col items-center justify-center gap-0.5 px-1 py-1.5 text-[11px]',
              zone === z.key ? 'font-semibold text-brand-700' : 'text-slate-500',
            )}
          >
            <Icon name={z.icon} className="h-5 w-5" />
            <span>{z.label}</span>
            {z.key === 'companion' && showProactiveDot && (
              <span className="absolute right-[28%] top-2 h-1.5 w-1.5 rounded-full bg-rose-500" />
            )}
          </Link>
        ))}
      </nav>
    </div>
  );
}
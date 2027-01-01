import { SettingsTheme } from '../pages/Preferences';
import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { AgentSummaryDTO } from '@pilgrim/contracts';
import { useAuth } from '../auth/auth';
import { api } from '../api/client';
import { activatePartnerAndRefresh } from '../partners/partner-actions';
import { cn, Modal } from './ui';
import { Icon } from './icons';
import {
  ZONES,
  activeItemForPath,
  visibleNavItems,
  zoneForPath,
} from '../navigation';
import { proactiveSeenKey, readProactiveSeen, writeProactiveSeen } from '../lib/proactive-seen';
import { usePendingCenter } from '../hooks/usePendingCenter';

type ThemeMode = 'light' | 'dark';
function initialTheme(): ThemeMode {
  try {
    const saved = window.localStorage.getItem('pilgrim:theme');
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    /* ignore unavailable storage */
  }
  try {
    return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

/**
 * Pilgrim v2 shell. The three-zone information architecture and every host
 * function (partner switch, account/logout, pending bell, collapse, theme,
 * secondary tabs) are unchanged; only the presentation now comes from the
 * delivered `design/` tokens and components.
 */
export default function Layout({ children }: { children: React.ReactNode }) {
  const { me, refresh, logout } = useAuth();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const location = useLocation();
  const [menuOpen, setMenuOpen] = useState(false);
  const [theme, setTheme] = useState<ThemeMode>(initialTheme);
  const [collapsed, setCollapsed] = useState(() => {
    try {
      return window.localStorage.getItem('pilgrim:sidebar-collapsed') === '1';
    } catch {
      return false;
    }
  });
  const [isMobile, setIsMobile] = useState(() => {
    try {
      return window.matchMedia('(max-width: 767px)').matches;
    } catch {
      return false;
    }
  });
  const [switchingId, setSwitchingId] = useState<string | null>(null);
  const [switchError, setSwitchError] = useState<string | null>(null);
  const zone = zoneForPath(location.pathname);
  const isGlobalPending = location.pathname === '/proposals' || location.pathname === '/todos';
  const activeZone = isGlobalPending ? null : zone;
  const activeItem = activeItemForPath(location.pathname, zone);
  const currentZone = ZONES.find((z) => z.key === zone) ?? ZONES[0]!;
  const isOwner = me?.user?.role === 'owner';
  const secondaryItems = visibleNavItems(zone, isOwner);
  const showSecondary = zone==='world';
  const isChat = location.pathname === '/chat' || location.pathname.startsWith('/chat/');

  useEffect(() => {
    try {
      window.localStorage.setItem('pilgrim:sidebar-collapsed', collapsed ? '1' : '0');
    } catch {
      /* ignore unavailable storage */
    }
  }, [collapsed]);

  useEffect(() => {
    try {
      window.localStorage.setItem('pilgrim:theme', theme);
    } catch {
      /* ignore unavailable storage */
    }
  }, [theme]);

  useEffect(() => {
    let mq: MediaQueryList;
    try {
      mq = window.matchMedia('(max-width: 767px)');
    } catch {
      return;
    }
    const sync = () => setIsMobile(mq.matches);
    sync();
    mq.addEventListener?.('change', sync);
    return () => mq.removeEventListener?.('change', sync);
  }, []);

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

  const renderBell = (compact: boolean) => (
    <Link
      to="/proposals"
      data-testid="todo-bell"
      aria-label={bellLabel}
      title={bellLabel}
      aria-current={isGlobalPending ? 'page' : undefined}
      className={cn('bell', compact ? 'bell-compact' : '')}
    >
      <Icon name="bell" className="glyph" />
      <span className="navlabel">{compact ? '待确认' : '待确认'}</span>
      {todoCount > 0 && <b>{todoCount > 99 ? '99+' : todoCount}</b>}
      {todoCount === 0 && pendingFailed && !compact && (
        <span className="tag amber" style={{ marginLeft: 'auto' }}>
          读取失败
        </span>
      )}
      {todoCount === 0 && pendingFailed && compact && <b>!</b>}
    </Link>
  );

  const renderAccountMenu = () => (
    <div role="menu" aria-label="账户与伙伴菜单" className="account-menu">
      <div className="menu-user">
        <span className="menu-avatar" aria-hidden>
          {(me?.user.username ?? 'U').slice(0, 1).toUpperCase()}
        </span>
        <span className="grow">
          <strong style={{ display: 'block', fontSize: 14 }}>{me?.user.username}</strong>
          <span className="muted" style={{ fontSize: 12 }}>
            {isOwner ? '所有者' : '成员'}
          </span>
        </span>
      </div>
      <hr />
      {activeAgents.length > 0 && (
        <>
          <div className="menu-section-label">切换伙伴</div>
          <div className="menu-scroll">
            {activeAgents.map((a) => (
              <button
                key={a.id}
                type="button"
                role="menuitemradio"
                aria-checked={a.id === currentId}
                disabled={!!switchingId}
                onClick={() => void pickAgent(a)}
              >
                {a.avatarUrl ? (
                  <img src={a.avatarUrl} alt="" className="menu-avatar" />
                ) : (
                  <span className="menu-avatar" aria-hidden>
                    {a.name.slice(0, 1)}
                  </span>
                )}
                <span className="grow ellipsis">{a.name}</span>
                {switchingId === a.id ? (
                  <span className="muted" style={{ fontSize: 12 }}>切换中…</span>
                ) : a.id === currentId ? (
                  <span className="tag blue">当前</span>
                ) : null}
              </button>
            ))}
          </div>
          <hr />
        </>
      )}
      {switchError && (
        <div role="alert" className="notice red" style={{ margin: '4px 2px', fontSize: 12 }}>
          {switchError}
        </div>
      )}
      {isOwner && (
        <Link role="menuitem" to="/partners" aria-label="管理 / 新建伙伴" onClick={() => setMenuOpen(false)}>
          <Icon name="user" className="glyph" /> 伙伴与人格
        </Link>
      )}
      <Link role="menuitem" to="/companion" onClick={() => setMenuOpen(false)}>
        <Icon name="book" className="glyph" /> 查看人物资料
      </Link>
      <Link role="menuitem" to="/system" onClick={() => setMenuOpen(false)}>
        <Icon name="settings" className="glyph" /> 账户与设置
      </Link>
      <hr />
      <button
        type="button"
        role="menuitem"
        data-testid="account-logout"
        className="menu-danger"
        onClick={() => {
          setMenuOpen(false);
          logout();
          navigate('/login');
        }}
      >
        <Icon name="logout" className="glyph" /> 退出登录
      </button>
    </div>
  );

  const activeFor = (to: string) => activeItem === to || (!activeItem && currentZone.home === to);

  const onTabsKeyDown = (e: React.KeyboardEvent<HTMLElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const links = Array.from(e.currentTarget.querySelectorAll<HTMLAnchorElement>('a[href]')).filter(
      (a) => !a.hasAttribute('disabled'),
    );
    if (links.length === 0) return;
    const current = links.indexOf(document.activeElement as HTMLAnchorElement);
    let next = current;
    if (e.key === 'ArrowRight') next = current < 0 ? 0 : (current + 1) % links.length;
    if (e.key === 'ArrowLeft') next = current <= 0 ? links.length - 1 : current - 1;
    if (e.key === 'Home') next = 0;
    if (e.key === 'End') next = links.length - 1;
    if (next >= 0 && next < links.length) {
      e.preventDefault();
      links[next]?.focus();
    }
  };

  const avatar = me?.agent?.avatarUrl ? (
    <img src={me.agent.avatarUrl} alt="" className="who-avatar" />
  ) : (
    <span className="who-avatar" aria-hidden>
      {(me?.agent?.name ?? 'P').slice(0, 1)}
    </span>
  );

  return (
    <div className="pui" data-theme={theme}>
      <div className={cn('desk', collapsed && 'collapsed')}>
        <aside className="sidebar">
          <div className="logo-top row">
            <Link to="/chat" title="pilgrim 首页" className="logo">
              <span className="brandmark" aria-hidden>
                <svg viewBox="0 0 36 36" width="34" height="34" fill="none">
                  <path d="M8 27 15 8h9l5 5-3 9H15l2-5h5l1-4h-5l-5 14Z" fill="currentColor"/>
                  <path d="M19 25h8l-1.5 4h-8z" fill="#ff7584"/>
                </svg>
              </span>
              <strong>pilgrim</strong>
              <span className="sr-only"> pilgrim 首页</span>
            </Link>
            <button
              type="button"
              aria-label={collapsed ? '展开侧栏' : '折叠侧栏'}
              title={collapsed ? '展开侧栏' : '折叠侧栏'}
              onClick={() => setCollapsed((v) => !v)}
              className="tool collapse"
            >
              <Icon name="arrow-left" className={cn('glyph', collapsed && 'rotate-180')} />
            </button>
          </div>

          <div className="who-wrap">
            <button
              type="button"
              data-testid={isMobile ? undefined : 'partner-switcher'}
              aria-haspopup="dialog"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen(true)}
              className="who"
            >
              {avatar}
              <span className="who-copy grow">
                <b>{me?.agent?.name ?? '尚未创建伙伴'}</b>
                <small>{me?.agent?.tagline || '切换伙伴'}</small>
              </span>
              <Icon name="chevron-down" className="glyph" />
              <span className="sr-only">切换伙伴 {me?.agent?.name ?? '尚未创建伙伴'}</span>
            </button>
          </div>

          <nav aria-label="主导航">
            {ZONES.map((z) => (
              <Link
                key={z.key}
                to={z.home}
                data-zone={z.key}
                aria-label={z.label}
                title={z.label}
                aria-current={activeZone === z.key ? 'page' : undefined}
              >
                <Icon name={z.icon} className="glyph" />
                <span className="navlabel ellipsis">{z.label}</span>
                {z.key === 'companion' && showProactiveDot && (
                  <span className="proactive-dot" title="有新的主动消息" />
                )}
              </Link>
            ))}
          </nav>

          <div className="lower">
            {renderBell(false)}
            <button
              type="button"
              className="theme"
              aria-label={theme === 'dark' ? '浅色模式' : '深色模式'}
              title={theme === 'dark' ? '浅色模式' : '深色模式'}
              onClick={() => setTheme((t) => (t === 'dark' ? 'light' : 'dark'))}
            >
              <Icon name={theme==='dark'?'sun':'moon'} className="glyph" />
              <span className="label">{theme === 'dark' ? '浅色模式' : '深色模式'}</span>
            </button>
            <Link to="/system" title="账户与设置" className="user">
              <span className="menu-avatar" aria-hidden>
                {(me?.user.username ?? 'U').slice(0, 1).toUpperCase()}
              </span>
              <span className="user-copy grow">
                <span>{me?.user.username}</span>
                <span>{isOwner ? '所有者' : '成员'}</span>
              </span>
              <Icon name="chevron-right" className="glyph" />
              <span className="sr-only">账户与设置</span>
            </Link>
          </div>
        </aside>

        <main className={isChat?'conversation-shell':undefined}>
          <header className="mobile">
            <button
              type="button"
              data-testid={isMobile ? 'partner-switcher' : undefined}
              aria-haspopup="dialog"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen(true)}
              className="mobile-brand" aria-label={`切换伙伴 · ${me?.agent?.name??"尚未创建伙伴"}`}
            >
              {me?.agent?.avatarUrl ? (
                <img src={me.agent.avatarUrl} alt="" className="who-avatar" />
              ) : (
                <span className="face">{ (me?.agent?.name ?? 'P').slice(0, 1) }</span>
              )}
              <span className="mobile-copy">
                <strong>{me?.agent?.name ?? '尚未创建伙伴'}</strong>
                <small>{me?.agent?.tagline || 'pilgrim'}</small>
              </span>
            </button>
            <span className="grownav" />
            {renderBell(true)}
          </header>

          {showSecondary && (
            <div className="tabline desktop-tabs">
              <nav
                aria-label="内容区二级导航"
                className="subnav"
                onKeyDown={onTabsKeyDown}
              >
                {secondaryItems.map((item) => {
                  const isActive = activeFor(item.to);
                  return (
                    <Link
                      key={item.to}
                      to={item.to}
                      className={isActive ? 'active' : undefined}
                      aria-current={isActive ? 'page' : undefined}
                      title={item.desc}
                    >
                      {item.label}
                    </Link>
                  );
                })}
              </nav>
            </div>
          )}

          {showSecondary && (
            <div className="mobile-tabs">
              <nav
                aria-label="移动端二级导航"
                className="subnav"
                onKeyDown={onTabsKeyDown}
              >
                {secondaryItems.map((item) => {
                  const isActive = activeFor(item.to);
                  return (
                    <Link
                      key={item.to}
                      to={item.to}
                      className={isActive ? 'active' : undefined}
                      aria-current={isActive ? 'page' : undefined}
                      title={item.desc}
                    >
                      {item.label}
                    </Link>
                  );
                })}
              </nav>
            </div>
          )}

          <div className={isChat ? 'chatframe' : 'scroll'}>
            <div className={isChat ? 'full' : 'page stack'}>
              {zone==='settings'&&location.pathname!=='/preferences'&&<Link className="settings-back" to="/preferences"><Icon name="arrow-left" className="glyph"/>全部设置</Link>}
              <SettingsTheme.Provider value={{dark:theme==='dark',toggle:()=>setTheme(t=>t==='dark'?'light':'dark')}}>{children}</SettingsTheme.Provider>
            </div>
          </div>
        </main>
      </div>

      <nav aria-label="移动端主导航" className="mobilenav">
        {ZONES.map((z) => (
          <Link
            key={z.key}
            to={z.home}
            data-zone={z.key}
            aria-current={activeZone === z.key ? 'page' : undefined}
          >
            <Icon name={z.icon} className="glyph" />
            <span>{z.label}</span>
            {z.key === 'companion' && showProactiveDot && <span className="proactive-dot" />}
          </Link>
        ))}
      </nav>

      {menuOpen && (
        <Modal open={menuOpen} title="伙伴与账户" size="sm" onClose={() => setMenuOpen(false)}>
          {renderAccountMenu()}
        </Modal>
      )}
    </div>
  );
}

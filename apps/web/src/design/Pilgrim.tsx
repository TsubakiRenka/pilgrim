import React, { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  ZONES,
  zoneForPath,
  activeItemForPath,
  visibleNavItems,
  type ZoneKey,
  type NavItem,
} from '../navigation';
import type { View, Topic } from './model';
import { Button, Glyph, Face, Tool, Modal, State } from './kit';
import { Chat } from './Chat';
import { Library } from './Media';
import { Life, Journal, Memories } from './Life';
import { Plugins, Preferences, Privacy } from './Settings';
import { NetworkPage } from './Network';
import './design.css';
const topics: Record<string, Topic> = {
  '/growth': 'today',
  '/interests': 'interests',
  '/knowledge': 'questions',
  '/goals': 'goals',
  '/growth/moments': 'moments',
  '/memories/experiences': 'experiences',
  '/relationship': 'relationship',
  '/audit': 'audit',
  '/todos': 'pending',
};
function page(path: string, v: View) {
  if (topics[path]) return <Life {...v} topic={topics[path]} />;
  switch (path) {
    case '/chat':
      return <Chat {...v} />;
    case '/settings/media':
    case '/memories/album':
      return <Library {...v} album={path === '/memories/album'} />;
    case '/memories':
      return <Memories {...v} />;
    case '/growth/diary':
      return <Journal {...v} />;
    case '/plugins':
      return <Plugins {...v} />;
    case '/consents':
      return <Privacy {...v} />;
    case '/settings/network':
      return <NetworkPage {...v} />;
    case '/settings':
    case '/partners':
    case '/system':
      return <Preferences {...v} path={path} />;
    default:
      return <State kind="empty" text="此页面由原有路由处理。" />;
  }
}
export function tabs(zone: ZoneKey, owner: boolean) {
  const items: NavItem[] = visibleNavItems(zone, owner)
    .filter((a) => owner || a.to !== '/growth/diary')
    .map((a) => ({
      ...a,
      label: a.to === '/growth/diary' ? '日记' : a.to === '/settings/media' ? '媒体库' : a.label,
    }));
  // The sample has its own favourites collection. The host hides the album
  // shortcut until it can provide the same favourite-only query.
  if (zone === 'memories' && !items.some(i=>i.to==='/memories/album'))
    items.push({to:'/memories/album',label:'相册'});
  if (zone === 'world') {
    const goals = items.findIndex((i) => i.to === '/goals');
    if (goals !== -1) items.splice(goals + 1, 0, ...items.splice(goals, 1));
    if (!items.some(i=>i.to==='/growth/moments')) items.push({ to: '/growth/moments', label: '成长' });
  }
  if (zone === 'settings' && owner && !items.some(i=>i.to==='/settings/network'))
    items.splice(3, 0, { to: '/settings/network', label: '网络与代理', ownerOnly: true });
  return items;
}
export type ScreenState = 'loading' | 'empty' | 'error' | 'unauthorized' | 'disabled';
export function Boundary({ state, retry }: { state: ScreenState; retry?: () => void }) {
  return (
    <State
      kind={state}
      retry={state === 'error' ? retry : undefined}
      text={
        {
          loading: '正在读取…',
          empty: '这里暂时没有内容。',
          error: '读取失败，请检查连接后重试。',
          unauthorized: '当前账户没有查看权限。',
          disabled: '这项功能尚未启用。',
        }[state]
      }
    />
  );
}
export function Pilgrim({
  data: d,
  port: p,
  pathname,
  theme,
  toggle,
  utility,
  state,
  extension,
}: View & {
  pathname: string;
  theme: 'light' | 'dark';
  toggle: () => void;
  utility?: ReactNode;
  state?: ScreenState;
  extension?: ReactNode;
}) {
  const [narrow, resize] = useState(() => window.innerWidth < 768);
  useEffect(() => {
    const onResize = () => resize(window.innerWidth < 768);
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);
  const [index, expand] = useState(false),
    [account, show] = useState(false),
    nav = useRef<HTMLDivElement>(null);
  const zone = zoneForPath(pathname),
    all = tabs(zone, d.owner),
    pending = pathname === '/todos';
  const path = pending
    ? pathname
    : (tabs(zone, true).find((i) => i.to === pathname)?.to ??
      activeItemForPath(pathname, zone) ??
      pathname);
  const allowed = pending || all.some((i) => i.to === path),
    chat = path === '/chat' && !extension;
  useEffect(() => {
    show(false);
    nav.current?.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest', inline: 'center' });
  }, [pathname]);
  const bell = (
    <button className="bell" aria-label={'待确认 ' + d.pendingCount} onClick={() => p.go('/todos')}>
      <Glyph name="bell" />
      <span>待确认</span>
      {d.pendingCount > 0 && <b>{d.pendingCount}</b>}
    </button>
  );
  const appearance = (
    <button className="theme" onClick={toggle}>
      <Glyph name={theme === 'light' ? 'sparkles' : 'world'} />
      {theme === 'light' ? '深色模式' : '浅色模式'}
    </button>
  );
  return (
    <div className="pui" data-theme={theme}>
      <div className="desk">
        <aside className="sidebar">
          <div className="logo">
            <svg width="32" viewBox="0 0 32 32" fill="none">
              <rect width="32" height="32" rx="10" fill="currentColor" />
              <path
                d="M6 22l8-14 4 7m-5 7 7-11 6 11H13Z"
                stroke="white"
                strokeWidth="2"
                strokeLinejoin="round"
                strokeLinecap="round"
              />
              <circle cx="24" cy="7" r="1.7" fill="white" />
            </svg>
            <strong>pilgrim</strong>
          </div>
          <button className="who" onClick={() => show(true)}>
            <Face name={d.partner} url={d.avatar} />
            <b className="grow">{d.partner}</b>
            <Glyph name="chevron-down" />
          </button>
          <nav aria-label="主导航">
            {ZONES.map((z) => (
              <button
                key={z.key}
                onClick={() => p.go(z.home)}
                aria-current={zone === z.key && !pending && !extension ? 'page' : undefined}
              >
                <Glyph name={z.icon} />
                {z.label}
              </button>
            ))}
          </nav>
          <div className="lower">
            {bell}
            {appearance}
            {!narrow && utility}
            <button className="user" onClick={() => show(true)}>
              <Glyph name="user" />
              <span className="grow">{d.account}</span>
              <Glyph name="more" />
            </button>
          </div>
        </aside>
        <main>
          <header className="mobile">
            <button className="line" onClick={() => show(true)}>
              <Glyph name="user" />
              pilgrim
            </button>
            <div className="grow" />
            {narrow && utility}
            {bell}
          </header>
          {!pending && !extension && all.length > 1 && (
            <div className="tabline">
              <div className="subnav" ref={nav}>
                {all.map((i) => (
                  <button
                    aria-current={i.to === path ? 'page' : undefined}
                    key={i.to}
                    onClick={() => p.go(i.to)}
                  >
                    {i.label}
                  </button>
                ))}
              </div>
              <Tool name="chevron-down" title="全部子页" onClick={() => expand(true)} />
            </div>
          )}
          {index && (
            <Modal title="全部子页" close={() => expand(false)}>
              {all.map((i) => (
                <Button
                  key={i.to}
                  variant={i.to === path ? 'primary' : 'secondary'}
                  onClick={() => {
                    expand(false);
                    p.go(i.to);
                  }}
                >
                  {i.label}
                </Button>
              ))}
            </Modal>
          )}
          <div className={chat ? 'chatframe' : 'scroll'} key={pathname}>
            <div className={chat ? 'full' : 'page stack'}>
              {extension ??
                (!allowed ? (
                  <Boundary state="unauthorized" />
                ) : state ? (
                  <Boundary state={state} retry={p.retry} />
                ) : (
                  page(path, { data: d, port: p })
                ))}
            </div>
          </div>
        </main>
      </div>
      {account && (
        <Modal title="伙伴与账户" close={() => show(false)}>
          <div className="line">
            <Face name={d.partner} url={d.avatar} />
            <h2>{d.partner}</h2>
          </div>
          {d.partnerSwitch}
          {appearance}
          <Button
            onClick={() => {
              show(false);
              p.go('/system');
            }}
          >
            账户与安全
          </Button>
          {d.accountActions}
        </Modal>
      )}
    </div>
  );
}

import { createContext, useContext } from 'react';
import { Link } from 'react-router-dom';
import { useAuth } from '../auth/auth';
import { Icon, type IconName } from '../components/icons';
import { visibleNavItems } from '../navigation';

export const SettingsTheme = createContext({ dark: false, toggle: (): void => {} });
const icons: Record<string, IconName> = {
  '/system': 'user',
  '/settings': 'sparkles',
  '/plugins': 'plugin',
  '/consents': 'shield',
  '/settings/media': 'volume',
  '/settings/network': 'world',
  '/audit': 'settings',
};

export function Preferences() {
  const { me } = useAuth();
  const { dark, toggle } = useContext(SettingsTheme);
  const items = visibleNavItems('settings', me?.user.role === 'owner');
  const partner = items.find((i) => i.to === '/partners');
  const arrow = <Icon name="chevron-right" className="glyph" />;
  const group = (paths: string[]) => {
    const rows = paths.flatMap((path) => items.filter((i) => i.to === path));
    return rows.length ? (
      <section className="preference-group">
        {rows.map((item) => (
          <Link key={item.to} to={item.to}>
            <Icon name={icons[item.to] ?? 'settings'} className="glyph" />
            <span>{item.to === '/audit' ? '高级管理' : item.label}</span>
            {arrow}
          </Link>
        ))}
      </section>
    ) : null;
  };
  return (
    <div className="stack settings-index">
      <h1>设置</h1>
      <div className="settings-home">
        {partner && (
          <div className="stack">
            <Link to={partner.to} className="settings-partner">
              {me?.agent?.avatarUrl ? (
                <img src={me.agent.avatarUrl} alt="" />
              ) : (
                <span className="partner-initial">{me?.agent?.name.slice(0, 1) || '+'}</span>
              )}
              <div>
                <strong>{me?.agent?.name || '添加伙伴'}</strong>
                <div className="muted-sm">{partner.label}</div>
              </div>
              {arrow}
            </Link>
            {group(['/settings', '/plugins', '/consents'])}
          </div>
        )}
        <div className="stack">
          {group(['/system', '/settings/media', '/settings/network', '/audit'])}
          <section className="preference-group">
            <button type="button" role="switch" aria-checked={dark} onClick={toggle}>
              <Icon name="moon" className="glyph" />
              <span>深色模式</span>
              <span className="theme-toggle" aria-hidden />
            </button>
          </section>
        </div>
      </div>
    </div>
  );
}

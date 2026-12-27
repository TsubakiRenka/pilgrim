import type { IconName } from './components/icons';

/**
 * M15.3.1 四区导航单一登记表：主导航、二级导航、旧地址兼容与所属区域都从这里读取。
 * 新增页面时先在此登记，再由 App.tsx / Layout.tsx 消费，避免多处导航漂移。
 */
export type ZoneKey = 'companion' | 'world' | 'memories' | 'settings';

export interface NavItem {
  to: string;
  label: string;
  /** 旧地址/别名；保留深链可达并高亮同一二级入口。 */
  aliases?: string[];
  /** 入口说明，用于二级导航与移动端下拉的辅助说明。 */
  desc?: string;
  ownerOnly?: boolean;
  /** 动态路由/兼容内部页不在导航列表中展示，也不参与高亮抢占。 */
  hidden?: boolean;
}

export interface NavZone {
  key: ZoneKey;
  label: string;
  icon: IconName;
  home: string;
  items: NavItem[];
}

export const ZONES: NavZone[] = [
  {
    key: 'companion',
    label: '陪伴',
    icon: 'chat',
    home: '/chat',
    items: [
      { to: '/chat', label: '对话', desc: '与当前伙伴聊天、语音或视频会话、发送附件与切换形象' },
      { to: '/chat/:id?', label: '对话（指定会话）', hidden: true },
    ],
  },
  {
    key: 'world',
    label: '她的世界',
    icon: 'world',
    home: '/growth',
    items: [
      { to: '/growth', label: '今天', desc: '她今天真实经历的事、正在做的事与当天日记' },
      { to: '/interests', label: '兴趣', desc: '她最近感兴趣的领域与探索进展' },
      { to: '/goals', label: '目标', desc: '她想完成的事、计划时机与进展' },
      { to: '/knowledge', label: '探索', desc: '读到的资料、学到的内容与正在探索的问题' },
      { to: '/growth/diary', label: '日记与成长', desc: '按时间回看她的日记、变化与相处偏好' },
      { to: '/growth/moments', label: '成长瞬间', desc: '从真实经历中归纳的成长、证据与不确定性' },
    ],
  },
  {
    key: 'memories',
    label: '共同回忆',
    icon: 'memories',
    home: '/memories',
    items: [
      { to: '/memories', label: '她的记忆', desc: '按日期、类型与关键词查找她记住的事' },
      { to: '/memories/experiences', label: '共同经历', desc: '按事件发生时间回看一起经历的事' },
      { to: '/memories/album', label: '相册', desc: '你们保存下来的照片与图片', hidden: true },
      { to: '/relationship', label: '关系与约定', desc: '当前关系、沟通约定、暂停联系与历史变化' },
    ],
  },
  {
    key: 'settings',
    label: '设置',
    icon: 'settings',
    home: '/system',
    items: [
      { to: '/system', label: '账户与安全', desc: '账户信息、退出登录与修改密码' },
      { to: '/partners', label: '伙伴与人格', desc: '伙伴资料、人设、形象与主动行为', ownerOnly: true },
      { to: '/settings', label: '模型与能力', aliases: ['/capabilities'], desc: '默认模型服务、用途与高级路由', ownerOnly: true },
      { to: '/plugins', label: '插件中心', aliases: ['/channels'], desc: '安装插件、连接账号和管理能力', ownerOnly: true },
      { to: '/consents', label: '权限与隐私', aliases: ['/privacy', '/actions'], desc: '授权同意、操作记录与隐私数据' },
      { to: '/settings/media', label: '媒体与设备', desc: '管理照片、语音与设备接入', ownerOnly: true },
      { to: '/settings/network', label: '网络与代理', desc: '模型连接与路线的代理分配、订阅、Mihomo 与旧代理迁移', ownerOnly: true },
      { to: '/audit', label: '高级系统管理', aliases: ['/ops'], desc: '审计、运行任务、费用与备份恢复', ownerOnly: true },
    ],
  },
];

/** 旧地址 → 新地址/所属区域映射（前进后退与深链保留时用于高亮）。 */
export const LEGACY_ROUTE_ZONE: Record<string, ZoneKey> = {
  '/': 'companion',
  '/chat': 'companion',
  '/growth': 'world',
  '/growth/diary': 'world',
  '/growth/moments': 'world',
  '/companion': 'settings',
  '/interests': 'world',
  '/goals': 'world',
  '/knowledge': 'world',
  '/proposals': 'companion',
  '/todos': 'companion',
  '/memories': 'memories',
  '/relationship': 'memories',
  '/partners': 'settings',
  '/system': 'settings',
  '/settings': 'settings',
  '/settings/media': 'settings',
  '/settings/network': 'settings',
  '/capabilities': 'settings',
  '/plugins': 'settings',
  '/channels': 'settings',
  '/consents': 'settings',
  '/actions': 'settings',
  '/privacy': 'settings',
  '/audit': 'settings',
  '/ops': 'settings',
};

export function zoneForPath(pathname: string): ZoneKey {
  const first = `/${pathname.split('/').filter(Boolean)[0] ?? ''}`;
  return LEGACY_ROUTE_ZONE[first === '/' ? '/' : first] ?? 'companion';
}

/**
 * 动态路由（如 /chat/:id?）只用于兼容/深链归属，不参与高亮抢占：
 * 优先匹配精确静态路径，再匹配别名，避免 /chat/123 抢走 /chat 或因隐藏项导致高亮丢失。
 */
export function activeItemForPath(pathname: string, zone: ZoneKey): string | null {
  const items = ZONES.find((z) => z.key === zone)?.items ?? [];
  const visible = items.filter((i) => !i.hidden);
  const sorted = [...visible].sort((a, b) => b.to.length - a.to.length);
  for (const item of sorted) {
    if (item.to.includes(':')) continue;
    if (pathname === item.to || pathname.startsWith(`${item.to}/`)) return item.to;
    if (item.aliases?.some((a) => pathname === a || pathname.startsWith(`${a}/`))) return item.to;
  }
  return null;
}

/** 当前角色可见的静态二级导航项。 */
export function visibleNavItems(zone: ZoneKey, isOwner: boolean): NavItem[] {
  const def = ZONES.find((z) => z.key === zone);
  return (def?.items ?? []).filter((i) => !i.hidden && (!i.ownerOnly || isOwner));
}

/** 当前区域默认打开的二级页面（用于侧栏无匹配时）。 */
export function zoneOfItem(to: string): ZoneKey | null {
  for (const z of ZONES) if (z.items.some((i) => i.to === to)) return z.key;
  return null;
}
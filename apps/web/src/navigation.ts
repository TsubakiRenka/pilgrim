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
      { to: '/chat', label: '对话', desc: '与当前伙伴聊天、语音/视频会话、附件与形象模式' },
      { to: '/chat/:id?', label: '对话（指定会话）', hidden: true },
    ],
  },
  {
    key: 'world',
    label: '她的世界',
    icon: 'world',
    home: '/growth',
    items: [
      { to: '/growth', label: '她的今天', desc: '今天的时间线、近期兴趣、日记摘要与未完成计划；含日记与成长' },
      { to: '/companion', label: '人物资料', desc: '只读查看伙伴资料；编辑与版本管理在伙伴与人格设置中' },
      { to: '/interests', label: '兴趣档案', desc: '伙伴观察到的兴趣、阶段与证据来源' },
      { to: '/goals', label: '目标与计划', desc: '目标来源、规划时机、成功条件与资源预算' },
      { to: '/knowledge', label: '知识与探索', desc: '资料来源、知识条目、探索主题、证据、反例与失效保留期' },
      { to: '/proposals', label: '待确认中心', aliases: ['/todos'], desc: '成长提案、操作请求与社交草稿等待确认' },
    ],
  },
  {
    key: 'memories',
    label: '共同回忆',
    icon: 'memories',
    home: '/memories',
    items: [
      { to: '/memories', label: '回忆时间线', desc: '按日期、关键词、类型、状态筛选；反查原对话与照片，支持删除' },
      { to: '/relationship', label: '关系与约定', desc: '关系状态的自然语言说明、沟通约定与暂停/结束确认' },
    ],
  },
  {
    key: 'settings',
    label: '设置',
    icon: 'settings',
    home: '/system',
    items: [
      { to: '/system', label: '设置首页', desc: '账户、伙伴与系统设置的统一入口' },
      { to: '/partners', label: '伙伴与人格', desc: '伙伴列表、资料人设、形象与声音、主动行为设置', ownerOnly: true },
      { to: '/plugins', label: '插件中心', aliases: ['/channels'], desc: '插件目录、安装向导、连接与能力路由覆盖', ownerOnly: true },
      { to: '/settings', label: '模型与能力', aliases: ['/capabilities'], desc: '服务连接、模型与默认路由、插件覆盖、预算用量', ownerOnly: true },
      { to: '/consents', label: '权限与隐私', aliases: ['/privacy', '/actions'], desc: '授权、操作历史与隐私删除' },
      { to: '/audit', label: '高级系统管理', aliases: ['/ops'], desc: '审计、运行日志、任务、死信、费用与备份', ownerOnly: true },
    ],
  },
];

/** 旧地址 → 新地址/所属区域映射（前进后退与深链保留时用于高亮）。 */
export const LEGACY_ROUTE_ZONE: Record<string, ZoneKey> = {
  '/': 'companion',
  '/chat': 'companion',
  '/growth': 'world',
  '/companion': 'world',
  '/interests': 'world',
  '/goals': 'world',
  '/knowledge': 'world',
  '/proposals': 'world',
  '/todos': 'world',
  '/memories': 'memories',
  '/relationship': 'memories',
  '/partners': 'settings',
  '/system': 'settings',
  '/settings': 'settings',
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
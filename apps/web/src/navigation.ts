/**
 * M15.1 四区导航单一登记表：主导航、二级导航、旧地址兼容与所属区域都从这里读取。
 * 新增页面时先在此登记，再由 App.tsx / Layout.tsx 消费，避免多处导航漂移。
 */
export type ZoneKey = 'companion' | 'world' | 'memories' | 'settings';

export interface NavItem {
  to: string;
  label: string;
  /** 旧地址/别名；保留深链可达并高亮同一二级入口。 */
  aliases?: string[];
  /** 兼容入口共享同一组件/数据源：别名渲染同一路由元素。 */
  desc?: string;
  ownerOnly?: boolean;
}

export interface NavZone {
  key: ZoneKey;
  label: string;
  icon: string;
  home: string;
  items: NavItem[];
}

export const ZONES: NavZone[] = [
  {
    key: 'companion',
    label: '陪伴',
    icon: '◌',
    home: '/chat',
    items: [
      { to: '/chat', label: '对话', desc: '与当前伙伴聊天、语音/视频会话与附件' },
      { to: '/chat/:id?', label: '对话（指定会话）' },
    ],
  },
  {
    key: 'world',
    label: '她的世界',
    icon: '✦',
    home: '/growth',
    items: [
      { to: '/growth', label: '近期动态', desc: '近期经历、关注、目标与变化；含成长时间线' },
      { to: '/companion', label: '个人资料', desc: '身份与人设卡查看、编辑、版本差异与回滚' },
      { to: '/interests', label: '兴趣', desc: '兴趣证据与来源' },
      { to: '/goals', label: '目标', desc: '目标成功条件与预算' },
      { to: '/knowledge', label: '知识与探索', desc: '资料、条目、研究问题、结论、反例与失效' },
      { to: '/proposals', label: '成长提案', aliases: ['/todos'], desc: '等待确认的变更' },
    ],
  },
  {
    key: 'memories',
    label: '共同回忆',
    icon: '❖',
    home: '/memories',
    items: [
      { to: '/memories', label: '长期记忆', desc: '按日期、关键词、类型、状态筛选；反查原对话与照片' },
      { to: '/relationship', label: '关系与偏好', desc: '沟通约定、生效范围、待批准与历史版本' },
    ],
  },
  {
    key: 'settings',
    label: '设置',
    icon: '⚙',
    home: '/system',
    items: [
      { to: '/system', label: '设置首页' },
      { to: '/settings', label: '模型与连接', aliases: ['/capabilities'], ownerOnly: true },
      { to: '/partners', label: '伙伴管理', ownerOnly: true },
      { to: '/plugins', label: '插件与设备', aliases: ['/channels'], ownerOnly: true },
      { to: '/consents', label: '授权管理', aliases: ['/actions'], desc: '授权同意与操作/确认中心' },
      { to: '/privacy', label: '隐私与数据' },
      { to: '/audit', label: '运行与用量', aliases: ['/ops'], ownerOnly: true },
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

export function activeItemForPath(pathname: string, zone: ZoneKey): string | null {
  const items = ZONES.find((z) => z.key === zone)?.items ?? [];
  const sorted = [...items].sort((a, b) => b.to.length - a.to.length);
  for (const item of sorted) {
    if (item.to.includes(':')) {
      const prefix = item.to.split('/:')[0]!;
      if (prefix !== '/' && pathname.startsWith(prefix)) return item.to;
      continue;
    }
    if (pathname === item.to || pathname.startsWith(`${item.to}/`)) return item.to;
    if (item.aliases?.some((a) => pathname === a || pathname.startsWith(`${a}/`))) return item.to;
  }
  return null;
}

/** 当前区域默认打开的二级页面（用于侧栏无匹配时）。 */
export function zoneOfItem(to: string): ZoneKey | null {
  for (const z of ZONES) if (z.items.some((i) => i.to === to)) return z.key;
  return null;
}
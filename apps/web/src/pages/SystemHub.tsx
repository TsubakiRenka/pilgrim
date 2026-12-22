import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/auth';
import { Card, InfoBanner, PageHeader } from '../components/ui';
import { Icon, type IconName } from '../components/icons';
import { AccountSecurityCard } from './Settings';

const ENTRIES: Array<{
  to: string;
  title: string;
  desc: string;
  ownerOnly: boolean;
  icon: IconName;
  group: 'daily' | 'advanced';
}> = [
  { to: '/consents', title: '权限与隐私', desc: '查看与撤回授权同意；操作确认与历史记录统一进入待确认中心。', ownerOnly: false, icon: 'shield', group: 'daily' },
  { to: '/privacy', title: '隐私与数据', desc: '导出/删除任务、删除回执与数据保留范围。', ownerOnly: false, icon: 'lock', group: 'daily' },
  { to: '/relationship', title: '关系与约定', desc: '关系状态、沟通约定、暂停联系与历史版本。', ownerOnly: false, icon: 'heart', group: 'daily' },
  { to: '/partners', title: '伙伴与人格', desc: '伙伴列表、资料查看/编辑、形象与声音、主动行为设置。', ownerOnly: true, icon: 'user', group: 'daily' },
  { to: '/plugins', title: '插件中心', desc: '插件目录、安装向导、连接与能力路由覆盖、实例维护。', ownerOnly: true, icon: 'plugin', group: 'daily' },
  { to: '/settings', title: '模型与能力', desc: '服务连接、模型与默认路由、插件覆盖、预算用量。', ownerOnly: true, icon: 'model', group: 'daily' },
  { to: '/audit', title: '高级系统管理', desc: '审计日志、健康状态、备份、恢复演练与危险操作确认。', ownerOnly: true, icon: 'sliders', group: 'advanced' },
  { to: '/ops', title: '运行与费用', desc: '后台任务、死信队列、默认预算与模型费用分项。', ownerOnly: true, icon: 'clock', group: 'advanced' },
];

export default function SystemHub() {
  const { me, logout } = useAuth();
  const navigate = useNavigate();
  const isOwner = me?.user.role === 'owner';
  const entries = ENTRIES.filter((e) => !e.ownerOnly || isOwner);
  const daily = entries.filter((e) => e.group === 'daily');
  const advanced = entries.filter((e) => e.group === 'advanced');
  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="设置"
        title="设置"
        description={`${me?.user.username ?? ''} · 账户安全、伙伴与人格、模型能力、插件、权限隐私与高级系统管理。`}
      />
      {!isOwner && (
        <p className="text-sm leading-6 text-slate-600" data-testid="member-settings-note">
          成员账户可查看授权与隐私数据、对话和个人回忆；模型连接、插件设备、伙伴管理与运行用量仅所有者可访问。
        </p>
      )}

      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-brand-50 text-sm font-semibold text-brand-700">
              {(me?.user.username ?? 'U').slice(0, 1).toUpperCase()}
            </span>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-slate-900">账户</div>
              <div className="mt-0.5 truncate text-xs text-slate-600">
                {me?.user.username} · {me?.user.role === 'owner' ? '所有者' : '成员'} · 当前伙伴 {me?.agent?.name ?? '未选择'}
              </div>
            </div>
          </div>
          <button
            type="button"
            data-testid="settings-logout"
            onClick={() => {
              logout();
              navigate('/login');
            }}
            className="inline-flex min-h-[44px] items-center gap-1.5 rounded-xl border border-rose-200 bg-white px-4 text-sm text-rose-700 hover:bg-rose-50"
          >
            <Icon name="logout" className="h-4 w-4" /> 退出登录
          </button>
        </div>
      </Card>

      <AccountSecurityCard />

      <section className="space-y-3">
        <h2 className="text-sm font-semibold text-slate-900">日常设置</h2>
        <div className="grid gap-3 sm:grid-cols-2">
          {daily.map((e) => (
            <Link
              key={e.to}
              to={e.to}
              className="flex items-start gap-3 rounded-2xl border border-slate-200/90 bg-white p-4 shadow-sm transition-colors hover:border-brand-200 hover:bg-brand-50/30"
            >
              <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-slate-100 text-slate-600">
                <Icon name={e.icon} className="h-4 w-4" />
              </span>
              <span className="min-w-0">
                <span className="block text-sm font-semibold text-slate-900">{e.title}</span>
                <span className="mt-1 block text-xs leading-5 text-slate-600">{e.desc}</span>
              </span>
            </Link>
          ))}
        </div>
      </section>

      {advanced.length > 0 && (
        <section className="space-y-3">
          <h2 className="text-sm font-semibold text-slate-900">高级系统管理</h2>
          <div className="grid gap-3 sm:grid-cols-2">
            {advanced.map((e) => (
              <Link
                key={e.to}
                to={e.to}
                className="flex items-start gap-3 rounded-2xl border border-slate-200/90 bg-white p-4 shadow-sm transition-colors hover:border-brand-200 hover:bg-brand-50/30"
              >
                <span className="mt-0.5 flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-amber-50 text-amber-800">
                  <Icon name={e.icon} className="h-4 w-4" />
                </span>
                <span className="min-w-0">
                  <span className="block text-sm font-semibold text-slate-900">{e.title}</span>
                  <span className="mt-1 block text-xs leading-5 text-slate-600">{e.desc}</span>
                </span>
              </Link>
            ))}
          </div>
        </section>
      )}

      <InfoBanner tone="gray">
        <div className="flex items-start gap-2">
          <Icon name="sparkles" className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            <strong>关于 pilgrim</strong> · 本地优先的陪伴型 AI。语音/视频会话依赖浏览器授权与真实 provider；测试提供方（fake/local）与真实模型效果分开标注，未实现或未授权的真实平台能力不会显示为可用。
          </span>
        </div>
      </InfoBanner>
    </div>
  );
}
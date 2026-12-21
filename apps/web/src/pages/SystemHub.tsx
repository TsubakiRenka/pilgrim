import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/auth';
import { Card, PageHeader } from '../components/ui';

const ENTRIES = [
  { to: '/consents', title: '授权管理', desc: '查看与撤回授权同意；所有写入操作由服务端强制校验权限。', ownerOnly: false },
  { to: '/privacy', title: '隐私与数据', desc: '导出/删除任务、删除回执与数据保留范围。', ownerOnly: false },
  { to: '/settings', title: '模型与连接', desc: '账户安全、Provider 连接、模型能力与本地部署连接。', ownerOnly: true },
  { to: '/plugins', title: '插件与设备', desc: '插件、高级渠道与已配对设备；未开放渠道不再显示占位。', ownerOnly: true },
  { to: '/audit', title: '运行与用量', desc: '只读审计、后台任务、死信、健康状态、费用分项与恢复演练。', ownerOnly: true },
  { to: '/partners', title: '伙伴管理', desc: '创建、切换与管理伙伴及人设卡。', ownerOnly: true },
  { to: '/relationship', title: '行为策略与关系约定', desc: '沟通偏好、关系边界、生效范围与历史版本。', ownerOnly: false },
];

export default function SystemHub() {
  const { me, logout } = useAuth();
  const navigate = useNavigate();
  const isOwner = me?.user.role === 'owner';
  const entries = ENTRIES.filter((e) => !e.ownerOnly || isOwner);
  return (
    <div className="space-y-5">
      <PageHeader
        title="设置"
        description={`${me?.user.username ?? ''} · 账户隐私、模型连接、伙伴设备、行为策略、权限操作与运行用量。`}
      />
      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-sm font-semibold text-slate-800">账户</div>
            <div className="mt-0.5 text-xs text-slate-500">
              {me?.user.username} · {me?.user.role === 'owner' ? '所有者' : '成员'} · 当前伙伴 {me?.agent?.name ?? '未选择'}
            </div>
          </div>
          <button
            type="button"
            data-testid="settings-logout"
            onClick={() => {
              logout();
              navigate('/login');
            }}
            className="min-h-[44px] rounded-xl border border-rose-200 bg-white px-4 text-sm text-rose-700 hover:bg-rose-50"
          >
            退出登录
          </button>
        </div>
      </Card>
      {!isOwner && (
          <p className="mt-3 text-xs text-slate-500" data-testid="member-settings-note">
            成员账户可查看授权与隐私数据、对话和个人回忆；模型连接、插件设备、伙伴管理与运行用量仅所有者可访问。
          </p>
        )}
        <div className="grid gap-3 sm:grid-cols-2">
        {entries.map((e) => (
          <Link
            key={e.to}
            to={e.to}
            className="block rounded-2xl border border-slate-200/80 bg-white p-4 transition-colors hover:border-sky-200 hover:bg-sky-50/40"
          >
            <div className="text-sm font-semibold text-slate-800">{e.title}</div>
            <p className="mt-1 text-xs leading-relaxed text-slate-500">{e.desc}</p>
          </Link>
        ))}
      </div>
      <Card>
        <div className="text-sm font-semibold text-slate-800">关于与版本</div>
        <p className="mt-1 text-xs text-slate-500">
          pilgrim · 本地优先的陪伴型 AI。语音会话/视频会话依赖浏览器授权与真实 provider；未实现的能力不会在此显示为可用。
        </p>
      </Card>
    </div>
  );
}
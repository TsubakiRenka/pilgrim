import { useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/auth';
import { Card, PageHeader } from '../components/ui';
import { Icon } from '../components/icons';
import { AccountSecurityCard } from './Settings';

export default function SystemHub() {
  const { me, logout } = useAuth();
  const navigate = useNavigate();
  const isOwner = me?.user?.role === 'owner';
  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow="设置"
        title="账户与安全"
        description="查看当前账户、修改密码或退出登录。其他设置可从上方的设置分类进入。"
      />
      {!isOwner && (
        <p className="text-sm leading-6 text-slate-600" data-testid="member-settings-note">
          当前为成员账户，可管理自己的账户安全、已授权范围与隐私数据；伙伴、模型与插件设置仅所有者可访问。
        </p>
      )}

      <Card>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-full bg-brand-50 text-sm font-semibold text-brand-700">
              {(me?.user.username ?? 'U').slice(0, 1).toUpperCase()}
            </span>
            <div className="min-w-0">
              <div className="text-sm font-semibold text-slate-900">{me?.user.username}</div>
              <div className="mt-0.5 truncate text-xs text-slate-600">
                {isOwner ? '所有者' : '成员'} · 当前伙伴 {me?.agent?.name ?? '未选择'}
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
            className="inline-flex min-h-[40px] items-center gap-1.5 rounded-lg border border-rose-200 bg-white px-3.5 text-sm text-rose-700 hover:bg-rose-50"
          >
            <Icon name="logout" className="h-4 w-4" /> 退出登录
          </button>
        </div>
      </Card>

      <AccountSecurityCard />
    </div>
  );
}

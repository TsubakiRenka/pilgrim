import { useNavigate } from 'react-router-dom';
import { useAuth } from '../auth/auth';
import { Button, Card, PageHeader } from '../components/ui';
import { Icon } from '../components/icons';
import { AccountSecurityCard } from './Settings';

export default function SystemHub() {
  const { me, logout } = useAuth();
  const navigate = useNavigate();
  const isOwner = me?.user?.role === 'owner';
  return (
    <div className="stack">
      <PageHeader
        eyebrow="设置"
        title="账户与安全"
        description="查看当前账户、修改密码或退出登录。其他设置可从上方的设置分类进入。"
      />
      {!isOwner && (
        <p className="muted-sm" data-testid="member-settings-note">
          当前为成员账户，可管理自己的账户安全、已授权范围与隐私数据；伙伴、模型与插件设置仅所有者可访问。
        </p>
      )}

      <Card>
        <div className="account-row">
          <div className="account-row">
            <span className="account-avatar">
              {(me?.user.username ?? 'U').slice(0, 1).toUpperCase()}
            </span>
            <div className="min-w-0">
              <div className="subtitle">{me?.user.username}</div>
              <div className="muted-xs truncate">
                {isOwner ? '所有者' : '成员'} · 当前伙伴 {me?.agent?.name ?? '未选择'}
              </div>
            </div>
          </div>
          <Button
            type="button"
            variant="danger"
            data-testid="settings-logout"
            onClick={() => {
              logout();
              navigate('/login');
            }}
          >
            <Icon name="logout" className="h-4 w-4" /> 退出登录
          </Button>
        </div>
      </Card>

      <AccountSecurityCard />
      <p className="muted-sm">pilgrim · M15.6</p>
    </div>
  );
}

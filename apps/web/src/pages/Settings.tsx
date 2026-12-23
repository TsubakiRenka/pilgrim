import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { ChangePasswordRequest } from '@pilgrim/contracts';
import { api } from '../api/client';
import { useAuth } from '../auth/auth';
import { ModelCapabilitiesPanel } from './ModelCapabilities';
import { MediaManager } from '../components/MediaManager';
import {
  Badge,
  Button,
  Card,
  ErrorText,
  Field,
  InfoBanner,
  Input,
  PageHeader,
  SectionHeader,
} from '../components/ui';
import { Icon } from '../components/icons';

export default function Settings() {
  return (
    <div className="space-y-5">
      <PageHeader title="模型与能力" description="添加模型服务商，选择她在不同场合使用的能力。" />
      <ModelCapabilitiesPanel />
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1 border-t border-slate-200 pt-3 text-sm text-brand-700">
        <span className="text-xs text-slate-500">相关设置：</span>
        <Link to="/plugins" className="underline-offset-2 hover:underline">插件能力</Link>
        <Link to="/consents" className="underline-offset-2 hover:underline">授权与隐私</Link>
        <Link to="/ops" className="underline-offset-2 hover:underline">运行与费用</Link>
        <Link to="/audit" className="underline-offset-2 hover:underline">操作记录</Link>
      </div>
    </div>
  );
}

export function AccountSecurityCard() {
  const { me } = useAuth();
  const [pw, setPw] = useState({ current: '', next: '', confirm: '' });
  const [pwMsg, setPwMsg] = useState<unknown>(null);
  const [pwBusy, setPwBusy] = useState(false);

  const changePassword = async () => {
    setPwMsg(null);
    if (pw.next.length < 10) {
      setPwMsg(new Error('新密码至少 10 位'));
      return;
    }
    if (pw.next !== pw.confirm) {
      setPwMsg(new Error('两次输入的新密码不一致'));
      return;
    }
    setPwBusy(true);
    try {
      const body: ChangePasswordRequest = {
        currentPassword: pw.current,
        newPassword: pw.next,
      };
      await api.post('/auth/password', body);
      setPw({ current: '', next: '', confirm: '' });
      setPwMsg('密码已更新');
    } catch (e) {
      setPwMsg(e);
    } finally {
      setPwBusy(false);
    }
  };

  return (
    <Card className="space-y-3">
      <SectionHeader
        icon="lock"
        title="账户与安全"
        description="定期更新密码，保护你的账户安全。"
      />
      {typeof pwMsg === 'string' ? (
        <div role="status" className="rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-sm text-emerald-800">
          {pwMsg}
        </div>
      ) : (
        <ErrorText error={pwMsg} />
      )}
      <div className="grid gap-3 md:grid-cols-3">
        <Field label="当前密码">
          <Input
            type="password"
            value={pw.current}
            onChange={(e) => setPw((s) => ({ ...s, current: e.target.value }))}
            autoComplete="current-password"
          />
        </Field>
        <Field label="新密码（至少 10 位）">
          <Input
            type="password"
            value={pw.next}
            onChange={(e) => setPw((s) => ({ ...s, next: e.target.value }))}
            autoComplete="new-password"
          />
        </Field>
        <Field label="确认新密码">
          <Input
            type="password"
            value={pw.confirm}
            onChange={(e) => setPw((s) => ({ ...s, confirm: e.target.value }))}
            autoComplete="new-password"
          />
        </Field>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Button variant="secondary" onClick={changePassword} loading={pwBusy}>
          更新密码
        </Button>
        <span className="text-xs text-slate-500">当前登录账户：{me?.user.username}</span>
      </div>
    </Card>
  );
}


export function SettingsMedia() {
  return (
    <div className="space-y-4">
      <PageHeader
        eyebrow="设置"
        title="媒体与设备"
        description="管理你们保存的照片、语音和视频记录；删除前会先告诉你会影响哪些内容。"
      />
      <MediaManager />
    </div>
  );
}

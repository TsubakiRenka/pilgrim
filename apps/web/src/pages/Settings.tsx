import { useState } from 'react';
import { Link } from 'react-router-dom';
import type { ChangePasswordRequest } from '@pilgrim/contracts';
import { api } from '../api/client';
import { useAuth } from '../auth/auth';
import { ModelCapabilitiesPanel } from './ModelCapabilities';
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

const STEPS = [
  { href: '#model-connections', title: '1. 服务连接', desc: '配置一次服务地址、适配器与加密密钥；密钥只写不回显。' },
  { href: '#model-routes', title: '2. 模型与默认路由', desc: '按能力绑定主连接、模型与回退链，并设置合规默认路由。' },
  { href: '#model-capabilities', title: '3. 能力总览', desc: '查看各能力的默认路由、可用性与处理地点。' },
  { href: '#model-operations', title: '4. 操作能力', desc: '查看与模型调用相关的操作策略与用途绑定。' },
] as const;

export default function Settings() {
  return (
    <div className="space-y-5">
      <PageHeader
        eyebrow="设置 · 模型与能力"
        title="模型与能力"
        description="从服务连接、模型列表到默认路由与预算用量，统一管理现有能力路由；不新增 M15.4 业务。"
      />

      <InfoBanner tone="blue">
        插件在调用模型时默认继承系统默认路由，也可以在「插件中心 → 实例 → 能力路由绑定」中覆盖为禁止使用、使用系统默认或指定路由。
        <strong> 禁止使用不会回退默认路由。</strong> 本地/云端处理地点、未知价格与实际费用会分别标明；fake/local 提供方只用于测试，不代表真实模型效果已验证。
      </InfoBanner>

      <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
        {STEPS.map((step) => (
          <a
            key={step.href}
            href={step.href}
            className="group rounded-2xl border border-slate-200 bg-white p-4 shadow-sm transition-colors hover:border-brand-200"
          >
            <div className="flex items-center justify-between">
              <span className="text-sm font-semibold text-slate-900">{step.title}</span>
              <Icon name="chevron-right" className="h-4 w-4 text-slate-400 transition-transform group-hover:translate-x-0.5" />
            </div>
            <p className="mt-1.5 text-xs leading-5 text-slate-600">{step.desc}</p>
          </a>
        ))}
      </div>

      <div className="grid gap-3 md:grid-cols-2">
        <Card className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <Icon name="plugin" className="h-4 w-4 text-brand-700" /> 插件覆盖
              <Badge tone="gray">按插件实例</Badge>
            </div>
            <p className="mt-1 text-xs leading-5 text-slate-600">
              在插件详情中为每个能力选择禁止、系统默认或指定路由；三态绑定与解析结果以插件预检为准。
            </p>
          </div>
          <Link to="/plugins" className="text-sm font-medium text-brand-700 underline">
            前往插件中心
          </Link>
        </Card>
        <Card className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2 text-sm font-semibold text-slate-900">
              <Icon name="sliders" className="h-4 w-4 text-brand-700" /> 预算与用量
              <Badge tone="amber">高级</Badge>
            </div>
            <p className="mt-1 text-xs leading-5 text-slate-600">
              费用分项、未知费用调用、默认目标预算与审计记录归入高级系统管理，不占用日常对话主界面。
            </p>
          </div>
          <div className="flex items-center gap-3">
            <Link to="/audit" className="text-sm font-medium text-brand-700 underline">
              审计
            </Link>
            <Link to="/ops" className="text-sm font-medium text-brand-700 underline">
              运行与费用
            </Link>
          </div>
        </Card>
      </div>

      <ModelCapabilitiesPanel />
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
        description="修改密码与账户信息归入账户设置，不再混在模型连接中。"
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
        <span className="text-xs text-slate-600">当前登录用户：{me?.user.username}</span>
      </div>
    </Card>
  );
}
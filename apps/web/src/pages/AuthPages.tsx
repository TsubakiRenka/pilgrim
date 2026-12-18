import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { setupRequestSchema, type SetupRequest, type AuthPayload } from '@companion/contracts';
import { useAuth } from '../auth/auth';
import { Button, Field, Input, ErrorText } from '../components/ui';

/** B3：URLSearchParams.get 已解码一次，不再二次 decode；仅允许站内绝对路径，防开放重定向。 */
function safeNext(raw: string | null): string {
  if (!raw) return '/chat';
  if (raw.startsWith('/') && !raw.startsWith('//') && !raw.startsWith('/\\')) return raw;
  return '/chat';
}

function AuthShell({
  title,
  subtitle,
  children,
}: {
  title: string;
  subtitle: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex min-h-full items-center justify-center bg-gradient-to-br from-indigo-50 via-white to-sky-50 p-4">
      <div className="w-full max-w-sm rounded-2xl border border-slate-200 bg-white p-8 shadow-lg">
        <div className="mb-6 text-center">
          <div className="mb-2 text-4xl">🌱</div>
          <h1 className="text-xl font-semibold text-slate-800">{title}</h1>
          <p className="mt-1 text-sm text-slate-500">{subtitle}</p>
        </div>
        {children}
      </div>
    </div>
  );
}

export function Setup() {
  const navigate = useNavigate();
  const { applySession } = useAuth();
  const [username, setUsername] = useState('owner');
  const [agentName, setAgentName] = useState('小伴');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);

  const status = useQuery({
    queryKey: ['auth-status'],
    queryFn: () => api.get<{ initialized: boolean }>('/auth/status'),
  });

  useEffect(() => {
    if (status.data?.initialized) navigate('/login', { replace: true });
  }, [status.data, navigate]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    // FIX-01/19：与后端共享同一份校验规则（用户名 ≥3、密码 ≥10、必填 agentName）。
    const parsed = setupRequestSchema.safeParse({ username, password, agentName } satisfies SetupRequest);
    if (!parsed.success) {
      setError(new Error(parsed.error.issues[0]?.message ?? '输入不合法'));
      return;
    }
    if (password !== confirm) {
      setError(new Error('两次输入的密码不一致'));
      return;
    }
    setLoading(true);
    try {
      const data = await api.post<AuthPayload>('/auth/setup', parsed.data);
      applySession(data);
      navigate('/chat', { replace: true });
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthShell title="初始化你的实例" subtitle="创建唯一的所有者账号，数据保存在本机">
      <form onSubmit={submit} className="space-y-4">
        <ErrorText error={error} />
        <Field label="管理员用户名" hint="至少 3 位，仅支持字母、数字、下划线、点和连字符">
          <Input value={username} onChange={(e) => setUsername(e.target.value)} required />
        </Field>
        <Field label="伙伴名称" hint="你的 AI 伙伴的显示名称，之后可由身份提案调整">
          <Input
            value={agentName}
            onChange={(e) => setAgentName(e.target.value)}
            placeholder="例如：小伴"
            required
          />
        </Field>
        <Field label="登录密码" hint="至少 10 位，建议使用密码管理器生成">
          <Input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            autoComplete="new-password"
            required
          />
        </Field>
        <Field label="确认密码">
          <Input
            type="password"
            value={confirm}
            onChange={(e) => setConfirm(e.target.value)}
            required
          />
        </Field>
        <Button type="submit" loading={loading} className="w-full">
          创建并进入
        </Button>
      </form>
    </AuthShell>
  );
}

export function Login() {
  const navigate = useNavigate();
  const [params] = useSearchParams();
  const { applySession, me } = useAuth();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [loading, setLoading] = useState(false);

  const status = useQuery({
    queryKey: ['auth-status'],
    queryFn: () => api.get<{ initialized: boolean }>('/auth/status'),
  });

  useEffect(() => {
    if (me) navigate(safeNext(params.get('next')), { replace: true });
    else if (status.data && !status.data.initialized)
      navigate('/setup', { replace: true });
  }, [me, status.data, navigate, params]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const data = await api.post<AuthPayload>('/auth/login', { username, password });
      applySession(data);
      const next = safeNext(params.get('next'));
      navigate(next, { replace: true });
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthShell title="欢迎回来" subtitle="登录以继续与你的伙伴对话">
      <form onSubmit={submit} className="space-y-4">
        <ErrorText error={error} />
        <Field label="用户名">
          <Input
            value={username}
            autoFocus
            onChange={(e) => setUsername(e.target.value)}
            required
          />
        </Field>
        <Field label="密码">
          <Input
            type="password"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            required
          />
        </Field>
        <Button type="submit" loading={loading} className="w-full">
          登录
        </Button>
      </form>
    </AuthShell>
  );
}

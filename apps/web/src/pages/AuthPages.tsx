import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { setupRequestSchema, type SetupRequest, type AuthPayload } from '@pilgrim/contracts';
import { useAuth } from '../auth/auth';
import { Button, Field, Input, ErrorText } from '../components/ui';

/** B3：URLSearchParams.get 已解码一次，不再二次 decode；仅允许站内绝对路径，防开放重定向。 */
function safeNext(raw: string | null): string {
  if (!raw) return '/chat';
  if (raw.startsWith('/') && !raw.startsWith('//') && !raw.startsWith('/\\')) return raw;
  return '/chat';
}

function authTheme(): 'light' | 'dark' {
  try {
    const saved = window.localStorage.getItem('pilgrim:theme');
    if (saved === 'dark' || saved === 'light') return saved;
  } catch {
    /* ignore */
  }
  return typeof window !== 'undefined' && window.matchMedia('(prefers-color-scheme: dark)').matches
    ? 'dark'
    : 'light';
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
    <div className="pui auth-page" data-theme={authTheme()}>
      <main className="auth-card panel">
        <div className="auth-brand">
          <span className="brandmark" aria-hidden>P</span>
          <strong>pilgrim</strong>
        </div>
        <div className="auth-intro">
          <h1>{title}</h1>
          <p className="muted">{subtitle}</p>
        </div>
        {children}
      </main>
      <p className="auth-foot muted">本地优先 · 数据保存在你的实例</p>
    </div>
  );
}

export function Setup() {
  const navigate = useNavigate();
  const { applySession } = useAuth();
  const [username, setUsername] = useState('owner');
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
    // 与后端共享同一份校验规则（用户名 ≥3、密码 ≥10）；伙伴在初始化后单独创建。
    const parsed = setupRequestSchema.safeParse({ username, password } satisfies SetupRequest);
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
      navigate('/partners?onboarding=1', { replace: true });
    } catch (err) {
      setError(err);
    } finally {
      setLoading(false);
    }
  };

  return (
    <AuthShell title="初始化你的实例" subtitle="创建唯一的所有者账号，数据保存在本机">
      <form onSubmit={submit} className="stack">
        <ErrorText error={error} />
        <Field label="管理员用户名" hint="至少 3 位，仅支持字母、数字、下划线、点和连字符">
          <Input value={username} onChange={(e) => setUsername(e.target.value)} required />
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
    if (me) {
      // applySession 会立刻刷新 me；这里与 submit 使用同一落点，避免无伙伴成员被默认 next=/chat 抢先跳走。
      const target = me.agent
        ? safeNext(params.get('next'))
        : me.user.role === 'owner'
          ? '/partners?onboarding=1'
          : '/system';
      navigate(target, { replace: true });
    } else if (status.data && !status.data.initialized) {
      navigate('/setup', { replace: true });
    }
  }, [me, status.data, navigate, params]);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setLoading(true);
    try {
      const data = await api.post<AuthPayload>('/auth/login', { username, password });
      applySession(data);
      if (!data.agent) {
        // 成员没有创建伙伴权限，不能引导到 owner-only 的 /partners 引导页。
        navigate(data.user.role === 'owner' ? '/partners?onboarding=1' : '/system', { replace: true });
        return;
      }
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
      <form onSubmit={submit} className="stack">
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

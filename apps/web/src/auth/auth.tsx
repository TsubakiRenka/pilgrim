import React, { createContext, useContext, useEffect } from 'react';
import { Link, Navigate } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, setCsrfToken, setActiveAgentId } from '../api/client';
import { Spinner } from '../components/ui';
import { Icon } from '../components/icons';
import { clearAllChatDrafts } from '../lib/chat-drafts';

export interface Me {
  user: { id: string; username: string; role: string };
  tenantId: string;
  agent: { id: string; name: string; avatarUrl?: string | null; tagline?: string | null } | null;
  csrfToken: string;
}

interface AuthCtx {
  me: Me | null;
  isLoading: boolean;
  refresh: () => Promise<Me | undefined>;
  applySession: (data: Me) => void;
  logout: () => Promise<void>;
}

const Ctx = createContext<AuthCtx | null>(null);

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: ['me'],
    queryFn: () => api.get<Me>('/auth/me'),
    retry: false,
    staleTime: 60_000,
  });

  useEffect(() => {
    if (query.data?.csrfToken) setCsrfToken(query.data.csrfToken);
    setActiveAgentId(query.data?.agent?.id ?? null);
  }, [query.data]);

  // 任意业务请求返回 401 时清理登录态。
  // F-13：彻底清空查询缓存以防旧伙伴数据闪烁；随后立即把 ['me'] 置为 null（保留该查询缓存项且 staleTime 内不重取），
  // 避免移除正被 AuthProvider 观察的 ['me'] 查询导致 401 → clear → refetch → 401 死循环。
  useEffect(() => {
    const onUnauth = () => {
      setCsrfToken(null);
      setActiveAgentId(null);
      void qc.cancelQueries();
      qc.clear();
      qc.setQueryData(['me'], null);
      clearAllChatDrafts();
    };
    window.addEventListener('companion:unauthorized', onUnauth);
    return () => window.removeEventListener('companion:unauthorized', onUnauth);
  }, [qc]);

  const applySession = (data: Me) => {
    setCsrfToken(data.csrfToken);
    setActiveAgentId(data.agent?.id ?? null);
    qc.setQueryData(['me'], data);
  };

  const logout = async () => {
    try {
      await api.post('/auth/logout');
    } catch {
      // 即使接口失败也清理本地状态。
    }
    setCsrfToken(null);
    setActiveAgentId(null);
    qc.clear();
    clearAllChatDrafts();
    window.location.href = '/login';
  };

  return (
    <Ctx.Provider
      value={{
        me: query.data ?? null,
        isLoading: query.isLoading,
        refresh: query.refetch as unknown as () => Promise<Me | undefined>,
        applySession,
        logout,
      }}
    >
      {children}
    </Ctx.Provider>
  );
}

export function useAuth() {
  const ctx = useContext(Ctx);
  if (!ctx) throw new Error('useAuth 必须在 AuthProvider 内使用');
  return ctx;
}

export function RequireOwner({ children }: { children: React.ReactNode }) {
  const { me, isLoading } = useAuth();
  if (isLoading)
    return (
      <div className="center-state">
        <Spinner text="正在验证账户权限…" />
      </div>
    );
  if (!me || me.user.role !== 'owner') {
    return (
      <div className="center-state">
        <div role="alert" data-testid="owner-only-denied" className="panel stack owner-denied">
          <span className="state-icon" aria-hidden>
            <Icon name="lock" className="glyph" />
          </span>
          <div>
            <h1>仅所有者可访问此页面</h1>
            <p className="muted">
              当前账户是普通成员，不能查看或修改仅所有者可配置的模型连接、伙伴管理、插件设备与运行设置。
              你仍可使用对话、回忆、个人资料与已开放给你的授权只读页面。
            </p>
          </div>
          <Link to="/system" className="btn primary">
            返回设置首页
          </Link>
        </div>
      </div>
    );
  }
  return <>{children}</>;
}

export function RequireAuth({ children }: { children: React.ReactNode }) {
  const { me, isLoading } = useAuth();
  if (isLoading)
    return (
      <div className="center-state">
        <Spinner text="正在验证登录状态…" />
      </div>
    );
  if (!me) {
    // 用路由跳转回到登录页并保留来源（避免整页刷新导致重复探测）。
    const next = encodeURIComponent(window.location.pathname + window.location.search);
    return <Navigate to={`/login?next=${next}`} replace />;
  }
  return <>{children}</>;
}

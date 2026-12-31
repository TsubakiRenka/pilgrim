import { WorkbenchChatSettings } from './WorkbenchChatSettings';
import { CameraConnection } from './CameraConnection';
import { WorkbenchAccess } from './WorkbenchDesk';
import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from '../api/client';
import { useAuth } from '../auth/auth';

interface Status {
  connected: boolean;
  stored: boolean;
  origin: string | null;
}
const path = '/workbench/expense';
export function WorkbenchConnection() {
  const { me } = useAuth();
  if (me?.user.role !== 'owner' || !me.agent) return null;
  return <ExpenseForm key={me.user.id + me.agent.id} scope={me.user.id + me.agent.id} agentId={me.agent.id} name={me.agent.name} />;
}
function ExpenseForm({ scope, agentId, name }: { scope: string; agentId: string; name: string }) {
  const { data, isError, refetch } = useQuery({
    queryKey: ['workbench-expense', scope],
    queryFn: () => api.get<Status>(path),
    retry: false,
  });
  const [token, setToken] = useState('');
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState('');
  async function save(disconnect: boolean) {
    setBusy(true);
    setNote('');
    try {
      await api.post(
        path,
        disconnect
          ? { disconnect: true }
          : { origin: data?.origin, token: token.trim(), allowQuickExpense: true },
      );
      await refetch();
      setNote(
        disconnect
          ? '已断开。可在工作台停用专用令牌。'
          : '验证通过。现在可以在陪伴页直接发「记账 买菜15元」。',
      );
    } catch (e) {
      setNote(e instanceof Error ? e.message : '连接失败，请检查服务。');
    } finally {
      setToken('');
      setBusy(false);
    }
  }
  return (
    <details
      className="sub-card runtime-info wb-connection"
      onToggle={(e) => {
        setOpen(e.currentTarget.open);
        if (!e.currentTarget.open) setToken('');
      }}
    >
      <summary className="details-summary subtitle">
        <strong>个人工作台</strong>
        <span className="muted">
          {isError
            ? '状态获取失败'
            : !data
              ? '读取中…'
              : data.connected
                ? '单笔直记已开启'
                : data.stored
                  ? '地址已变化，请重新连接'
                  : '管理连接'}
        </span>
      </summary>
      <div className="stack-sm">
        {open && <WorkbenchChatSettings scope={scope} agentId={agentId} />}
        {open && <CameraConnection scope={scope} agentId={agentId} />}
        {open && <WorkbenchAccess />}
        <strong>单笔支出直记</strong>
        <p>
          在你与{name}的 Web 私聊或已授权的 QQ 私聊中，发送「记账 买菜15元」会直接写入工作台的个人账本，无需再次确认。标明「模拟」的独立插件不会操作真实账本。
        </p>
        {data?.origin ? (
          <p className="muted">工作台地址　{data.origin}</p>
        ) : data ? (
          <p className="muted">请在 Pilgrim 服务端配置 PILGRIM_WORKBENCH_ORIGIN 后重启服务。</p>
        ) : null}
        {data?.origin && !data.connected && (
          <>
            <label>
              在工作台的「AI 接入与审批」中新建 Agent，只勾选「单笔支出直记」。
              <input
                aria-label="工作台专用令牌"
                type="password"
                value={token}
                autoComplete="off"
                placeholder="粘贴专用令牌，保存后不再显示"
                onChange={(e) => setToken(e.target.value)}
              />
            </label>
            <div>
              <button
                type="button"
                className="btn primary"
                disabled={!token.trim() || busy}
                onClick={() => void save(false)}
              >
                验证并开启直记
              </button>
            </div>
          </>
        )}
        {data?.stored && (
          <div>
            <button className="btn secondary" disabled={busy} type="button" onClick={() => void save(true)}>
              断开账本
            </button>
          </div>
        )}
        {note && <p role="status">{note}</p>}
      </div>
    </details>
  );
}

import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { cameraLabels, type CameraAction, type CameraStatus } from '@pilgrim/contracts';
import { api, getActiveAgentId } from '../api/client';
import { Button, Field, Input, ErrorText } from './ui';

const path = '/workbench/filmcam';
type Probe = { available: CameraAction[] };

export function CameraConnection({ scope, agentId }: { scope: string; agentId: string }) {
  const { data, error, refetch, isFetching } = useQuery({
    queryKey: ['workbench-filmcam', scope],
    queryFn: () => api.get<CameraStatus>(path),
    retry: false,
    gcTime: 0,
  });
  const [open, setOpen] = useState(false);
  const [note, say] = useState('');
  const [problem, warn] = useState<unknown>();
  const [busy, wait] = useState(false);
  const [token, setToken] = useState('');
  const [verified, setVerified] = useState<Probe & { origin: string | null; version: number }>();
  const grants =
    verified && verified.origin === data?.origin && verified.version === data.version
      ? verified.available
      : undefined;
  const [selected, select] = useState<CameraAction[]>([]);
  function reset(value = '') {
    setToken(value);
    setVerified(undefined);
    select([]);
  }
  async function save(op: 'probe' | 'connect' | 'disconnect') {
    if (!data || busy || getActiveAgentId() !== agentId) return;
    wait(true);
    warn(null);
    say('');
    try {
      const input = { origin: data.origin, version: data.version, token: token.trim() };
      if (op === 'probe') {
        const found = await api.post<Probe>(path, { op, ...input });
        setVerified({ ...found, version: data.version, origin: data.origin });
        select([]);
      } else {
        await api.post(
          path,
          op === 'connect' ? { op, ...input, actions: selected } : { op, version: data.version },
        );
        reset();
        if (getActiveAgentId() !== agentId) return;
        const fresh = await refetch();
        if (!fresh.error)
          say(
            op === 'connect' ? '已连接。去陪伴页发「台账 库存」试试。' : '已断开。可在工作台停用台账令牌。',
          );
      }
    } catch (e) {
      reset();
      warn(e);
      if (getActiveAgentId() === agentId) await refetch();
    } finally {
      wait(false);
    }
  }
  const active = data?.actions.filter((a) => data.available?.includes(a)) ?? [];
  const status = error
    ? '读取失败'
    : !data
      ? '读取中…'
      : !data.stored
        ? '未连接'
        : !data.connected
          ? '地址已变化'
          : !data.available
            ? '连接待检查'
            : active.length
              ? '已开启 ' + active.length + ' 项直记'
              : '只读';
  return (
    <details
      className="sub-card wb-access wb-camera"
      onToggle={(e) => {
        setOpen(e.currentTarget.open);
        if (!e.currentTarget.open) {
          reset();
          say('');
          warn(null);
        }
      }}
    >
      <summary className="details-summary">胶片机台账 · {status}</summary>
      {open && (
        <div className="stack-sm">
          <p>
            仅限主人 Web
            私聊。用「台账」开头可以查库存、批次和回本情况。勾选的操作会直接记入工作台，售出需明确买家已确认收货。
          </p>
          <ErrorText error={problem ?? error} />
          {data?.origin ? (
            <span className="muted">工作台　{data.origin}</span>
          ) : (
            data && <p>请先在服务端设置 PILGRIM_WORKBENCH_ORIGIN 并重启。</p>
          )}
          {data?.stored ? (
            <>
              {data.connected ? (
                data.available ? (
                  <>
                    <p>
                      {active.length
                        ? '允许直记　' + active.map((a) => cameraLabels[a]).join('、')
                        : '当前只能查询。'}
                    </p>
                    {data.actions.length > active.length && <p>部分权限已在工作台关闭。</p>}
                    <span className="muted">
                      试试「台账 查 RB67」或「台账 帮助」。修改直记权限需断开后重新授权。
                    </span>
                  </>
                ) : (
                  <p>暂时无法核对授权。请检查工作台版本、令牌和模块开关。</p>
                )
              ) : (
                <p>地址有变化，旧令牌不会发送到新地址。请断开后重新连接。</p>
              )}
              <div className="cluster">
                <Button disabled={busy || isFetching} onClick={() => void refetch()} variant="secondary">
                  重新检查
                </Button>
                <Button variant="ghost" disabled={busy} onClick={() => void save('disconnect')}>
                  断开台账
                </Button>
              </div>
            </>
          ) : (
            data?.origin && (
              <>
                <Field
                  label="台账专用令牌"
                  hint="在工作台 0.13.0 的「AI 接入与审批」新建独立 Agent，授权读取胶片机台账和批次。直记按需勾选，单笔支出令牌请保留原用。"
                >
                  <Input
                    type="password"
                    autoComplete="off"
                    aria-label="台账专用令牌"
                    placeholder="粘贴令牌"
                    disabled={busy}
                    value={token}
                    onChange={(e) => reset(e.target.value)}
                  />
                </Field>
                {!grants ? (
                  <div>
                    <Button
                      variant="secondary"
                      disabled={busy || !token.trim()}
                      onClick={() => void save('probe')}
                    >
                      验证台账权限
                    </Button>
                  </div>
                ) : (
                  <>
                    <p>{grants.length ? '默认只读。按需勾选允许直接记入的操作。' : '此令牌只允许查询。'}</p>
                    <div className="cluster">
                      {grants.map((a) => (
                        <label className="check-row" key={a}>
                          <input
                            type="checkbox"
                            disabled={busy}
                            checked={selected.includes(a)}
                            onChange={(e) =>
                              select(e.target.checked ? [...selected, a] : selected.filter((v) => v !== a))
                            }
                          />
                          {cameraLabels[a]}
                        </label>
                      ))}
                    </div>
                    <div>
                      <Button disabled={busy || !token.trim()} onClick={() => void save('connect')}>
                        {selected.length ? '连接台账并开启直记' : '只读连接台账'}
                      </Button>
                    </div>
                  </>
                )}
              </>
            )
          )}
          {note && <p role="status">{note}</p>}
        </div>
      )}
    </details>
  );
}

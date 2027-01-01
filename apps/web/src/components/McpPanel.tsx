import { Link } from 'react-router-dom';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '../api/client';
import { useAuth } from '../auth/auth';
import { Button, Modal, ErrorText, Input, Field, Textarea } from './ui';
import type { PendingRecord } from '../hooks/usePendingCenter';

type Source = { id: string; name: string; chat?: boolean; instance?: string };
type Tool = {
  name: string;
  title: string;
  description: string;
  read: boolean;
  text?: { contains: string[]; starts: string[]; withNumber: string[]; numericFollowup?: boolean };
};
type Preview = { name: string; revision: string; tools: Tool[] };
type Grants = { inputs: string[]; allowText: string[]; hidden: string[]; web: boolean; model: boolean };
type Service = Preview & {
  id: string;
  version: number;
  url: string;
  local: boolean;
  active: boolean;
  unavailable: boolean;
  grants: Grants;
};
type Inventory = { prior: boolean; sources: Source[]; inputs: Source[]; services: Service[] };
const toggle = (list: string[], key: string) =>
  list.includes(key) ? list.filter((x) => x !== key) : [...list, key];

function readConnection(raw: string) {
  const value = raw.trim();
  if (!value.startsWith('{')) return { url: value, token: '', name: '' };
  try {
    const input = JSON.parse(value);
    const entries = input.mcpServers ? Object.entries(input.mcpServers) : [['', input]];
    if (entries.length !== 1) throw Error();
    const [name, server] = entries[0] as [
      string,
      { url: string; headers?: Record<string, string>; command?: unknown },
    ];
    if (
      typeof server.url !== 'string' ||
      server.command ||
      Object.keys(server.headers ?? {}).some((k) => k.toLowerCase() !== 'authorization')
    )
      throw Error();
    const auth = Object.values(server.headers ?? {})[0];
    if (auth && !/^Bearer [!-~]+$/i.test(auth)) throw Error();
    return { name, url: server.url, token: auth?.slice(7) ?? '' };
  } catch {
    throw new Error('一次只支持一个 HTTP 服务，请填写服务地址，可选 Bearer 密钥。不支持本地命令。');
  }
}
function Connection({
  data,
  existing,
  close,
  refresh,
}: {
  data: Inventory;
  existing?: Service;
  close: () => void;
  refresh: () => void;
}) {
  const [raw, setRaw] = useState(existing?.url ?? ''),
    [token, setToken] = useState(''),
    [local, setLocal] = useState(existing?.local ?? false);
  const [name, setName] = useState(existing?.name ?? ''),
    [preview, setPreview] = useState<Preview>();
  const [grants, setGrants] = useState<Grants>(
    existing?.grants ?? { inputs: [], allowText: [], hidden: [], model: false, web: true },
  );
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<unknown>(),
    [clearToken, setClear] = useState(false);
  const [migrate, setMigrate] = useState(false);
  async function submit() {
    setBusy(true);
    setError(undefined);
    try {
      const parsed = readConnection(raw);
      const body = {
        url: parsed.url,
        local,
        token: token.trim() || parsed.token,
        clearToken,
        id: existing?.id,
        version: existing?.version,
      };
      if (!preview) {
        const next = await api.post<Preview>('/mcp/test', body);
        setName(name || parsed.name || next.name);
        setPreview(next);
        const reset = existing && existing.revision !== next.revision;
        setGrants((g) => ({
          ...g,
          inputs: g.inputs.filter((id) => data.sources.some((s) => s.id === id)),
          hidden: reset
            ? next.tools.map((t) => t.name)
            : existing
              ? g.hidden
              : next.tools.filter((t) => t.text).map((t) => t.name),
          allowText: reset ? [] : g.allowText,
          model: reset ? false : g.model,
        }));
      } else {
        await api.post('/mcp/save', { ...body, revision: preview.revision, name, grants, migrate });
        refresh();
        close();
      }
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal
      open
      title={preview ? '选择工具和使用范围' : existing?.name || '添加 MCP'}
      onClose={() => {
        if (!busy) close();
      }}
      footer={
        <>
          <Button
            variant="secondary"
            disabled={busy}
            onClick={() => {
              if (preview) {
                setPreview(undefined);
                setError(undefined);
              } else close();
            }}
          >
            {preview ? '上一步' : '取消'}
          </Button>
          <Button loading={busy} disabled={preview ? !name.trim() : !raw.trim()} onClick={submit}>
            {preview ? '保存并启用' : '测试连接'}
          </Button>
        </>
      }
    >
      <div className="stack">
        {!preview ? (
          <>
            <Field label="服务地址">
              {existing ? (
                <Input readOnly value={raw} />
              ) : (
                <Textarea
                  rows={3}
                  autoComplete="off"
                  placeholder="https://example.com/mcp 或粘贴一份 mcpServers 配置"
                  value={raw}
                  onChange={(e) => setRaw(e.target.value)}
                />
              )}
            </Field>
            <Field label="密钥（可选）">
              <Input
                type="password"
                autoComplete="new-password"
                value={token}
                disabled={clearToken}
                onChange={(e) => setToken(e.target.value)}
                placeholder={existing ? '留空沿用当前密钥' : 'Bearer Token'}
              />
            </Field>
            {existing && (
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={clearToken}
                  onChange={() => {
                    setClear(!clearToken);
                    setToken('');
                  }}
                />
                移除已保存的密钥
              </label>
            )}
            <label className="check-row">
              <input type="checkbox" checked={local} onChange={() => setLocal(!local)} />
              服务在可信局域网内（允许 HTTP 明文）
            </label>
          </>
        ) : (
          <>
            <Field label="名称">
              <Input maxLength={64} value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <div className="stack-sm">
              <strong>在哪里使用</strong>
              <label className="check-row">
                <input
                  type="checkbox"
                  checked={grants.web}
                  onChange={() => setGrants({ ...grants, web: !grants.web })}
                />
                网页私聊
              </label>
              {data.sources.map((s) => (
                <label key={s.id} className="check-row">
                  <input
                    type="checkbox"
                    checked={grants.inputs.includes(s.id)}
                    onChange={() => setGrants({ ...grants, inputs: toggle(grants.inputs, s.id) })}
                  />
                  {s.name}
                </label>
              ))}
            </div>
            <div className="stack-sm">
              <strong>可用工具</strong>
              {existing && existing.revision !== preview.revision && (
                <p role="status">服务提供的工具有变化，请重新选择。</p>
              )}
              {preview.tools.some((t) => !t.text) && (
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={grants.model}
                    onChange={() => setGrants({ ...grants, model: !grants.model })}
                  />
                  让模型根据私聊内容建议工具，每次执行前确认
                </label>
              )}
              {preview.tools.map((t) => (
                <div key={t.name} className="mcp-choice">
                  <label className="check-row">
                    <input
                      type="checkbox"
                      checked={!grants.hidden.includes(t.name)}
                      onChange={() =>
                        setGrants({
                          ...grants,
                          hidden: toggle(grants.hidden, t.name),
                          allowText: t.text ? toggle(grants.allowText, t.name) : grants.allowText,
                        })
                      }
                    />
                    <span>{t.title}</span>
                  </label>
                  {t.text ? (
                    <details className="direct-grant">
                      <summary>匹配后发送整句并直接执行 · 查看范围</summary>
                      {t.description && <p>{t.description}</p>}
                      <p>
                        含有「{t.text.contains.join('、')}」
                        {t.text.starts.length ? '，或以「' + t.text.starts.join('、') + '」开头' : ''}
                        {t.text.withNumber.length
                          ? '，或同时含数字和「' + t.text.withNumber.join('、') + '」'
                          : ''}
                        {t.text.numericFollowup ? '，以及紧随其后的数字回复' : ''}。
                      </p>
                    </details>
                  ) : (
                    <details>
                      <summary>每次执行前确认 · 查看用法</summary>
                      {t.description && <p>{t.description}</p>}
                      <code>/mcp {t.name}</code>
                    </details>
                  )}
                </div>
              ))}
            </div>
            {!!data.prior && (
              <label className="check-row">
                <input type="checkbox" checked={migrate} onChange={() => setMigrate(!migrate)} />
                已重新接入旧服务，关闭迁移提醒
              </label>
            )}
          </>
        )}
        <ErrorText error={error} />
      </div>
    </Modal>
  );
}

export function McpAccess({ instance }: { instance: string }) {
  const { me } = useAuth();
  const { data } = useQuery({
    queryKey: ['mcp', me?.user.id, me?.agent?.id],
    queryFn: () => api.get<Inventory>('/mcp'),
    enabled: me?.user.role === 'owner' && !!me.agent?.id,
    retry: false,
  });
  const ids = data?.sources.filter((s) => s.instance === instance).map((s) => s.id) ?? [];
  if (!data?.services.length || !ids.length) return null;
  const services = data.services.filter((s) => s.active && s.grants.inputs.some((id) => ids.includes(id)));
  return (
    <div className="connection-line">
      <div>
        <strong>私聊工具</strong>
        <div className="muted-sm">{services.map((s) => s.name).join('、') || '未授权'}</div>
      </div>
      <Link to="/plugins?section=mcp" className="link-inline">
        管理工具
      </Link>
    </div>
  );
}
export function McpPanel() {
  const { me } = useAuth(),
    qc = useQueryClient();
  const inventory = useQuery({
    queryKey: ['mcp', me?.user.id, me?.agent?.id],
    queryFn: () => api.get<Inventory>('/mcp'),
    retry: false,
  });
  const [edit, setEdit] = useState<Service | 'new'>(),
    [adding, setAdding] = useState(false);
  const [name, setName] = useState(''),
    [chat, setChat] = useState(false),
    [secret, setSecret] = useState('');
  const [error, setError] = useState<unknown>(),
    [busy, setBusy] = useState(false);
  function refresh() {
    for (const key of ['mcp', 'pending-center']) void qc.invalidateQueries({ queryKey: [key] });
  }
  async function change(path: string, body: object, confirm?: string) {
    if (confirm && !window.confirm(confirm)) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await api.post<{ token?: string }>('/mcp/' + path, body);
      if (result.token) setSecret(result.token);
      refresh();
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  const data = inventory.data;
  if (!data) return inventory.isError ? <ErrorText error={inventory.error} /> : <p>正在读取连接…</p>;
  return (
    <div className="stack">
      <div className="connection-line">
        <div>
          <strong>工具服务</strong>
          <div className="muted-xs">添加服务后，选择哪些私聊可以使用它。</div>
        </div>
        <Button onClick={() => setEdit('new')}>添加 MCP</Button>
      </div>
      {!!data.prior && <div className="notice">旧版连接已停用。请添加新的 MCP 地址并重新选择权限。</div>}
      {!adding && <ErrorText error={error} />}
      <div className="connection-list">
        {data.services.map((s) => {
          const enabled = s.tools.filter(
            (t) => !s.grants.hidden.includes(t.name) && (!t.text || s.grants.allowText.includes(t.name)),
          );
          const places = [
            ...(s.grants.web ? ['网页私聊'] : []),
            ...data.sources.filter((k) => s.grants.inputs.includes(k.id)).map((k) => k.name),
          ];
          return (
            <div key={s.id} className="connection-line">
              <div>
                <strong>{s.name}</strong>
                <div className="muted-xs">
                  {!s.active ? '已停用' : s.unavailable ? '需要重新连接' : places.join('、') || '未授权渠道'}{' '}
                  · {enabled.length} 个工具
                </div>
              </div>
              <div className="inline-actions">
                <Button variant="secondary" onClick={() => setEdit(s)}>
                  {s.active ? '管理' : '重新连接'}
                </Button>
                {s.active && (
                  <Button
                    variant="ghost"
                    disabled={busy}
                    onClick={() => change('disable', { id: s.id, version: s.version })}
                  >
                    停用
                  </Button>
                )}
                <Button
                  variant="ghost"
                  disabled={busy}
                  onClick={() =>
                    change('remove', { id: s.id, version: s.version }, '移除「' + s.name + '」及其授权？')
                  }
                >
                  移除
                </Button>
              </div>
            </div>
          );
        })}
      </div>
      <div className="connection-line">
        <div>
          <strong>自定义渠道</strong>
          <div className="muted-xs">只给你信任的私人设备或机器人使用。</div>
        </div>
        <Button
          variant="secondary"
          onClick={() => {
            setError(undefined);
            setAdding(true);
          }}
        >
          接入渠道
        </Button>
      </div>
      {data.inputs.map((s) => (
        <div className="connection-line" key={s.id}>
          <div>
            {s.name}
            <div className="muted-xs">{s.chat ? '允许私聊和工具' : '仅允许工具'}</div>
          </div>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => change('inputs', { id: s.id }, '撤销「' + s.name + '」的密钥与全部工具授权？')}
          >
            撤销
          </Button>
        </div>
      ))}
      {edit && (
        <Connection
          existing={edit === 'new' ? undefined : edit}
          data={data}
          close={() => setEdit(undefined)}
          refresh={refresh}
        />
      )}
      {adding && (
        <Modal
          open
          title="接入私人渠道"
          onClose={() => {
            if (!busy) {
              setAdding(false);
              setName('');
              setSecret('');
              setChat(false);
              setError(undefined);
            }
          }}
        >
          <div className="stack">
            {secret ? (
              <>
                <p>请立即复制密钥。关闭后无法再次查看。</p>
                <code className="mcp-secret">{secret}</code>
                <div>接收地址</div>
                <code className="mcp-secret">{new URL('/api/inputs/messages', location.origin).href}</code>
                <p>在工具服务里选择这个渠道，授权后才可调用。</p>
              </>
            ) : (
              <>
                <Field label="渠道名称">
                  <Input
                    placeholder="例如，手机快捷指令"
                    value={name}
                    maxLength={64}
                    onChange={(e) => setName(e.target.value)}
                  />
                </Field>
                <label className="check-row">
                  <input type="checkbox" checked={chat} onChange={() => setChat(!chat)} />
                  允许以我的身份访问伙伴私聊
                </label>
                <Button
                  loading={busy}
                  disabled={!name.trim()}
                  onClick={() => change('inputs', { name, chat })}
                >
                  生成密钥
                </Button>
              </>
            )}
            <ErrorText error={error} />
          </div>
        </Modal>
      )}
    </div>
  );
}

export function McpApprovals({ items }: { items: PendingRecord[] }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false),
    [reply, setReply] = useState(''),
    [error, setError] = useState<unknown>();
  async function decide(item: PendingRecord, approve: boolean) {
    setBusy(true);
    setError(undefined);
    setReply('');
    try {
      const result = await api.post<{ text: string }>('/mcp/decision', {
        id: item.id,
        digest: item.digest,
        approve,
      });
      setReply(result.text);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: ['pending-center'] });
    }
  }
  return (
    <>
      <ErrorText error={error} />
      {reply && (
        <div role="status" className="notice whitespace-pre-wrap">
          {reply}
        </div>
      )}
      {items.map((item) => (
        <div key={String(item.id)} className="panel stack-sm" data-pending-source="mcp">
          <strong>{String(item.title)}</strong>
          <div className="muted-xs">
            会将以下内容发给工具，{new Date(String(item.expiresAt)).toLocaleTimeString()} 前有效
          </div>
          <pre className="mcp-secret">{JSON.stringify(item.args, null, 2)}</pre>
          <div className="inline-actions">
            <Button disabled={busy} onClick={() => decide(item, true)}>
              确认一次
            </Button>
            <Button variant="secondary" disabled={busy} onClick={() => decide(item, false)}>
              取消
            </Button>
          </div>
        </div>
      ))}
    </>
  );
}

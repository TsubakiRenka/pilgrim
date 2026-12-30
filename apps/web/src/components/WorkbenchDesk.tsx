import { useState, useRef } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  workbenchGrants,
  type WorkbenchModule,
  type WorkbenchItem,
  type WorkbenchProposal,
  type WorkbenchSchema,
  type WorkbenchStatus,
} from '@pilgrim/contracts';
import { api, ApiError, getActiveAgentId } from '../api/client';
import { useAuth } from '../auth/auth';
import { Button, ErrorText, Field, Input, Select, Textarea, formatDate } from './ui';

const label: Record<string, string> = {
  read: '读取',
  create: '新增',
  update: '修改',
  delete: '删除',
  undo: '撤销',
  confirmed: '已确认并执行',
  pending: '等待在工作台确认',
  cancelled: '已取消',
  expired: '已过期',
  rejected: '已拒绝',
  conflict: '记录有变化，请重新查询',
  list: '查看列表',
  get: '查看胶卷',
  text: '读取文本',
  chapter: '阅读章节',
  q: '关键词',
  date: '日期',
  date_from: '起始日期',
  date_to: '截止日期',
  status: '状态',
  path: '相对路径',
  folder: '胶卷目录',
  series: '系列',
  file: '文件名',
  chapterIndex: '章节序号',
  open: '未完成',
  done: '已完成',
  expense: '支出',
  income: '收入',
  stock: '在库',
  listed: '在售',
  sold: '已售',
  JPY: '日元',
  CNY: '人民币',
  name: '名称',
  title: '标题',
  content: '内容',
  type: '类型',
  events: '日程',
  memos: '备忘录',
  entries: '文件',
  rolls: '胶卷',
  photos: '照片',
  size: '字节数',
  occurredAt: '时间',
  resourceId: '记录编号',
  moduleId: '模块',
  hasMore: '还有更多',
  isDir: '是文件夹',
  modified: '修改时间',
  amount: '金额',
  currency: '币种',
  roll: '胶卷',
  time: '时间',
  data: '详情',
  note: '备注',
  items: '变更',
  id: '编号',
  dir: '文件夹',
  parent: '上级目录',
};
function translated(key: string) {
  return Object.hasOwn(label, key) ? label[key] : key;
}
const access = '/workbench/access';
const command = '/workbench/command';
const freshId = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('');
const display = (v: unknown) =>
  v == null || v === '' ? '未填写' : v === true ? '是' : v === false ? '否' : String(v);
type Capabilities = {
  modules: WorkbenchModule[];
  revision: string;
  serverVersion: string;
  restoreDeleted?: boolean;
  events?: boolean;
};
type Dict = Record<string, unknown>;

function useAccess() {
  const { me } = useAuth();
  return useQuery({
    queryKey: ['workbench-access', me?.user.id, me?.agent?.id],
    enabled: me?.user.role === 'owner' && !!me?.agent?.id,
    queryFn: () => api.get<WorkbenchStatus>(access),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
}
export function WorkbenchAccess() {
  const { data, refetch, error } = useAccess();
  const [token, secret] = useState('');
  const [caps, show] = useState<Capabilities>();
  const [selected, set] = useState<string[]>([]);
  const [busy, wait] = useState(false);
  const [problem, warn] = useState<unknown>();
  const [note, say] = useState('');
  function reset() {
    secret('');
    show(undefined);
    set([]);
  }
  async function submit(op: 'probe' | 'connect' | 'disconnect') {
    if (!data || busy) return;
    wait(true);
    warn(null);
    say('');
    try {
      if (op === 'probe') {
        const found = await api.post<Capabilities>(access, { op, token: token.trim(), origin: data.origin });
        show(found);
        set([]);
      } else {
        await api.post(access, {
          op,
          version: data.version,
          ...(op === 'connect'
            ? { token: token.trim(), origin: data.origin, revision: caps?.revision, grants: selected }
            : {}),
        });
        reset();
        await refetch();
        say(
          op === 'disconnect'
            ? '已断开。已有申请请在工作台处理。'
            : '授权已保存。在陪伴页点「＋ → 私聊工具」使用。',
        );
      }
    } catch (e) {
      warn(e);
      reset();
      await refetch();
    } finally {
      wait(false);
    }
  }
  function toggle(g: string, on: boolean) {
    set((old) =>
      on
        ? [...old, g]
        : old.filter((x) => x !== g && !(g.endsWith(':read') && x.split(':')[0] === g.split(':')[0])),
    );
  }
  return (
    <details
      className="sub-card wb-access"
      onToggle={(e) => {
        if (!e.currentTarget.open) reset();
      }}
    >
      <summary className="details-summary">
        日程、备忘录与更多模块 · {data?.connected ? '已配置' : '单独授权'}
      </summary>
      <div className="stack-sm">
        <p>
          只在主人私聊中使用。新增、修改、删除和撤销均提交申请，由你登录工作台核对后执行。单笔直记授权独立保留。
        </p>
        <ErrorText error={problem ?? error} />
        {data?.stored && (
          <Button variant="secondary" disabled={busy} onClick={() => submit('disconnect')}>
            断开模块连接
          </Button>
        )}
        {data?.origin && !data.connected && (
          <>
            <p className="muted-sm">连接至 {data.origin}。请使用独立的 Agent 令牌，不授予审批或通配权限。</p>
            <Field label="模块访问令牌">
              <Input
                type="password"
                autoComplete="off"
                disabled={busy}
                value={token}
                onChange={(e) => {
                  secret(e.target.value);
                  show(undefined);
                  set([]);
                }}
              />
            </Field>
            <Button disabled={busy || !token.trim()} variant="secondary" onClick={() => submit('probe')}>
              检查可用模块
            </Button>
            {caps && (
              <div className="stack-sm">
                <p>工作台 {caps.serverVersion} · 只勾选需要的权限。下面的写操作仅能发起申请。</p>
                {!caps.modules.length && <p>未找到可用模块，请检查模块开关和读取权限。</p>}
                {caps.modules.map((m) => (
                  <div key={m.moduleId} className="stack-xs">
                    <strong>
                      {m.name}
                      {m.storage === 'special' ? ' · 只读' : ''}
                    </strong>
                    <div className="inline-actions">
                      {workbenchGrants([m]).map((g) => (
                        <label key={g} className="check-row">
                          <input
                            type="checkbox"
                            disabled={
                              busy || (!g.endsWith(':read') && !selected.includes(m.moduleId + ':read'))
                            }
                            onChange={(e) => toggle(g, e.target.checked)}
                            checked={selected.includes(g)}
                          />
                          {label[g.split(':')[1]]}
                        </label>
                      ))}
                    </div>
                  </div>
                ))}
                <label className="check-row">
                  <input
                    type="checkbox"
                    checked={selected.includes('events:read')}
                    disabled={busy}
                    onChange={(e) => toggle('events:read', e.target.checked)}
                  />
                  按需查看变更摘要（需要工作台的变更事件读取权限）
                </label>
                <Button
                  disabled={busy || !selected.some((g) => g !== 'events:read')}
                  onClick={() => submit('connect')}
                >
                  保存所选权限
                </Button>
              </div>
            )}
          </>
        )}
        {data?.connected && (
          <p className="muted-sm">
            已授权 {data.grants.length} 项。工作台撤权后立即以当前权限为准，更改范围请断开后重新连接。
          </p>
        )}
        {note && <p role="status">{note}</p>}
      </div>
    </details>
  );
}

function Readout({ value, depth = 0 }: { value: unknown; depth?: number }) {
  if (value == null || typeof value !== 'object') return <span>{display(value)}</span>;
  if (depth >= 6) return <span>请在工作台查看详情</span>;
  const entries = Object.entries(value);
  if (!entries.length) return <span className="muted-sm">暂无内容</span>;
  return (
    <div className="stack-xs">
      {entries.slice(0, 80).map(([k, v]) => (
        <div key={k} className={Array.isArray(value) ? 'sub-card' : ''}>
          {!Array.isArray(value) && <strong>{Object.hasOwn(label, k) ? label[k] : k}　</strong>}
          <Readout value={v} depth={depth + 1} />
        </div>
      ))}
      {entries.length > 80 && <span>仅显示前 80 项</span>}
    </div>
  );
}

type Invoke = <T>(payload: Dict) => Promise<T>;
function ModuleForm({
  module,
  invoke,
  act,
  busy,
  finish,
}: {
  module: WorkbenchModule;
  invoke: Invoke;
  act: (fn: () => Promise<void>) => void;
  busy: boolean;
  finish: (p: WorkbenchProposal) => void;
}) {
  const [filters, filter] = useState<Record<string, string>>({});
  const [operation, choose] = useState(module.operations[0]);
  const [page, show] = useState<{ items: WorkbenchItem[]; total: number; offset: number; limit: number }>();
  const [extra, read] = useState<unknown>();
  const [editor, edit] = useState<{
    action: 'create' | 'update' | 'delete';
    item?: WorkbenchItem;
    requestId: string;
  }>();
  const [values, set] = useState<Dict>({});
  const id = module.moduleId;
  const { me } = useAuth();
  const { data: schema, error } = useQuery({
    queryKey: ['wb-schema', getActiveAgentId(), me?.user.id, id, module.operations],
    queryFn: () => invoke<WorkbenchSchema>({ op: 'schema', module: id }),
    retry: false,
    gcTime: 0,
    enabled: module.storage === 'item',
  });
  function controls(keys: string[]) {
    return keys.map((k) => (
      <Field key={k} label={k === 'chapter' ? label.chapterIndex : label[k]}>
        <Input
          type={k.startsWith('date') ? 'date' : k === 'chapter' ? 'number' : 'text'}
          value={filters[k] ?? ''}
          onChange={(e) => {
            filter({ ...filters, [k]: e.target.value });
            show(undefined);
            read(undefined);
          }}
        />
      </Field>
    ));
  }
  const args = Object.fromEntries(
    Object.entries(filters)
      .filter(([, v]) => v !== '')
      .map(([k, v]) => [k, k === 'chapter' ? Number(v) : v]),
  );
  if (module.storage === 'special') {
    const fields =
      id === 'files'
        ? ['path']
        : operation === 'get'
          ? ['folder']
          : operation === 'chapter'
            ? ['series', 'file', 'chapter']
            : [];
    return (
      <div className="stack-sm">
        <Field label="只读操作">
          <Select
            value={operation}
            onChange={(e) => {
              choose(e.target.value);
              filter({});
              read(undefined);
            }}
          >
            {module.operations.map((op) => (
              <option value={op} key={op}>
                {label[op]}
              </option>
            ))}
          </Select>
        </Field>
        {controls(fields)}
        <Button
          disabled={busy}
          onClick={() =>
            act(async () => {
              read(undefined);
              read(await invoke({ module: id, op: 'special', operation, ...args }));
            })
          }
        >
          读取{module.name}
        </Button>
        {extra != null && <Readout value={extra} />}
      </div>
    );
  }
  if (error) return <ErrorText error={error} />;
  if (!schema) return <p>正在读取可用字段…</p>;
  const allowed = (action: string) => schema.operations.includes('propose_' + action);
  const load = (offset = 0) =>
    act(async () => {
      show(undefined);
      show(await invoke({ op: 'query', module: id, offset, limit: 10, ...args }));
    });
  const start = (action: 'create' | 'update' | 'delete', item?: WorkbenchItem) => {
    set({});
    edit({ action, item, requestId: freshId() });
  };
  if (editor) {
    const { item, action, requestId } = editor;
    const change = (k: string, v: unknown) => {
      set({ ...values, [k]: v });
      edit({ ...editor, requestId: freshId() });
    };
    return (
      <div className="stack-sm">
        <strong>
          {label[action]}
          {module.name} {item?.title}
        </strong>
        {action === 'delete' ? (
          <p className="notice amber">
            确认后会删除这条记录。请先备份，需要恢复时以工作台实际支持的操作为准。
          </p>
        ) : (
          schema.fields.map((f) => {
            const old = f.location === 'top' ? item?.[f.key] : item?.data?.[f.key];
            const value = Object.hasOwn(values, f.key) ? values[f.key] : old;
            const v = value == null ? '' : String(value);
            const required = action === 'create' && f.requiredOnCreate;
            return (
              <Field label={f.label} key={f.key} required={required}>
                {f.type === 'boolean' || f.type === 'enum' ? (
                  <Select
                    value={v}
                    onChange={(e) =>
                      change(
                        f.key,
                        e.target.value === ''
                          ? null
                          : f.type === 'boolean'
                            ? e.target.value === 'true'
                            : e.target.value,
                      )
                    }
                  >
                    <option value="">未选择</option>
                    {(f.type === 'boolean' ? ['true', 'false'] : (f.enum ?? [])).filter(Boolean).map((x) => (
                      <option key={x} value={x}>
                        {f.type === 'boolean'
                          ? x === 'true'
                            ? '是'
                            : '否'
                          : x === 'pending'
                            ? '待处理'
                            : translated(x)}
                      </option>
                    ))}
                  </Select>
                ) : f.type === 'text' ? (
                  <Textarea
                    value={v}
                    rows={3}
                    maxLength={f.maxLength}
                    onChange={(e) => change(f.key, e.target.value)}
                  />
                ) : (
                  <Input
                    type={f.type === 'string' ? 'text' : f.type}
                    step={f.type === 'number' ? 'any' : undefined}
                    min={f.min}
                    max={f.max}
                    maxLength={f.maxLength}
                    value={v}
                    onChange={(e) =>
                      change(
                        f.key,
                        e.target.value === '' && f.nullable
                          ? null
                          : f.type === 'number'
                            ? e.target.valueAsNumber
                            : e.target.value,
                      )
                    }
                  />
                )}
              </Field>
            );
          })
        )}
        <div className="inline-actions">
          <Button
            disabled={busy || (action !== 'delete' && !Object.keys(values).length)}
            variant={action === 'delete' ? 'danger' : 'primary'}
            onClick={() =>
              act(async () => {
                const p = await invoke<WorkbenchProposal>({
                  op: 'propose',
                  module: id,
                  action,
                  requestId,
                  ...(item ? { id: item.id, expectedVersion: item.recordVersion } : {}),
                  ...(action !== 'delete' ? { fields: values } : {}),
                });
                edit(undefined);
                show(undefined);
                finish(p);
              })
            }
          >
            提交{label[action]}申请
          </Button>
          <Button disabled={busy} variant="secondary" onClick={() => edit(undefined)}>
            返回
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="stack-sm">
      {controls(schema.filters.filter((f) => f === 'q'))}
      {schema.filters.some((f) => f !== 'q') && (
        <details>
          <summary>
            更多筛选{Object.entries(filters).some(([k, v]) => k !== 'q' && v) ? ' · 已设置' : ''}
          </summary>
          <div className="stack-xs">
            {controls(schema.filters.filter((f) => ['status', 'date', 'date_from', 'date_to'].includes(f)))}
          </div>
          <Button
            variant="ghost"
            disabled={busy}
            onClick={() => {
              filter({ q: filters.q ?? '' });
              show(undefined);
            }}
          >
            重置筛选
          </Button>
        </details>
      )}
      <div className="inline-actions">
        <Button disabled={busy} onClick={() => load()}>
          查询{module.name}
        </Button>
        {allowed('create') && (
          <Button disabled={busy} variant="secondary" onClick={() => start('create')}>
            新增{module.name}
          </Button>
        )}
      </div>
      {page && (
        <>
          <span className="muted-sm">共 {page.total} 条</span>
          {page.items.map((item) => (
            <article className="sub-card stack-xs" key={item.id}>
              <strong>{item.title}</strong>
              {schema.fields
                .filter((f) => f.key !== 'title')
                .map((f) => {
                  const v = f.location === 'top' ? item[f.key] : item.data?.[f.key];
                  return v != null && v !== '' ? (
                    <span key={f.key}>
                      <span className="muted-sm">{f.label}</span>{'　'}
                      {f.type === 'enum' ? (v === 'pending' ? '待处理' : translated(String(v))) : display(v)}
                    </span>
                  ) : null;
                })}
              <div className="inline-actions">
                {allowed('update') && (
                  <Button disabled={busy} variant="secondary" onClick={() => start('update', item)}>
                    修改
                  </Button>
                )}
                {allowed('delete') && (
                  <Button disabled={busy} variant="ghost" onClick={() => start('delete', item)}>
                    申请删除
                  </Button>
                )}
              </div>
            </article>
          ))}
          <div className="inline-actions">
            {page.offset > 0 && (
              <Button disabled={busy} variant="secondary" onClick={() => load(page.offset - page.limit)}>
                上一页
              </Button>
            )}
            {page.offset + page.limit < page.total && (
              <Button disabled={busy} variant="secondary" onClick={() => load(page.offset + page.limit)}>
                下一页
              </Button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export function WorkbenchDesk({ pendingOnly = false }: { pendingOnly?: boolean }) {
  const { data, error, refetch } = useAccess();
  const [open, toggle] = useState(false);
  if (!data?.connected) return error ? <ErrorText error={error} /> : null;
  return (
    <details className="sub-card wb-desk" onToggle={(e) => toggle(e.currentTarget.open)}>
      <summary className="details-summary">
        {pendingOnly ? '工作台申请 · 在工作台确认，单独统计' : '个人工作台 · 真实连接'}
      </summary>
      {open && (
        <Desk
          key={String(data.version) + getActiveAgentId()}
          status={data}
          pendingOnly={pendingOnly}
          refresh={() => void refetch()}
        />
      )}
    </details>
  );
}
function Desk({
  status,
  pendingOnly,
  refresh,
}: {
  status: WorkbenchStatus;
  pendingOnly: boolean;
  refresh: () => void;
}) {
  const agent = getActiveAgentId();
  const { me } = useAuth();
  const qc = useQueryClient();
  const [section, select] = useState(pendingOnly ? 'pending' : '');
  const [busy, wait] = useState(false);
  const [problem, warn] = useState<unknown>();
  const [summary, show] = useState<unknown>();
  const [requests, list] = useState<WorkbenchProposal[]>([]);
  const [unknownCount, count] = useState(0);
  const [confirm, setConfirm] = useState<string>();
  const [day, date] = useState(() =>
    new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format(new Date()),
  );
  const lock = useRef(false);
  const invoke: Invoke = async <T,>(payload: Dict) => {
    if (!agent || getActiveAgentId() !== agent) throw Error('伙伴已切换');
    const r = await api.post<T>(command, { ...payload, version: status.version });
    if (getActiveAgentId() !== agent) throw Error('伙伴已切换');
    return r;
  };
  const { data, error, refetch } = useQuery({
    queryKey: ['wb-modules', agent, me?.user.id, status.version],
    queryFn: () => invoke<Capabilities>({ op: 'modules' }),
    retry: false,
    gcTime: 0,
    staleTime: 0,
  });
  async function act(fn: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    wait(true);
    warn(null);
    try {
      await fn();
    } catch (e) {
      warn(e);
      if (e instanceof ApiError && [403, 409].includes(e.status)) {
        show(undefined);
        list([]);
        select(pendingOnly ? 'pending' : '');
        refresh();
        await qc.invalidateQueries({ queryKey: ['wb-schema', agent] });
        await refetch();
      }
    } finally {
      lock.current = false;
      wait(false);
    }
  }
  if (error) return <ErrorText error={error} />;
  if (!data) return <p>正在核对工作台授权…</p>;
  const m = data.modules.find((m) => section === 'module:' + m.moduleId);
  const finish = (p: WorkbenchProposal) => {
    select('pending');
    list([p]);
    setConfirm(undefined);
  };
  const canBrief = data.modules.some((m) => ['event', 'memo'].includes(m.moduleId));
  return (
    <div className="stack-sm">
      {!pendingOnly && (
        <Field label="工作台功能">
          <Select
            disabled={busy}
            value={section}
            onChange={(e) => {
              select(e.target.value);
              warn(null);
              show(undefined);
              list([]);
              setConfirm(undefined);
              count(0);
            }}
          >
            <option value="">选择功能</option>
            {canBrief && <option value="brief">每日一览</option>}
            {data.modules.map((m) => (
              <option key={m.moduleId} value={'module:' + m.moduleId}>
                {m.name}
                {m.storage === 'special' ? ' · 只读' : ''}
              </option>
            ))}
            <option value="pending">申请记录</option>
            {data.events && <option value="events">变更摘要</option>}
          </Select>
        </Field>
      )}
      {!data.modules.length && <p>暂无可用模块，请检查工作台和本地读取授权。</p>}
      <ErrorText error={problem} />
      {m && <ModuleForm key={m.moduleId} invoke={invoke} module={m} act={act} busy={busy} finish={finish} />}
      {section === 'brief' && (
        <Field label="查看日期">
          <Input
            type="date"
            value={day}
            onChange={(e) => {
              date(e.target.value);
              show(undefined);
            }}
          />
        </Field>
      )}
      {(section === 'brief' || section === 'events') && (
        <>
          <Button
            disabled={busy}
            onClick={() =>
              act(async () => {
                show(undefined);
                if (section === 'brief') {
                  show(await invoke({ op: 'brief', date: day }));
                  return;
                }
                const changed = await invoke<{
                  items: { moduleId: string; type: string; occurredAt: string }[];
                  hasMore: boolean;
                }>({ op: 'events' });
                const events = changed.items.map((e) => ({
                  moduleId: data.modules.find((m) => m.moduleId === e.moduleId)?.name ?? '已授权模块',
                  type: /create/.test(e.type)
                    ? '新增'
                    : /delet/.test(e.type)
                      ? '删除'
                      : /undo/.test(e.type)
                        ? '撤销'
                        : '变更',
                  occurredAt: formatDate(e.occurredAt),
                }));
                show({ items: events, hasMore: changed.hasMore });
              })
            }
          >
            {section === 'brief' ? '查看当天安排' : '读取下一批变更'}
          </Button>
          {summary != null && <Readout value={summary} />}
        </>
      )}
      {section === 'pending' && (
        <>
          <p className="muted-sm">
            这里仅跟踪当前伙伴提交的申请。请在工作台「AI 接入与审批」核对差异并作决定，之后刷新状态。
          </p>
          <Button
            disabled={busy}
            variant="secondary"
            onClick={() =>
              act(async () => {
                const r = await invoke<{ items: WorkbenchProposal[]; uncertain?: number }>({ op: 'pending' });
                list(r.items);
                count(r.uncertain ?? 0);
                show(r.items.length ? '' : '没有可见的申请');
                setConfirm(undefined);
              })
            }
          >
            刷新申请记录
          </Button>
          {unknownCount > 0 && (
            <p role="alert">有 {unknownCount} 次申请未取得回执。请在工作台核对，不要重复提交。</p>
          )}
          {!requests.length && typeof summary === 'string' && <p>{summary}</p>}
          {requests.map((p) => (
            <article key={p.pendingId} className="sub-card stack-xs">
              <strong>
                {label[p.action]} · {p.title}
              </strong>
              <span>
                {label[p.status]} {p.status === 'pending' && '· 有效期至 ' + formatDate(p.expiresAt)}
              </span>
              <details>
                <summary>查看变更</summary>
                <p>{p.summary}</p>
                {p.diff.map((d, i) => (
                  <p key={i}>
                    {d.label}　{display(d.before)} → {display(d.after)}
                  </p>
                ))}
                <span className="muted-xs">申请编号 {p.pendingId}</span>
              </details>
              {p.status === 'pending' && (
                <Button
                  variant="secondary"
                  disabled={busy}
                  onClick={() =>
                    act(async () => {
                      const updated = await invoke<WorkbenchProposal>({
                        op: 'cancel',
                        pendingId: p.pendingId,
                      });
                      list((old) => old.map((x) => (x.pendingId === updated.pendingId ? updated : x)));
                    })
                  }
                >
                  取消申请
                </Button>
              )}
              {p.status === 'confirmed' &&
                p.result &&
                p.action !== 'undo' &&
                (p.action !== 'delete' || data.restoreDeleted) &&
                data.modules.some(
                  (m) => m.moduleId === p.moduleId && m.operations.includes('propose_undo'),
                ) && (
                  <Button
                    variant="secondary"
                    disabled={busy}
                    onClick={() => {
                      if (confirm !== p.pendingId) {
                        setConfirm(p.pendingId);
                        return;
                      }
                      void act(async () =>
                        finish(
                          await invoke<WorkbenchProposal>({
                            op: 'propose',
                            action: 'undo',
                            module: p.moduleId,
                            original: p.pendingId,
                            id: p.result!.itemId,
                            expectedVersion: p.result!.recordVersion,
                            requestId: freshId(),
                          }),
                        ),
                      );
                    }}
                  >
                    {confirm === p.pendingId ? '确认提交撤销申请' : '申请撤销'}
                  </Button>
                )}
            </article>
          ))}
          {!pendingOnly && <Link to="/proposals">前往待确认中心</Link>}
        </>
      )}
      {busy && <p role="status">正在核对工作台记录…</p>}
    </div>
  );
}

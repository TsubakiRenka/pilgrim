import { Link } from 'react-router-dom';
import { useState, useEffect } from 'react';
import { PluginSchemaForm, validateConfigAgainstSchema } from './PluginSchemaForm';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, request, getActiveAgentId } from '../api/client';
import { Button, Card, formatDate, Modal, Select } from './ui';
import type { PendingRecord } from '../hooks/usePendingCenter';

const names: Record<string, string> = {
  'workspace.bills.create': '记一笔账',
  'workspace.bills.list': '查询账单',
  'workspace.calendar.create': '添加日程',
  'workspace.calendar.update': '修改日程',
  'workspace.calendar.list': '查看日程',
  'qzone.post.create': '发布动态',
  'qzone.post.like': '点赞',
  'qzone.comment.create': '评论或回复',
  'qzone.feed.list': '查看动态',
  'qzone.comments.list': '查看评论',
};
const live: Record<string, string> = {
  'live.qzone.publish': '公开发布动态',
  'live.qzone.like': '点赞',
  'live.qzone.comment': '评论',
  'live.qzone.reply': '回复评论',
};
function Photo({ id, index }: { id: string; index: number }) {
  const [url, show] = useState('');
  const agent = getActiveAgentId();
  useEffect(() => {
    let objectUrl = '',
      active = true;
    const controller = new AbortController();
    void request<Response>('/media/' + encodeURIComponent(id), { raw: true, signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) return;
        const blob = await res.blob();
        if (!active || !['image/png', 'image/jpeg'].includes(blob.type)) return;
        objectUrl = URL.createObjectURL(blob);
        show(objectUrl);
      })
      .catch(() => {});
    return () => {
      active = false;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [id, agent]);
  return url ? (
    <img alt={'待发布图片 ' + (index + 1)} src={url} width={220} />
  ) : (
    <span>第 {index + 1} 张图片尚未加载，请在核对后再确认。</span>
  );
}
const fields: Record<string, string> = {
  account: '发送账号',
  author: '动态作者 QQ',
  replyUin: '回复对象 QQ',
  imageHashes: '图片校验值',
  commentId: '评论编号',
  startDate: '起始日期',
  endDate: '截止日期',
  rangeStart: '查询起点',
  rangeEnd: '查询终点',
  allDay: '全天日程',
  lookupTitle: '按标题查找',
  cursor: '翻页游标',
  limit: '每页条数',
  amountMinor: '金额（最小货币单位）',
  currency: '币种',
  direction: '收支',
  category: '分类',
  date: '日期',
  note: '备注',
  text: '完整正文',
  mediaIds: '图片（按顺序）',
  postId: '目标动态',
  postExcerpt: '好友动态摘录（外部内容）',
  parentId: '回复目标',
  audience: '可见范围',
  title: '标题',
  start: '开始',
  end: '结束',
  timezone: '时区',
  expectedVersion: '版本',
  eventId: '日程',
  confirmConflict: '已知晓时间冲突',
  bills: '账单',
  totalsByCurrency: '分类合计',
  events: '日程',
  items: '结果',
  conflicts: '冲突',
  candidates: '候选项',
};
const labels: Record<string, string> = {
  private: '仅自己',
  friends_only: '仅好友',
  public: '公开',
  expense: '支出',
  income: '收入',
};
function Details({ data }: { data: PendingRecord }) {
  return (
    <div className="stack-xs private-tool-data">
      {Object.entries(data).map(([k, v]) => {
        const text = typeof v === 'string' ? v : JSON.stringify(v, null, 2);
        return (
          <div key={k}>
            <strong>{fields[k] ?? k}</strong>　
            {k === 'audience' || k === 'direction' ? (labels[text] ?? text) : text}
          </div>
        );
      })}
    </div>
  );
}

export function PrivateResult({ item, onClose }: { item: PendingRecord; onClose: () => void }) {
  const state: Record<string, string> = {
    expired: '已过期，请重新申请',
    pending: '已送到待确认中心，尚未执行',
    cancelled: '已取消',
    running: '处理中，请勿重复提交',
    succeeded: '执行完成',
    failed: '未完成',
    unknown_external_outcome: '结果不确定，请先核对记录，不要重新提交',
  };
  const code = item.result?.errorCode;
  const reason: Record<string, string> = {
    SPACE_PREFLIGHT_FAILED: '发送前检查未通过，请核对桥接登录、权限、目标及图片有效期。',
    DISPATCH_UNCERTAIN: '未取得可靠回执，请到 QQ 空间核实后再操作。',
    CALENDAR_CONFLICT: '日程冲突，请核对时间后重新申请',
    VERSION_CONFLICT: '版本已变化，请重新查询',
    SELECTION_REQUIRED: '请指定一个日程后重新申请',
    FORBIDDEN: '授权或配置已变化，请重新检查插件权限',
  };
  const summary = item.result?.outputSummary;
  return (
    <section className="notice blue private-tool-data" role="status">
      <div className="panel-head">
        <strong>
          {summary?.simulated ? '模拟 · ' : ''}
          {state[item.state] ?? '请核对执行结果'}
        </strong>
        <Button onClick={onClose}>关闭</Button>
      </div>
      {item.state === 'pending' && <Link to="/proposals">前往待确认中心 →</Link>}
      {code && <p>{reason[code] ?? code}</p>}
      {summary && (
        <details open>
          <summary>查看插件数据</summary>
          <Details data={summary} />
        </details>
      )}
      <details>
        <summary>操作编号</summary>
        {item.id}
      </details>
    </section>
  );
}

export function PrivateApprovals({ items }: { items: PendingRecord[] }) {
  const qc = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<PendingRecord | null>(null);
  const [error, setError] = useState('');
  async function decide(item: PendingRecord, approve: boolean) {
    if (busy) return;
    setBusy(true);
    setError('');
    setResult(null);
    try {
      setResult(
        await api.post<PendingRecord>('/subject-tools/operations/' + item.id + '/decision', {
          digest: item.digest,
          approve,
        }),
      );
    } catch {
      setError('未取得回执，已刷新待确认列表。请先核对操作记录，避免重复提交。');
    } finally {
      await qc.invalidateQueries({ queryKey: ['pending-center'] });
      setBusy(false);
    }
  }
  return (
    <>
      {error && <p className="notice amber">{error}</p>}
      {result && <PrivateResult item={result} onClose={() => setResult(null)} />}
      {items.map((x) => (
        <Card key={x.id} className="approval-sheet">
          <div className="stack-sm">
            <strong>
              {live[x.action] ? '真实 QQ 空间 · ' : names[x.action] ? '模拟 · ' : ''}
              {live[x.action] ?? names[x.action] ?? x.action}
            </strong>
            <div className="muted-sm">仅主人私聊 · {formatDate(x.expiresAt)} 前有效</div>
            {x.action === 'workspace.bills.create' &&
              x.args.currency === 'CNY' &&
              Number.isSafeInteger(x.args.amountMinor) && (
                <strong className="bill-amount">
                  {labels[x.args.direction]} ¥ {(x.args.amountMinor / 100).toFixed(2)}
                </strong>
              )}
            {live[x.action] && (
              <p className="notice amber">
                {x.action === 'live.qzone.publish'
                  ? '正文和所选图片将公开发布。'
                  : '确认后将使用下方 QQ 账号对外互动。'}
                请核对账号和内容。
              </p>
            )}
            {x.args.watchVersion && <p>定时阅读生成的建议。请核对摘录和目标，确认后才会发送。</p>}
            <Details data={Object.fromEntries(Object.entries(x.args).filter(([k])=>!['watchVersion','postHash'].includes(k)))} />
            {x.action === 'live.qzone.publish' && Array.isArray(x.args.mediaIds) && (
              <div className="inline-actions">
                {x.args.mediaIds.map((id: string, i: number) => (
                  <Photo key={id} id={id} index={i} />
                ))}
              </div>
            )}
            <details>
              <summary>核对实例和操作编号</summary>
              <div className="private-tool-data">
                {x.instanceId} / {x.id}
              </div>
            </details>
            <div className="inline-actions">
              <Button variant="secondary" disabled={busy} onClick={() => void decide(x, false)}>
                取消
              </Button>
              <Button disabled={busy} onClick={() => void decide(x, true)}>
                {live[x.action] ? '确认并' + live[x.action] : '确认本次操作'}
              </Button>
            </div>
          </div>
        </Card>
      ))}
    </>
  );
}

export function PrivatePicker({
  scope,
  onClose,
  run,
}: {
  scope: string;
  onClose: () => void;
  run: (text: string) => void;
}) {
  const [selected, select] = useState('');
  const [args, setArgs] = useState<PendingRecord>({});
  const [error, setError] = useState('');
  const { data, isLoading, isError } = useQuery({
    queryKey: ['private-tools', scope],
    retry: false,
    queryFn: () => api.get<{ items: PendingRecord[] }>('/subject-tools?channel=web&visibilityScope=private'),
  });
  const tools = data?.items.filter((t) => t.privateOnly) ?? [];
  const tool = tools.find((t) => t.name === selected);
  const schema = tool ? JSON.parse(tool.inputHint) : {};
  if (tool) {
    schema.properties ??= {};
    for (const key of ['confirm', 'mediaIds']) delete schema.properties[key];
    for (const [k, v] of Object.entries(schema.properties) as [string, PendingRecord][]) {
      v.title = fields[k] ?? v.title ?? k;
      if (Array.isArray(v.enum)) v.enumNames = v.enum.map((x: string) => labels[x] ?? x);
    }
  }
  return (
    <Modal open title="私聊工具" onClose={onClose}>
      <div className="stack-sm">
        <div className="inline-actions"><Button variant="secondary" onClick={()=>run('/mcp')}>查看 MCP 命令</Button><Link to="/plugins?section=mcp">管理工具</Link></div>
        {isLoading ? (
          '正在读取授权…'
        ) : isError ? (
          '暂时无法读取工具，请稍后重试。'
        ) : !tools.length ? (
          '更多工具可在插件中心连接和授权。'
        ) : (
          <Select
            aria-label="选择工具"
            value={selected}
            onChange={(e) => {
              select(e.target.value);
              setArgs({});
              setError('');
            }}
          >
            <option value="">选择工具</option>
            {tools.map((t) => (
              <option key={t.name} value={t.name}>
                {names[t.name] ? '模拟 · ' : ''}
                {t.label}
              </option>
            ))}
          </Select>
        )}
        {tool && (
          <>
            {selected === 'qzone.post.create' && <p>需要图片时，请先在聊天中添加本次附件。</p>}
            <PluginSchemaForm key={selected} schema={schema} value={args} onChange={setArgs} />
            {error && <p role="alert">{error}</p>}
            <Button
              onClick={() => {
                const errors = validateConfigAgainstSchema(schema, args);
                if (errors.length) {
                  setError(errors[0]!);
                  return;
                }
                run('/tool ' + selected + ' ' + JSON.stringify(args));
              }}
            >
              {tool.impactLevel === 'read_only' ? '查询' : '提交待确认'}
            </Button>
          </>
        )}
      </div>
    </Modal>
  );
}

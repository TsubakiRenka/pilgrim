import { useEffect, useState } from 'react';
import { api, ApiError } from '../api/client';
import { useAuth } from '../auth/auth';
import { Button, Field, Panel, State, Status } from '../design/components';
import { Facts } from '../design/kit';

interface GrowthMoment {
  id: string;
  title: string;
  summary: string;
  occurredAt: string;
  evidenceRefs: unknown[];
  sourceType: string;
  sourceRef: string | null;
  semanticScore: number;
  status: string;
  visibility: string;
  mergedFrom: unknown[];
  uncertainty: string;
}

const UNCERTAINTY_LABEL: Record<string, string> = {
  observed: '直接观察',
  low: '较确定',
  medium: '有一定推测',
  high: '不确定性较高',
};

function errText(e: unknown): string {
  if (e instanceof ApiError) return `${e.message}（${e.code}）`;
  return e instanceof Error ? e.message : '操作失败';
}

export default function GrowthMoments() {
  const { me } = useAuth();
  const isOwner = me?.user?.role === 'owner';
  const [items, setItems] = useState<GrowthMoment[]>([]);
  const [includeDismissed, setIncludeDismissed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState('');
  const [form, setForm] = useState({ title: '', summary: '', visibility: 'private' as 'private' | 'shared' });
  const [deriveResult, setDeriveResult] = useState<Record<string, unknown> | null>(null);

  const load = async () => {
    setLoading(true);
    setErr(null);
    try {
      const res = await api.get<{ items: GrowthMoment[] }>(`/life/growth-moments?includeDismissed=${includeDismissed ? 'true' : 'false'}`);
      setItems(res.items ?? []);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [includeDismissed]);

  const derive = async () => {
    setBusy('derive');
    setErr(null);
    setNotice(null);
    try {
      const res = await api.post<Record<string, unknown>>('/life/growth-moments/derive', { sinceDays: 30 });
      setDeriveResult(res);
      await load();
      setNotice(`已从真实记录归纳：新生成 ${Number(res.createdCount ?? 0)} 条，合并 ${Number(res.mergedCount ?? 0)} 条；模型${res.modelUsed === true ? '已使用' : '未使用/降级'}。`);
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy('');
    }
  };

  const create = async () => {
    if (!form.title.trim()) return;
    setBusy('create');
    setErr(null);
    setNotice(null);
    try {
      await api.post('/life/growth-moments', {
        title: form.title.trim(),
        summary: form.summary.trim() || undefined,
        occurredAt: new Date().toISOString(),
        visibility: form.visibility,
      });
      setForm({ title: '', summary: '', visibility: 'private' });
      await load();
      setNotice('已保存成长瞬间；不会自动公开。');
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy('');
    }
  };

  const dismiss = async (id: string) => {
    setBusy(`dismiss-${id}`);
    setErr(null);
    try {
      await api.patch(`/life/growth-moments/${id}/dismiss`, {});
      await load();
    } catch (e) {
      setErr(errText(e));
    } finally {
      setBusy('');
    }
  };

  return (
    <div className="pui space-y-3">
      <Panel className="stack">
        <div className="row">
          <div className="grow">
            <h1>成长瞬间</h1>
            <p className="muted">从已完成的行动、目标、知识与共同经历中归纳的真实成长；每条保留证据来源与不确定性，允许空白，不用技术日志填充。</p>
          </div>
          {isOwner && (
            <Button variant="primary" busy={busy === 'derive'} onClick={() => void derive()}>从真实记录归纳（近 30 天）</Button>
          )}
        </div>
        {notice && <div role="status" className="text-xs text-emerald-800">{notice}</div>}
        {err && <State kind="error" text={err} retry={() => void load()} />}
        {deriveResult && Array.isArray(deriveResult.skipped) && deriveResult.skipped.length > 0 && (
          <details>
            <summary>查看未归纳的候选与原因（{deriveResult.skipped.length} 条）</summary>
            <ul className="muted">
              {(deriveResult.skipped as Array<{ title?: string; reason?: string }>).slice(0, 20).map((s, i) => (
                <li key={i}>{s.title ?? '候选'}：{s.reason ?? '未通过筛选'}</li>
              ))}
            </ul>
          </details>
        )}
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={includeDismissed} onChange={(e) => setIncludeDismissed(e.target.checked)} />
          显示已隐藏的成长瞬间
        </label>
      </Panel>

      {isOwner && (
        <Panel className="stack">
          <h2>手动记录一条成长瞬间</h2>
          <div className="grid gap-2 md:grid-cols-3">
            <Field label="标题" hint="必填；不能是技术日志或状态机事件">
              <input value={form.title} maxLength={120} onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))} />
            </Field>
            <Field label="摘要" hint="可选；说明发生了什么">
              <input value={form.summary} maxLength={500} onChange={(e) => setForm((f) => ({ ...f, summary: e.target.value }))} />
            </Field>
            <Field label="可见范围">
              <select value={form.visibility} onChange={(e) => setForm((f) => ({ ...f, visibility: e.target.value as 'private' | 'shared' }))}>
                <option value="private">仅自己 / 私有</option>
                <option value="shared">在共同经历中共享</option>
              </select>
            </Field>
          </div>
          <div className="row end">
            <Button variant="primary" busy={busy === 'create'} disabled={!form.title.trim()} onClick={() => void create()}>保存</Button>
          </div>
        </Panel>
      )}

      {loading && items.length === 0 ? (
        <Panel><State kind="loading" text="正在读取成长瞬间…" /></Panel>
      ) : items.length === 0 ? (
        <Panel><State kind="empty" text="还没有成长瞬间。空白是正常的；可以等待真实经历积累，或由主人手动记录。" /></Panel>
      ) : (
        items.map((m) => (
          <Panel key={m.id} className="stack">
            <div className="row">
              <div className="grow">
                <h2>{m.title}</h2>
                <p className="muted">{m.summary || '（无摘要）'}</p>
              </div>
              <Status label={m.status === 'active' ? '有效' : m.status} tone={m.status === 'active' ? 'ok' : 'neutral'} />
            </div>
            <Facts rows={[
              ['发生时间', new Date(m.occurredAt).toLocaleString()],
              ['可见范围', m.visibility === 'shared' ? '共同共享' : '私有'],
              ['不确定性', UNCERTAINTY_LABEL[m.uncertainty] ?? m.uncertainty],
              ['来源', `${m.sourceType}${m.sourceRef ? ` · ${m.sourceRef}` : ''}`],
              ['证据', `${Array.isArray(m.evidenceRefs) ? m.evidenceRefs.length : 0} 条${Array.isArray(m.mergedFrom) && m.mergedFrom.length ? ` · 合并自 ${m.mergedFrom.length} 条历史` : ''}`],
            ]} />
            {isOwner && m.status === 'active' && (
              <div className="row end">
                <Button busy={busy === `dismiss-${m.id}`} onClick={() => void dismiss(m.id)}>隐藏这条瞬间</Button>
              </div>
            )}
          </Panel>
        ))
      )}
    </div>
  );
}
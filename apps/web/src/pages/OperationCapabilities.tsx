import { useEffect, useState } from 'react';
import type { OperationCapabilityDTO } from '@companion/contracts';
import { api } from '../api/client';
import { Button, Card, Field, Input, Select, Badge, ErrorText } from '../components/ui';

interface OpForm {
  capabilityKey: string;
  title: string;
  description: string;
  riskLevel: string;
  method: string;
  pathTemplate: string;
  allowedHosts: string;
  consentScope: string;
  inputSchema: string;
  outputSchema: string;
  queryTemplate: string;
  bodyMapping: string;
  responseMapping: string;
  enabled: boolean;
}

const EMPTY: OpForm = {
  capabilityKey: 'op.example.read',
  title: '',
  description: '',
  riskLevel: 'R0',
  method: 'GET',
  pathTemplate: '/v1/items/{id}',
  allowedHosts: '',
  consentScope: '',
  inputSchema: '{\n  "type": "object",\n  "properties": { "id": { "type": "string" } },\n  "required": ["id"],\n  "additionalProperties": false\n}',
  outputSchema: '{\n  "type": "object"\n}',
  queryTemplate: '{}',
  bodyMapping: '{}',
  responseMapping: '',
  enabled: true,
};

function parseJsonField(text: string, label: string): unknown {
  try {
    return text.trim() ? JSON.parse(text) : {};
  } catch {
    throw new Error(`${label} 不是合法 JSON`);
  }
}

/** 操作能力管理区块：所有 op.* 仅保存受限 HTTP 模板与 JSON Schema；R2+ 禁止直调，需经 Action Gateway。 */
export default function OperationCapabilitiesPanel() {
  const [items, setItems] = useState<OperationCapabilityDTO[]>([]);
  const [form, setForm] = useState<OpForm>(EMPTY);
  const [editing, setEditing] = useState<OperationCapabilityDTO | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState('');
  const [testInput, setTestInput] = useState('{}');
  const [testOutput, setTestOutput] = useState('');

  const load = async () => {
    try {
      const res = await api.get<{ items: OperationCapabilityDTO[] }>('/operation-capabilities');
      setItems(res.items ?? []);
      if (!selected && res.items?.[0]) setSelected(res.items[0].capabilityKey);
    } catch (e) {
      setErr(e instanceof Error ? e.message : '加载操作能力失败');
    }
  };
  useEffect(() => {
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const set = <K extends keyof OpForm>(key: K, value: OpForm[K]) => setForm((f) => ({ ...f, [key]: value }));

  const edit = (op: OperationCapabilityDTO) => {
    setEditing(op);
    setForm({
      capabilityKey: op.capabilityKey,
      title: op.title,
      description: op.description,
      riskLevel: op.riskLevel,
      method: op.method,
      pathTemplate: op.pathTemplate,
      allowedHosts: (op.allowedHosts ?? []).join(', '),
      consentScope: op.consentScope ?? '',
      inputSchema: JSON.stringify(op.inputSchema ?? {}, null, 2),
      outputSchema: JSON.stringify(op.outputSchema ?? {}, null, 2),
      queryTemplate: JSON.stringify(op.queryTemplate ?? {}, null, 2),
      bodyMapping: JSON.stringify(op.bodyMapping ?? {}, null, 2),
      responseMapping: op.responseMapping ? JSON.stringify(op.responseMapping, null, 2) : '',
      enabled: op.enabled,
    });
  };

  const reset = () => {
    setEditing(null);
    setForm(EMPTY);
  };

  const save = async () => {
    setErr(null);
    setNotice(null);
    setBusy(true);
    try {
      const payload = {
        capabilityKey: form.capabilityKey.trim(),
        schemaVersion: 1,
        title: form.title.trim(),
        description: form.description.trim(),
        riskLevel: form.riskLevel,
        method: form.method,
        pathTemplate: form.pathTemplate.trim(),
        queryTemplate: parseJsonField(form.queryTemplate, 'queryTemplate'),
        bodyMapping: parseJsonField(form.bodyMapping, 'bodyMapping'),
        responseMapping: form.responseMapping.trim() ? parseJsonField(form.responseMapping, 'responseMapping') : null,
        inputSchema: parseJsonField(form.inputSchema, 'inputSchema'),
        outputSchema: parseJsonField(form.outputSchema, 'outputSchema'),
        allowedHosts: form.allowedHosts
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean),
        consentScope: form.consentScope || null,
        dataCategories: [],
        enabled: form.enabled,
      };
      if (editing) {
        await api.put(`/operation-capabilities/${encodeURIComponent(editing.capabilityKey)}`, {
          ...payload,
          expectedVersion: editing.version,
        });
        setNotice(`已更新 ${payload.capabilityKey}`);
      } else {
        await api.post('/operation-capabilities', payload);
        setNotice(`已创建 ${payload.capabilityKey}`);
      }
      await load();
      reset();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '保存失败');
    } finally {
      setBusy(false);
    }
  };

  const remove = async (op: OperationCapabilityDTO) => {
    if (!window.confirm(`确认删除操作能力 ${op.capabilityKey}？`)) return;
    try {
      await api.del(`/operation-capabilities/${encodeURIComponent(op.capabilityKey)}`);
      await load();
    } catch (e) {
      setErr(e instanceof Error ? e.message : '删除失败');
    }
  };

  const invoke = async () => {
    setErr(null);
    setTestOutput('');
    try {
      const input = parseJsonField(testInput, '测试输入');
      const res = await api.post<{ output: unknown; meta: unknown }>(
        `/operation-capabilities/${encodeURIComponent(selected)}/invoke`,
        { input },
      );
      setTestOutput(JSON.stringify(res, null, 2));
    } catch (e) {
      setTestOutput(e instanceof Error ? e.message : '调用失败');
    }
  };

  return (
    <Card>
      <div className="mb-2 font-semibold">操作能力（op.*）</div>
      <ErrorText error={err} />
      {notice && <div className="mb-2 text-sm text-emerald-700">{notice}</div>}
      <p className="mb-3 text-sm text-slate-600">
        操作能力只允许受限方法/路径模板/主机白名单与 JSON Schema，凭据由连接中心（http_operation）保存。R2+ 操作禁止经能力网关直调，需走 Action Gateway 与策略确认。
      </p>
      <div className="mb-4 grid gap-3 md:grid-cols-2">
        <Field label="能力 key">
          <Input value={form.capabilityKey} disabled={!!editing} onChange={(e) => set('capabilityKey', e.target.value)} placeholder="op.example.read" />
        </Field>
        <Field label="标题">
          <Input value={form.title} onChange={(e) => set('title', e.target.value)} />
        </Field>
        <Field label="风险等级">
          <Select value={form.riskLevel} onChange={(e) => set('riskLevel', e.target.value)}>
            {['R0', 'R1', 'R2', 'R3', 'R4'].map((r) => (
              <option key={r} value={r}>
                {r}
                {r === 'R0' || r === 'R1' ? '（插件可直调）' : '（需策略确认）'}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="HTTP 方法">
          <Select value={form.method} onChange={(e) => set('method', e.target.value)}>
            {['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((m) => (
              <option key={m}>{m}</option>
            ))}
          </Select>
        </Field>
        <Field label="路径模板（仅相对路径，变量用 {field}）">
          <Input value={form.pathTemplate} onChange={(e) => set('pathTemplate', e.target.value)} />
        </Field>
        <Field label="允许主机白名单（逗号分隔）">
          <Input value={form.allowedHosts} onChange={(e) => set('allowedHosts', e.target.value)} placeholder="api.example.com" />
        </Field>
        <Field label="同意范围（云端连接必填）">
          <Select value={form.consentScope} onChange={(e) => set('consentScope', e.target.value)}>
            <option value="">未指定</option>
            {['web.fetch', 'cloud.llm', 'cloud.vision', 'cloud.audio', 'memory.processing', 'data.export'].map((s) => (
              <option key={s}>{s}</option>
            ))}
          </Select>
        </Field>
        <Field label="描述">
          <Input value={form.description} onChange={(e) => set('description', e.target.value)} />
        </Field>
        <Field label="queryTemplate（JSON）">
          <textarea className="min-h-20 w-full rounded border p-2 font-mono text-xs" value={form.queryTemplate} onChange={(e) => set('queryTemplate', e.target.value)} />
        </Field>
        <Field label="bodyMapping（JSON，目标字段→输入字段）">
          <textarea className="min-h-20 w-full rounded border p-2 font-mono text-xs" value={form.bodyMapping} onChange={(e) => set('bodyMapping', e.target.value)} />
        </Field>
        <Field label="inputSchema（JSON Schema）">
          <textarea className="min-h-32 w-full rounded border p-2 font-mono text-xs" value={form.inputSchema} onChange={(e) => set('inputSchema', e.target.value)} />
        </Field>
        <Field label="outputSchema（JSON Schema）">
          <textarea className="min-h-32 w-full rounded border p-2 font-mono text-xs" value={form.outputSchema} onChange={(e) => set('outputSchema', e.target.value)} />
        </Field>
        <Field label="responseMapping（JSON，可选：输出字段→响应路径）">
          <textarea className="min-h-20 w-full rounded border p-2 font-mono text-xs" value={form.responseMapping} onChange={(e) => set('responseMapping', e.target.value)} />
        </Field>
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={form.enabled} onChange={(e) => set('enabled', e.target.checked)} /> 启用
        </label>
      </div>
      <div className="mb-5 flex gap-2">
        <Button onClick={save} disabled={busy}>{editing ? '保存修改' : '创建操作能力'}</Button>
        {editing && <Button variant="secondary" onClick={reset}>取消编辑</Button>}
      </div>

      <div className="mb-4 space-y-2">
        {items.map((op) => (
          <div key={op.id} className="flex flex-wrap items-center justify-between gap-2 rounded border p-3 text-sm">
            <div>
              <span className="font-mono font-medium">{op.capabilityKey}</span> · {op.title}{' '}
              <Badge>{op.riskLevel}</Badge> <Badge>{op.method}</Badge>{' '}
              {op.enabled ? <Badge tone="green">启用</Badge> : <Badge>停用</Badge>}
              <div className="text-xs text-slate-600">
                {op.pathTemplate} · 主机：{(op.allowedHosts ?? []).join(', ') || '未配置'} · 版本 {op.version}
              </div>
            </div>
            <div className="flex gap-1">
              <Button variant="secondary" onClick={() => edit(op)}>编辑</Button>
              <Button variant="danger" onClick={() => remove(op)}>删除</Button>
            </div>
          </div>
        ))}
        {items.length === 0 && <div className="text-sm text-slate-600">尚未登记操作能力</div>}
      </div>

      <div className="rounded border p-3">
        <div className="mb-2 font-medium">调用测试（owner；与插件宿主共用能力网关）</div>
        <div className="mb-2 flex gap-2">
          <Select aria-label="选择要测试的操作能力" value={selected} onChange={(e) => setSelected(e.target.value)}>
            {items.map((op) => (
              <option key={op.capabilityKey} value={op.capabilityKey}>{op.capabilityKey}</option>
            ))}
          </Select>
          <Button onClick={invoke} disabled={!selected}>调用</Button>
        </div>
        <textarea aria-label="操作调用测试输入 JSON" className="mb-2 min-h-20 w-full rounded border p-2 font-mono text-xs" value={testInput} onChange={(e) => setTestInput(e.target.value)} />
        {testOutput && <pre className="max-h-60 overflow-auto rounded bg-slate-900 p-2 text-xs text-slate-100">{testOutput}</pre>}
      </div>
    </Card>
  );
}
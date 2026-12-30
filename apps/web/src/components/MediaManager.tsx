import { SettingsTabs } from './SettingsTabs';
import { useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, uploadFormData } from '../api/client';
import { Badge, Button, Card, Spinner } from './ui';
import { captureLabel } from '../lib/media-capture';

interface MediaItem {
  mediaId: string;
  kind: string;
  mimeType: string;
  sizeBytes: number;
  retentionClass: string;
  captureSource?: string;
  capturePurpose?: string;
  createdAt: string;
}

interface MediaMeta {
  media: MediaItem & { claims?: unknown };
  claims: { id: string; text: string; createdAt: string }[];
  inferences: { id: string; text: string; model?: string | null; source?: string }[];
}

interface Impact {
  mediaId: string;
  irreversible: boolean;
  observations: number;
  worldEntries: number;
  memoriesRetracted: number;
  memoriesUpdated: number;
  memoryEmbeddings: number;
  externalSources: number;
  knowledgeEvidence: number;
  knowledgeRecomputed: number;
  knowledgeRetracted: number;
  knowledgeEmbeddings: number;
  contextPackages: number;
  mediaClaims: number;
  researchCitations: number;
  researchQuestionsStaled: number;
  notes: string[];
  retained: string[];
}

interface Simulator {
  id: string;
  name: string;
  deviceType: string;
  capabilities: string[];
  state: { power?: boolean; volume?: number; channel?: string; led?: string };
  version: number;
  simulated: boolean;
  disclaimer?: string;
}

const IMPACT_LABEL: Record<string, string> = {
  observations: '观察记录',
  worldEntries: '世界条目',
  memoriesRetracted: '撤回记忆',
  memoriesUpdated: '更新记忆',
  memoryEmbeddings: '记忆向量',
  externalSources: '外部来源',
  knowledgeEvidence: '知识证据',
  knowledgeRecomputed: '重算知识项',
  knowledgeRetracted: '撤回知识项',
  knowledgeEmbeddings: '知识向量',
  contextPackages: '上下文包',
  mediaClaims: '媒体声明',
  researchCitations: '研究引用',
  researchQuestionsStaled: '研究问题失效',
};

function MediaCard({ item, onDeleted }: { item: MediaItem; onDeleted: () => void }) {
  const qc = useQueryClient();
  const [claimText, setClaimText] = useState('');
  const [impact, setImpact] = useState<Impact | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const meta = useQuery({
    queryKey: ['media-meta', item.mediaId],
    queryFn: () => api.get<MediaMeta>(`/media/${item.mediaId}/meta`),
  });
  const addClaim = async () => {
    if (!claimText.trim()) return;
    try {
      await api.post(`/media/${item.mediaId}/claims`, { text: claimText.trim() });
      setClaimText('');
      setNote('已保存为「你提供的说明」（user_input / asserted），不会与模型推断混淆。');
      await qc.invalidateQueries({ queryKey: ['media-meta', item.mediaId] });
    } catch (err) {
      setNote(err instanceof Error ? err.message : '保存说明失败');
    }
  };
  const previewImpact = async () => {
    try {
      const res = await api.get<Impact & { impact?: Impact }>(`/media/${item.mediaId}/impact`);
      setImpact(res.impact ?? res);
    } catch (err) {
      setNote(err instanceof Error ? err.message : '获取删除影响失败');
    }
  };
  const confirmDelete = async () => {
    try {
      await api.del(`/media/${item.mediaId}`);
      setImpact(null);
      await qc.invalidateQueries({ queryKey: ['media-list'] });
      onDeleted();
    } catch (err) {
      setNote(err instanceof Error ? err.message : '删除失败');
    }
  };
  return (
    <div data-testid="media-card" data-media-id={item.mediaId} className="item-card">
      <div className="panel-head">
        <div className="badge-row">
          <Badge tone="blue">{item.kind}</Badge>
          <span className="strong">{captureLabel(item.captureSource ?? 'file', item.capturePurpose ?? 'chat')}</span>
          <span className="muted-xs">{item.mimeType} · {(item.sizeBytes / 1024).toFixed(1)} KB</span>
        </div>
        <Button variant="danger" onClick={() => void previewImpact()}>
          删除（先看影响）
        </Button>
      </div>
      {note && <div className="sub-card muted-xs mt-2">{note}</div>}
      {meta.isLoading ? (
        <Spinner />
      ) : meta.data ? (
        <div className="cols-2 mt-2">
          <div className="sub-card">
            <div className="verify-ok strong">你提供的说明（已确认 · 用户输入）</div>
            {meta.data.claims.length === 0 ? (
              <div className="empty-inline">暂无说明。</div>
            ) : (
              <ul className="bullet-list mt-1">
                {meta.data.claims.map((c) => (
                  <li key={c.id}>• {c.text}</li>
                ))}
              </ul>
            )}
            <div className="inline-actions mt-2">
              <input
                className="control flex-1 min-w-0"
                placeholder="补充这张媒体是什么（≤500 字）"
                maxLength={500}
                value={claimText}
                onChange={(e) => setClaimText(e.target.value)}
              />
              <button type="button" className="btn primary small" onClick={() => void addClaim()}>
                添加说明
              </button>
            </div>
          </div>
          <div className="sub-card">
            <div className="warn-inline strong">模型自动生成（推断 · 可能出错）</div>
            {meta.data.inferences.length === 0 ? (
              <div className="empty-inline">暂无模型推断结果。</div>
            ) : (
              <ul className="bullet-list mt-1">
                {meta.data.inferences.map((inf) => (
                  <li key={inf.id}>
                    • {inf.text}
                    <span className="warn-inline ml-1">（模型推断{inf.model ? ` · ${inf.model}` : ''}）</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : null}
      {impact && (
        <div className="notice red mt-2">
          <div className="subtitle">删除影响预览（不可逆）</div>
          <div className="mt-1 flex flex-wrap gap-1.5">
            {Object.entries(impact)
              .filter(([k, v]) => (k in IMPACT_LABEL) && typeof v === 'number' && v > 0)
              .map(([k, n]) => (
                <span key={k} className="tag-inline">
                  {IMPACT_LABEL[k] ?? k}: {n}
                </span>
              ))}
          </div>
          {impact.notes?.map((n) => (
            <div key={n} className="muted-xs mt-1">
              • {n}
            </div>
          ))}
          <div className="inline-actions mt-2">
            <Button variant="danger" onClick={() => void confirmDelete()}>
              确认删除并传播
            </Button>
            <Button variant="ghost" onClick={() => setImpact(null)}>
              取消
            </Button>
          </div>
        </div>
      )}
    </div>
  );
}

function DeviceSimulatorPanel() {
  const qc = useQueryClient();
  const [name, setName] = useState('');
  const [deviceType, setDeviceType] = useState('light');
  const [note, setNote] = useState<string | null>(null);
  const sims = useQuery({
    queryKey: ['device-simulators'],
    queryFn: () => api.get<{ items: Simulator[] }>('/device-simulators'),
  });
  const create = async () => {
    if (!name.trim()) return;
    try {
      await api.post('/device-simulators', { name: name.trim(), deviceType });
      setName('');
      setNote('已创建设备模拟器。');
      await qc.invalidateQueries({ queryKey: ['device-simulators'] });
    } catch (err) {
      setNote(err instanceof Error ? err.message : '创建失败');
    }
  };
  const command = async (sim: Simulator, action: string, payload: Record<string, unknown>) => {
    try {
      await api.post(`/device-simulators/${sim.id}/commands`, {
        action,
        payload,
        idempotencyKey: `${sim.id}:${action}:${JSON.stringify(payload)}:${Date.now()}`,
      });
      setNote(`已在模拟器中执行 ${action}（不会控制真实设备）。`);
      await qc.invalidateQueries({ queryKey: ['device-simulators'] });
    } catch (err) {
      setNote(err instanceof Error ? err.message : '模拟命令失败');
    }
  };
  return (
    <Card className="stack-sm">
      <div>
        <div className="section-title">设备模拟器（仅模拟）</div>
        <p className="muted-xs">
          只维护本地模拟状态与命令记录；不接入真实设备，不调用 device.control 工具，执行器仍默认拒绝。
        </p>
      </div>
      <div className="inline-actions">
        <select
          className="control node-select"
          value={deviceType}
          onChange={(e) => setDeviceType(e.target.value)}
        >
          <option value="light">灯</option>
          <option value="speaker">音箱</option>
          <option value="thermostat">温控器</option>
          <option value="display">显示屏</option>
          <option value="generic">通用</option>
        </select>
        <input
          className="control"
          placeholder="设备名称"
          maxLength={80}
          value={name}
          onChange={(e) => setName(e.target.value)}
        />
        <Button onClick={() => void create()}>创建模拟器</Button>
      </div>
      {note && <div className="sub-card muted-xs">{note}</div>}
      {sims.isLoading ? (
        <Spinner />
      ) : sims.data?.items?.length ? (
        <div className="stack-sm">
          {sims.data.items.map((s) => (
            <div key={s.id} className="item-card">
              <div className="panel-head">
                <div className="badge-row">
                  <Badge tone="amber">模拟</Badge>
                  <span className="strong">{s.name}</span>
                  <span className="muted-xs">
                    {s.deviceType} · v{s.version} · 电源 {s.state.power ? '开' : '关'} · 音量 {s.state.volume ?? '-'} · 灯 {s.state.led ?? 'off'}
                  </span>
                </div>
                <div className="inline-actions">
                  <button type="button" className="btn secondary small" onClick={() => void command(s, 'set_power', { on: !s.state.power })}>
                    {s.state.power ? '关闭电源' : '打开电源'}
                  </button>
                  <button type="button" className="btn secondary small" onClick={() => void command(s, 'set_led', { color: s.state.led === 'green' ? 'off' : 'green' })}>
                    切换绿灯
                  </button>
                </div>
              </div>
              <div className="muted-xs mt-1">{s.disclaimer ?? '设备模拟器（仅模拟，不会控制真实设备）'}</div>
            </div>
          ))}
        </div>
      ) : (
        <div className="empty-inline">还没有模拟器。</div>
      )}
    </Card>
  );
}

export function MediaManager() {
  const [advanced, setAdvanced] = useState(false);
  const qc = useQueryClient();
  const [note, setNote] = useState<string | null>(null);
  const list = useQuery({
    queryKey: ['media-list'],
    queryFn: () => api.get<{ items: MediaItem[] }>('/media'),
  });
  const upload = async (file: File | undefined) => {
    if (!file) return;
    try {
      const form = new FormData();
      form.append('file', file, file.name);
      await uploadFormData(`/media?retentionClass=user_managed&captureSource=file&capturePurpose=record&sourceChannel=web`, form);
      setNote('已上传并记录采集来源元数据（file / record）。');
      await qc.invalidateQueries({ queryKey: ['media-list'] });
    } catch (err) {
      setNote(err instanceof Error ? err.message : '上传失败');
    }
  };
  return (
    <div className="stack">
      <SettingsTabs label="媒体与设备设置" advanced={advanced} onChange={setAdvanced} />
      <div className="settings-pane" hidden={advanced}>
        <Card className="stack-sm">
          <div className="panel-head">
            <div>
              <div className="section-title">媒体库与声明/推断</div>
              <p className="muted-xs">
                区分「你提供的说明」与「模型自动推断」；删除前展示影响范围，确认后级联清理派生数据并删除物理文件。
              </p>
            </div>
            <label className="btn secondary file-btn">
              上传到媒体库
              <input
                type="file"
                className="input-hidden"
                accept="image/jpeg,image/png,image/webp,image/gif,audio/mpeg,audio/wav,audio/mp4,audio/ogg,application/pdf,text/plain,text/markdown,.docx"
                onChange={(e) => void upload(e.target.files?.[0])}
              />
            </label>
          </div>
          {note && <div className="sub-card muted-xs">{note}</div>}
          {list.isLoading ? (
            <Spinner />
          ) : list.data?.items?.length ? (
            <div className="stack-sm">
              {list.data.items.map((m) => (
                <MediaCard key={m.mediaId} item={m} onDeleted={() => setNote('已删除并触达传播；物理文件清理任务已入队/执行。')} />
              ))}
            </div>
          ) : (
            <div className="empty-inline">媒体库为空。</div>
          )}
        </Card>
      </div>
      {advanced && <DeviceSimulatorPanel />}
    </div>
  );
}
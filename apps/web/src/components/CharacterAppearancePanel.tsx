import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, uploadFormData } from '../api/client';
import { useAuth } from '../auth/auth';
import { Button, Card, ErrorText, Spinner } from './ui';
import {
  FALLBACK_ORDER,
  resolveExpressionAsset,
  supportsMouthSync,
  createSimulatedAdvancedRenderer,
  type CharacterExpression,
  type CharacterRenderer,
} from '../characters/renderer';

interface Appearance {
  packId: string;
  name: string;
  version: string;
  renderer: 'static' | 'sprite';
  manifest: {
    base: string;
    avatar?: string;
    preview?: string;
    fallback?: CharacterExpression;
    expressions?: Record<string, string>;
    speaking?: { active?: string };
    canvas: { width: number; height: number; anchorX: number; anchorY: number };
  };
  assets: Record<string, { url: string; mime: string }>;
  display?: { hidden: boolean; scale: number };
}

const EXPRESSIONS: CharacterExpression[] = [...FALLBACK_ORDER];

export function CharacterStage({
  appearance,
  avatarUrl,
  name,
  expression,
  speaking,
  hidden = false,
  scale = 1,
  reduceMotion = false,
}: {
  appearance: Appearance | null;
  avatarUrl?: string | null;
  name: string;
  expression: CharacterExpression;
  speaking: boolean;
  hidden?: boolean;
  scale?: number;
  reduceMotion?: boolean;
}) {
  const [failed, setFailed] = useState(false);
  const rendererRef = useRef<CharacterRenderer | null>(null);
  useEffect(() => () => rendererRef.current?.destroy(), []);
  if (hidden) return null;
  if (!appearance || failed) {
    return avatarUrl ? (
      <img data-testid="character-fallback-avatar" src={avatarUrl} alt={name} className="h-20 w-20 rounded-full object-cover" />
    ) : (
      <div data-testid="character-fallback-avatar" className="flex h-20 w-20 items-center justify-center rounded-full bg-indigo-100 text-lg font-semibold text-indigo-700">
        {name.slice(0, 1)}
      </div>
    );
  }
  const resolved = resolveExpressionAsset({
    expression,
    speaking: speaking && !reduceMotion ? speaking : false,
    assets: appearance.assets,
    manifest: appearance.manifest,
  });
  if (!resolved.url) {
    return avatarUrl ? (
      <img data-testid="character-fallback-avatar" src={avatarUrl} alt={name} className="h-20 w-20 rounded-full object-cover" />
    ) : (
      <div className="text-xs text-slate-600">形象不可用，继续文字交流</div>
    );
  }
  const simulated = createSimulatedAdvancedRenderer('live2d');
  return (
    <div
      data-testid="character-stage"
      data-expression={expression}
      data-speaking={speaking ? 'true' : 'false'}
      data-resolved-via={resolved.via}
      data-renderer={appearance.renderer}
      data-mouth-sync={supportsMouthSync(simulated) ? 'true' : 'false'}
      className="relative flex flex-col items-center"
    >
      <img
        src={resolved.url}
        alt={`${name} ${expression}`}
        data-testid="character-image"
        onError={() => setFailed(true)}
        style={{
          transform: `scale(${scale})`,
          transition: reduceMotion ? 'none' : 'transform 160ms ease, opacity 160ms ease',
          opacity: speaking ? 1 : 0.97,
        }}
        className="max-h-64 max-w-full rounded-2xl object-contain"
      />
      <div className="mt-1 text-xs text-slate-600" data-testid="character-state">
        {speaking ? '正在说话' : `表情：${expression}`}
        {resolved.via === 'base' || resolved.via === 'avatar' ? `（回退：${resolved.via}）` : ''}
        {reduceMotion ? ' · 已减少动态效果' : ''}
      </div>
      {resolved.warning && <div className="text-[11px] text-amber-700">{resolved.warning}</div>}
    </div>
  );
}

export function CharacterAppearancePanel({ agentId, avatarUrl, name }: { agentId: string; avatarUrl?: string | null; name: string }) {
  const { me } = useAuth();
  const qc = useQueryClient();
  const isOwner = me?.user?.role === 'owner';
  const [error, setError] = useState<unknown>(null);
  const [msg, setMsg] = useState('');
  const [expression, setExpression] = useState<CharacterExpression>('calm');
  const [speaking, setSpeaking] = useState(false);
  const [reduceMotion, setReduceMotion] = useState(false);
  const [previewManifest, setPreviewManifest] = useState<any>(null);
  const [previewError, setPreviewError] = useState<any>(null);
  const [previewFile, setPreviewFile] = useState<File | null>(null);
  const [selectedPackId, setSelectedPackId] = useState('');

  const packs = useQuery({
    queryKey: ['character-packs'],
    enabled: isOwner,
    queryFn: () => api.get<{ items: any[] }>('/characters/packs'),
  });
  const appearance = useQuery({
    queryKey: ['character-appearance', agentId],
    queryFn: () => api.get<{ appearance: Appearance | null }>(`/characters/agents/${agentId}/appearance`),
  });
  const current = appearance.data?.appearance ?? null;
  useEffect(() => {
    if (current?.packId && !selectedPackId) setSelectedPackId(current.packId);
  }, [current?.packId, selectedPackId]);

  const preview = async () => {
    setError(null);
    setPreviewError(null);
    setPreviewManifest(null);
    setMsg('');
    if (!previewFile) {
      setError(new Error('请选择形象包 ZIP'));
      return;
    }
    try {
      const form = new FormData();
      form.append('file', previewFile);
      const res = await uploadFormData<{ ok: boolean; manifest: any; errors: any[]; warnings: any[] }>('/characters/packs/preview', form);
      if (!res.ok) setPreviewError(res);
      else {
        setPreviewManifest(res.manifest);
        setMsg(`预览通过：${res.manifest.name} v${res.manifest.version}（不改变当前绑定）`);
      }
    } catch (e) {
      setError(e);
    }
  };
  const importPack = async () => {
    setError(null);
    if (!previewFile) return;
    try {
      const form = new FormData();
      form.append('file', previewFile);
      await uploadFormData('/characters/packs/import', form);
      setMsg('形象包已导入（尚未应用到伙伴）');
      await qc.invalidateQueries({ queryKey: ['character-packs'] });
    } catch (e) {
      setError(e);
    }
  };
  const bind = async () => {
    setError(null);
    if (!selectedPackId) return;
    try {
      await api.put(`/characters/agents/${agentId}/appearance`, { packId: selectedPackId, visible: true });
      setMsg('已应用到当前伙伴；对话、人格版本、记忆与关系不变');
      await qc.invalidateQueries({ queryKey: ['character-appearance', agentId] });
      await qc.invalidateQueries({ queryKey: ['character-packs'] });
    } catch (e) {
      setError(e);
    }
  };
  const clear = async () => {
    setError(null);
    try {
      await api.del(`/characters/agents/${agentId}/appearance`);
      setMsg('已恢复默认头像');
      await qc.invalidateQueries({ queryKey: ['character-appearance', agentId] });
      await qc.invalidateQueries({ queryKey: ['character-packs'] });
    } catch (e) {
      setError(e);
    }
  };
  const removePack = async (id: string) => {
    setError(null);
    try {
      await api.del(`/characters/packs/${id}`);
      await qc.invalidateQueries({ queryKey: ['character-packs'] });
    } catch (e) {
      setError(e);
    }
  };
  const toggleDisplay = async (hidden: boolean, scale: number) => {
    setError(null);
    try {
      await api.put(`/characters/agents/${agentId}/display`, { hidden, scale });
      await qc.invalidateQueries({ queryKey: ['character-appearance', agentId] });
    } catch (e) {
      setError(e);
    }
  };

  if (appearance.isLoading) return <Spinner />;
  return (
    <div className="character-panel space-y-4">
      <ErrorText error={error} />
      {msg && <div className="rounded border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs text-emerald-800">{msg}</div>}
      <Card className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="text-sm font-semibold text-slate-800">形象与声音（仅外观，不改人格/记忆/关系/目标）</div>
          <div className="flex flex-wrap gap-1">
            {EXPRESSIONS.map((e) => (
              <button
                key={e}
                type="button"
                data-testid={`character-expression-${e}`}
                onClick={() => {
                  setExpression(e);
                  setSpeaking(false);
                }}
                className={`rounded px-2 py-1 text-xs ${expression === e ? 'bg-slate-900 text-white' : 'bg-slate-100 text-slate-700'}`}
              >
                {e}
              </button>
            ))}
            <Button variant="secondary" onClick={() => setSpeaking((v) => !v)}>
              {speaking ? '停止朗读' : '模拟朗读'}
            </Button>
            <label className="flex items-center gap-1 text-xs">
              <input type="checkbox" checked={reduceMotion} onChange={(e) => setReduceMotion(e.target.checked)} /> 减少动态
            </label>
          </div>
        </div>
        <CharacterStage
          appearance={current}
          avatarUrl={avatarUrl}
          name={name}
          expression={expression}
          speaking={speaking}
          hidden={Boolean(current?.display?.hidden)}
          scale={Number(current?.display?.scale ?? 1)}
          reduceMotion={reduceMotion}
        />
        {current && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600">
            <span>当前：{current.name} v{current.version}（{current.renderer}）</span>
            <Button variant="secondary" onClick={() => toggleDisplay(!current.display?.hidden, Number(current.display?.scale ?? 1))}>
              {current.display?.hidden ? '显示立绘' : '隐藏立绘'}
            </Button>
            <Button variant="secondary" onClick={() => toggleDisplay(Boolean(current.display?.hidden), Number(current.display?.scale ?? 1) === 1 ? 0.8 : 1)}>
              缩放 {Number(current.display?.scale ?? 1) === 1 ? '80%' : '100%'}
            </Button>
            {isOwner && <Button variant="secondary" onClick={clear}>恢复默认头像</Button>}
          </div>
        )}
      </Card>
      {isOwner && (
        <Card className="space-y-3">
          <div className="text-sm font-semibold text-slate-800">所有者管理：导入与预览形象包</div>
          <input
            type="file"
            accept=".zip,application/zip"
            data-testid="character-pack-file"
            onChange={(e) => {
              setPreviewFile(e.target.files?.[0] ?? null);
              setPreviewManifest(null);
              setPreviewError(null);
            }}
          />
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" onClick={preview}>预览</Button>
            <Button onClick={importPack}>导入（不自动绑定）</Button>
          </div>
          {previewError?.errors?.length > 0 && (
            <div className="rounded border border-rose-200 bg-rose-50 p-2 text-xs text-rose-800" data-testid="character-pack-errors">
              {previewError.errors.map((e: any, i: number) => (
                <div key={i}>[{e.field}{e.file ? ` / ${e.file}` : ''}] {e.reason}；修复：{e.fix}</div>
              ))}
            </div>
          )}
          {previewManifest && (
            <pre className="max-h-40 overflow-auto rounded bg-slate-50 p-2 text-xs">{JSON.stringify(previewManifest, null, 2)}</pre>
          )}
          <div className="space-y-1">
            {(packs.data?.items ?? []).map((p) => (
              <label key={p.id} className="flex items-center justify-between rounded border border-slate-100 px-2 py-1 text-xs">
                <span>
                  <input type="radio" name="pack" checked={selectedPackId === p.id} onChange={() => setSelectedPackId(p.id)} /> {p.name} v{p.version}（{p.renderer}，引用 {p.referenceCount}）
                </span>
                <button type="button" className="text-rose-600" onClick={() => removePack(p.id)}>卸载</button>
              </label>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <Button onClick={bind} disabled={!selectedPackId}>应用到当前伙伴（{name}）</Button>
            <span className="text-xs text-slate-600">可见范围：当前租户内该伙伴对话；默认不随私人对话导出。</span>
          </div>
          <div className="text-[11px] text-slate-500">
            声音：形象包只声明音色别名，不修改模型连接/不上传声音/不触发后台合成；请在语音设置中显式选择本地已授权音色。
          </div>
        </Card>
      )}
    </div>
  );
}
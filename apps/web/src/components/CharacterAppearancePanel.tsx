import { useEffect, useState } from 'react';
import { Live2DStage } from '../characters/Live2DStage';
import type { CharacterPackManifest } from '@pilgrim/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, uploadFormData } from '../api/client';
import { useAuth } from '../auth/auth';
import { Button, Card, ErrorText, Spinner } from './ui';
import {
  FALLBACK_ORDER,
  resolveExpressionAsset,
  EXPRESSION_LABEL,
  type CharacterExpression,
} from '../characters/renderer';

interface Appearance {
  packId: string;
  name: string;
  version: string;
  renderer: CharacterPackManifest['renderer'];
  manifest: CharacterPackManifest;
  visible?: boolean;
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
  const [failed, setFailed] = useState<string[]>([]);
  const [systemReduced, setSystemReduced] = useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  useEffect(() => {
    const pref = window.matchMedia('(prefers-reduced-motion: reduce)');
    const update = () => setSystemReduced(pref.matches);
    pref.addEventListener('change', update);
    return () => pref.removeEventListener('change', update);
  }, []);
  reduceMotion ||= systemReduced;
  if (hidden || appearance?.visible === false) return null;
  const avatar = avatarUrl && !failed.includes(avatarUrl)
    ? <img data-testid="character-fallback-avatar" src={avatarUrl} alt={name} className="avatar-xl"
        onError={() => setFailed(old => [...old, avatarUrl])} />
    : <div data-testid="character-fallback-avatar" className="avatar-xl fallback">{name.slice(0, 1)}</div>;
  if (!appearance) return avatar;
  const resolved = resolveExpressionAsset({
    expression, speaking: speaking && !reduceMotion,
    assets: Object.fromEntries(Object.entries(appearance.assets).filter(([, a]) => !failed.includes(a.url))),
    manifest: appearance.renderer === 'static' ? { ...appearance.manifest, expressions: undefined } : appearance.manifest,
  });
  const poster = resolved.url ? (
    <img src={resolved.url} alt={name + ' · ' + EXPRESSION_LABEL[expression]} data-testid="character-image"
      onError={() => setFailed(old => [...old, resolved.url!])}
      style={{ transform: 'scale(' + scale + ')' }} className="character-img" />
  ) : avatar;
  const animated = appearance.renderer === 'live2d' && !reduceMotion;
  return (
    <div data-testid="character-stage" data-expression={expression} data-speaking={speaking}
      data-resolved-via={resolved.via} data-renderer={appearance.renderer} data-mouth-sync="false"
      className="character-stage">
      {animated ? <Live2DStage key={appearance.packId} source={appearance} name={name}
        scale={scale} speaking={speaking} expression={expression} poster={poster} /> : poster}
      <div className="muted-xs" data-testid="character-state">
        {speaking ? '正在说话 · ' : ''}{EXPRESSION_LABEL[expression]}
        {reduceMotion && ' · 已减少动态效果'}
        {!animated && resolved.via === 'base' && appearance.renderer === 'sprite' && ' · 基础立绘'}
      </div>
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
    <div className="character-panel stack">
      <ErrorText error={error} />
      {msg && <div className="notice green">{msg}</div>}
      <Card className="stack-sm">
        <div className="panel-head">
          <div className="subtitle">形象与声音（仅外观，不改人格/记忆/关系/目标）</div>
          <div className="expression-row">
            {EXPRESSIONS.map((e) => (
              <button
                key={e}
                type="button"
                data-testid={`character-expression-${e}`}
                aria-pressed={expression === e}
                onClick={() => {
                  setExpression(e);
                  setSpeaking(false);
                }}
                className={`expression-pill ${expression === e ? 'active' : ''}`}
              >
                {EXPRESSION_LABEL[e]}
              </button>
            ))}
            <Button variant="secondary" onClick={() => setSpeaking((v) => !v)}>
              {speaking ? '停止朗读' : '模拟朗读'}
            </Button>
            <label className="check-row small">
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
          <div className="inline-actions muted-xs">
            <span>当前：{current.name} v{current.version}（{current.renderer === 'live2d' ? 'Live2D' : current.renderer === 'sprite' ? '表情差分' : '静态立绘'}）</span>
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
        <Card className="stack-sm">
          <div className="subtitle">所有者管理：导入与预览形象包</div>
          <p className="muted-xs">支持静态立绘、表情差分和 Live2D。动态模型需在服务器单独配置 Cubism Core，缺少时显示基础立绘。</p>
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
          <div className="inline-actions">
            <Button variant="secondary" onClick={preview}>预览</Button>
            <Button onClick={importPack}>导入（不自动绑定）</Button>
          </div>
          {previewError?.errors?.length > 0 && (
            <div className="notice red" data-testid="character-pack-errors">
              {previewError.errors.map((e: any, i: number) => (
                <div key={i}>[{e.field}{e.file ? ` / ${e.file}` : ''}] {e.reason}；修复：{e.fix}</div>
              ))}
            </div>
          )}
          {previewManifest && (
            <pre className="code max-h-40">{JSON.stringify(previewManifest, null, 2)}</pre>
          )}
          <div className="stack-xs">
            {(packs.data?.items ?? []).map((p) => (
              <label key={p.id} className="pack-row">
                <span>
                  <input type="radio" name="pack" checked={selectedPackId === p.id} onChange={() => setSelectedPackId(p.id)} /> {p.name} v{p.version}（{p.renderer === 'live2d' ? 'Live2D' : p.renderer === 'sprite' ? '表情差分' : '静态立绘'}，引用 {p.referenceCount}）
                </span>
                <button type="button" className="danger-link" onClick={() => removePack(p.id)}>卸载</button>
              </label>
            ))}
          </div>
          <div className="inline-actions">
            <Button onClick={bind} disabled={!selectedPackId}>应用到当前伙伴（{name}）</Button>
            <span className="muted-xs">可见范围：当前租户内该伙伴对话；默认不随私人对话导出。</span>
          </div>
          <div className="muted-xs">
            声音：形象包只声明音色别名，不修改模型连接/不上传声音/不触发后台合成；请在语音设置中显式选择本地已授权音色。
          </div>
        </Card>
      )}
    </div>
  );
}
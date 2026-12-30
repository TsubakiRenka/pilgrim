import { SettingsTabs } from './SettingsTabs';
import { useEffect, useRef, useState, useMemo } from 'react';
import { Live2DStage } from '../characters/Live2DStage';
import type { CharacterPackManifest } from '@pilgrim/contracts';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { uploadCharacter } from '../characters/upload';
import { onlineCoreEnabled } from '../characters/core';
import { api, ApiError } from '../api/client';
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
  controls, audio, replay, online,
}: {
  appearance: Appearance | null;
  avatarUrl?: string | null;
  name: string;
  expression: CharacterExpression;
  speaking: boolean;
  hidden?: boolean;
  scale?: number;
  reduceMotion?: boolean;
  controls?: boolean; audio?: HTMLAudioElement; replay?: number; online?: boolean;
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
      data-resolved-via={resolved.via} data-renderer={appearance.renderer} data-mouth-sync={animated && speaking && !!audio ? "activity" : "false"}
      className="character-stage">
      {animated ? <Live2DStage key={appearance.packId} source={appearance} name={name}
        scale={scale} speaking={speaking} expression={expression} poster={poster} controls={controls} audio={audio} online={online} replay={replay} /> : poster}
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
  const [advanced, setAdvanced] = useState(false);
  const [reduceMotion, setReduceMotion] = useState(false);
  const [replay, setReplay] = useState(0);
  const userId = me?.user.id ?? '';
  const [choice, setChoice] = useState<{userId: string; enabled: boolean} | null>(null);
  const online = choice?.userId === userId ? choice.enabled : onlineCoreEnabled(userId);
  const [progress, setProgress] = useState<number | null>(null);
  const [audition, setAudition] = useState('');
  const importPanel = useRef<HTMLDivElement>(null);
  const upload = useRef<AbortController | null>(null);
  useEffect(() => () => { upload.current?.abort(); }, []);
  const [previewManifest, setPreviewManifest] = useState<any>(null);
  const [previewError, setPreviewError] = useState<any>(null);
  const [previewFile, setPreviewFile] = useState<File | null>(null);
  const [selectedPackId, setSelectedPackId] = useState('');

  const packs = useQuery({
    queryKey: ['character-packs', userId],
    enabled: isOwner,
    queryFn: () => api.get<{ items: any[] }>('/characters/packs'),
  });
  const appearance = useQuery({
    queryKey: ['character-appearance', agentId, userId],
    enabled: !!userId,
    queryFn: () => api.get<{ appearance: Appearance | null }>(`/characters/agents/${agentId}/appearance`),
  });
  const current = appearance.data?.appearance ?? null;
  useEffect(() => {
    if (current?.packId && !selectedPackId) setSelectedPackId(current.packId);
  }, [current?.packId, selectedPackId]);

  const trial = useMemo<Appearance | null>(() => {
    const pack = packs.data?.items.find(p => p.id === audition);
    if (!pack) return null;
    const assets = Object.fromEntries(pack.assetPaths.map((path: string) => [path, {
      mime: /\.png$/i.test(path) ? 'image/png' : /\.webp$/i.test(path) ? 'image/webp' :
        /\.json$/i.test(path) ? 'application/json' : 'application/octet-stream',
      url: '/api/characters/packs/' + pack.id + '/assets/' + path.split('/').map(encodeURIComponent).join('/'),
    }]));
    return { ...pack, packId: pack.id, assets };
  }, [packs.data, audition]);
  const submit = async (mode: 'preview' | 'import') => {
    if (!previewFile || upload.current) return;
    setError(null);
    setPreviewError(null);
    setPreviewManifest(null);
    setMsg('');
    const controller = new AbortController();
    upload.current = controller;
    setProgress(0);
    try {
      const res = await uploadCharacter<{ok?: boolean; id: string; manifest: CharacterPackManifest;
        warnings?: {reason: string}[]}>(previewFile, mode, controller.signal, setProgress);
      if (res.ok === false) setPreviewError(res);
      else if (mode === 'preview') {
        setPreviewManifest(res);
        setMsg(`预览通过：${res.manifest.name} v${res.manifest.version}（不改变当前绑定）`);
      } else {
        setSelectedPackId(res.id);
        setMsg('形象包已导入（尚未应用到伙伴）');
        await qc.invalidateQueries({ queryKey: ['character-packs'] });
        setAudition(res.manifest.renderer === 'live2d' ? res.id : '');
      }
    } catch (e) {
      if (e instanceof ApiError && e.details) setPreviewError(e.details);
      setError(e);
    } finally {
      upload.current = null;
      setProgress(null);
    }
  };
  const bind = async () => {
    setError(null);
    if (!selectedPackId) return;
    try {
      await api.put(`/characters/agents/${agentId}/appearance`, { packId: selectedPackId, visible: true });
      setAudition('');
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
      setAudition('');
      setSelectedPackId('');
      setMsg('已恢复默认头像');
      await qc.invalidateQueries({ queryKey: ['character-appearance', agentId] });
      await qc.invalidateQueries({ queryKey: ['character-packs'] });
    } catch (e) {
      setError(e);
    }
  };
  const removePack = async (id: string) => {
    if (!window.confirm('确定卸载这个形象包吗？')) return;
    setError(null);
    try {
      await api.del(`/characters/packs/${id}`);
      if (selectedPackId === id) setSelectedPackId('');
      if (audition === id) setAudition('');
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

  const shown = trial ?? current;
  const options = EXPRESSIONS.filter((key, index) =>
    shown?.renderer === 'live2d' || index < 8 || !!shown?.manifest.expressions?.[key]);
  if (!userId || appearance.isLoading) return <Spinner />;
  return (
    <div className="character-panel stack">
      <ErrorText error={error ?? appearance.error ?? packs.error} />
      {msg && <div className="notice green">{msg}</div>}
      <SettingsTabs label="形象设置" advanced={advanced} onChange={setAdvanced} />
      {advanced && <Card className="stack-sm">
        <div className="subtitle">Live2D 运行库</div>
        <p className="muted-sm">优先使用本地 Cubism Core。缺少运行库时会显示静态封面。</p>
        <label className="check-row small">
          <input type="checkbox" checked={online} onChange={e => {
            try {
              localStorage.setItem('pilgrim.live2d.online.' + userId, e.target.checked ? 'yes' : 'no');
              setChoice({userId, enabled: e.target.checked});
            } catch { setError(Error('浏览器未允许保存偏好')); }
          }} />
          缺少本地运行库时，允许本浏览器从 Live2D 官网加载指定版本的 Core。关闭后刷新生效。
        </label>
        {isOwner && <p className="muted-xs">可在常规设置中选择 ZIP 并点击预览，在这里查看资源清单和校验提示。</p>}
          {previewManifest && (
            <details><summary>查看清单与提示（{previewManifest.warnings?.length ?? 0}）</summary>
              <pre className="code max-h-40">{JSON.stringify(previewManifest, null, 2)}</pre>
            </details>
          )}
      </Card>}
      <div className="settings-pane stack" hidden={advanced}>
        <Card className="stack-sm">
          <div className="panel-head">
            <div className="subtitle">形象与声音（仅外观，不改人格/记忆/关系/目标）</div>
            <div className="expression-row">
              {options.map((e) => (
                <button
                  key={e}
                  type="button"
                  data-testid={`character-expression-${e}`}
                  aria-pressed={expression === e}
                  onClick={() => {
                    setExpression(e);
                    setReplay(v => v + 1);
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
          <div className="subtitle">Live2D 预览与试播</div>
          {shown?.renderer !== 'live2d' && !packs.isLoading && !packs.error && (
            <div className="sub-card stack-sm">
              <p className="muted-sm">{!isOwner ? '当前没有启用 Live2D 形象，请由所有者选择模型。' :
                packs.data?.items.some(p => p.renderer === 'live2d')
                  ? '下方已导入 Live2D 模型。选中模型，点击「试播所选形象」即可在这里播放。'
                  : '尚未导入 Live2D 模型。导入模型 ZIP 即可试播，应用后才会替换当前形象。'}</p>
              {isOwner && <div className="inline-actions">
                <Button variant="secondary" onClick={() => importPanel.current?.scrollIntoView({block:'start'})}>导入或选择形象包</Button>
              </div>}
            </div>
          )}
          {shown?.renderer === 'live2d' && reduceMotion && <p className="muted-sm">已开启「减少动态」，关闭后可播放模型动作。</p>}
          {trial && <div className="inline-actions" role="status">
            试播中 · {trial.name}（尚未应用）
            <Button variant="secondary" onClick={() => setAudition('')}>结束试播</Button>
          </div>}
          {shown?.renderer === 'live2d' && <p className="muted-xs">运行库加载失败时，请检查「高级设置」中的 Live2D 运行库选项。</p>}
          <CharacterStage
            appearance={trial ?? current}
            controls online={online} replay={replay}
            avatarUrl={avatarUrl}
            name={name}
            expression={expression}
            speaking={speaking}
            hidden={!trial && Boolean(current?.display?.hidden)}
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
            <div ref={importPanel} className="subtitle">所有者管理：导入与预览形象包</div>
            <p className="muted-xs">Live2D 运行目录放入一张 poster.png 或 poster.webp，连同模型和依赖压成 ZIP 即可。支持原有形象包。可直接导入试播，点击应用后才会切换形象。</p>
            <input
              type="file" disabled={progress !== null} aria-label="选择形象包 ZIP"
              accept=".zip,application/zip"
              data-testid="character-pack-file"
              onChange={(e) => {
                setMsg(''); setError(null); setPreviewFile(e.target.files?.[0] ?? null);
                setPreviewManifest(null);
                setPreviewError(null);
              }}
            />
            <div className="inline-actions">
              <Button variant="secondary" disabled={!previewFile || progress !== null} onClick={() => submit('preview')}>预览</Button>
              <Button disabled={!previewFile || progress !== null} onClick={() => submit('import')}>导入（不自动绑定）</Button>
            </div>
            {progress !== null && <div className="inline-actions" role="status">
              <progress value={progress} max={100} aria-label="上传进度" />
              {progress < 100 ? '上传中 ' + progress + '%' : '正在校验并处理资源…'}
              {progress < 100 && <Button variant="secondary" onClick={() => upload.current?.abort()}>取消上传</Button>}
            </div>}
            {previewError?.errors?.length > 0 && (
              <div className="notice red" data-testid="character-pack-errors">
                {previewError.errors.map((e: any, i: number) => (
                  <div key={i}>[{e.field}{e.file ? ` / ${e.file}` : ''}] {e.reason}；修复：{e.fix}</div>
                ))}
              </div>
            )}
            {previewManifest && <div><Button variant="secondary" onClick={() => setAdvanced(true)}>查看清单与提示（{previewManifest.warnings?.length ?? 0}）</Button></div>}
            <div className="stack-xs">
              {(packs.data?.items ?? []).map((p) => (
                <label key={p.id} className="pack-row">
                  <span>
                    <input type="radio" name="pack" checked={selectedPackId === p.id} onChange={() => {setSelectedPackId(p.id); setAudition('');}} /> {p.name} v{p.version}（{p.renderer === 'live2d' ? 'Live2D' : p.renderer === 'sprite' ? '表情差分' : '静态立绘'}，引用 {p.referenceCount}）
                  </span>
                  <button type="button" className="danger-link" onClick={() => removePack(p.id)}>卸载</button>
                </label>
              ))}
            </div>
            <div className="inline-actions">
              <Button variant="secondary" onClick={() => setAudition(selectedPackId)} disabled={!selectedPackId}>试播所选形象</Button>
              <Button onClick={bind} disabled={!selectedPackId}>应用到当前伙伴（{name}）</Button>
              <span className="muted-xs">可见范围：当前租户内该伙伴对话；默认不随私人对话导出。</span>
            </div>
            <div className="muted-xs">
              声音：形象包只声明音色别名，不修改模型连接/不上传声音/不触发后台合成；请在语音设置中显式选择本地已授权音色。
            </div>
          </Card>
        )}
      </div>
    </div>
  );
}
import { useEffect, useRef, useState } from 'react';
import type { Live2DInstance } from 'live2d-web';
import { loadOfficialCore } from './core';
import { mouthMeter } from './mouth';
import { Button } from '../components/ui';
import { live2dCue, type CharacterPackManifest } from '@pilgrim/contracts';
import type { CharacterExpression } from './renderer';

type Source = {
  packId: string;
  manifest: CharacterPackManifest;
  assets: Record<string, { url: string; mime: string }>;
};

// The executable Core is provisioned by the operator, never by the character pack.
export function Live2DStage({
  source,
  name,
  expression,
  speaking,
  scale,
  poster,
  audio, online, controls, replay,
}: {
  source: Source;
  name: string;
  expression: CharacterExpression;
  speaking: boolean;
  scale: number;
  poster: React.ReactNode;
  audio?: HTMLAudioElement;
  online?: boolean;
  controls?: boolean;
  replay?: number;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [model, setModel] = useState<Live2DInstance | null>(null);
  const [failed, setFailed] = useState('');
  const [attempt, retry] = useState(0);
  const [warning, warn] = useState('');
  const manual = useRef<(() => void) | null>(null);
  const { packId, manifest, assets } = source;
  useEffect(() => {
    const root = host.current!;
    setModel(null);
    setFailed('');
    warn('');
    let step = '浏览器需要开启 WebGL 2';
    const abort = new AbortController();
    const timeouts = new Set<number>();
    const cancelTimers = () => { for (const timer of timeouts) window.clearTimeout(timer); timeouts.clear(); };
    let runtime: Live2DInstance | undefined;
    const fail = () => {
      if (abort.signal.aborted) return;
      manual.current?.();
      cancelTimers();
      abort.abort();
      runtime?.dispose();
      setModel(null);
      setFailed(step);
    };
    const deadline = window.setTimeout(fail, 45000);
    timeouts.add(deadline);
    root.addEventListener('webglcontextlost', fail, true);
    async function load() {
      if (!manifest.model || !window.WebGL2RenderingContext) throw Error();
      step = online ? '官方运行库加载失败，请检查网络或改用本地运行库' : '请配置本地 Cubism Core 5.3，或在形象与声音中启用官方运行库';
      const { createLive2D, ensureCubismCore } = await import('live2d-web');
      if (abort.signal.aborted) return;
      try {
        await ensureCubismCore('/live2d/live2dcubismcore.min.js', { signal: abort.signal });
      } catch (err) {
        if (!online || abort.signal.aborted) throw err;
        await loadOfficialCore();
      }
      step = '请检查模型依赖、Core 版本和 WebGL 2';
      if (abort.signal.aborted) return;
      runtime = await createLive2D({
        container: root,
        signal: abort.signal,
        src: manifest.model,
        coreUrl: '/live2d/live2dcubismcore.min.js',
        fit: 'full',
        maxFps: 30,
        retries: 0,
        pauseWhenOffscreen: true,
        followPointer: false,
        onError: fail,
        async resolveAsset(path, signal) {
          window.clearTimeout(deadline);
          const timer = window.setTimeout(fail, 120000);
          timeouts.add(timer);
          try {
            const asset = assets[path];
            if (!asset?.url?.startsWith('/api/characters/packs/' + packId + '/assets/')) throw Error();
            const res = await fetch(asset.url, {
              signal: signal ?? abort.signal,
              mode: 'same-origin',
              credentials: 'same-origin',
              cache: 'no-store',
              redirect: 'error',
            });
            if (!res.ok || res.headers.get('content-type')?.split(';')[0] !== asset.mime) throw Error();
            const blob = await res.blob();
            return blob;
          } finally {
            window.clearTimeout(timer);
            timeouts.delete(timer);
          }
        },
      });
      window.clearTimeout(deadline);
      if (abort.signal.aborted) runtime.dispose();
      else setModel(runtime);
    }
    void load().catch(fail);
    return () => {
      window.clearTimeout(deadline);
      root.removeEventListener('webglcontextlost', fail, true);
      manual.current?.();
      cancelTimers();
      abort.abort();
      runtime?.dispose();
    };
  }, [packId, assets, manifest.model, online, attempt]);
  useEffect(() => {
    if (!model) return;
    const info = model.getModelInfo();
    const { expression: id, group } = live2dCue(manifest, expression, info.expressions, info.motions);
    let active = true;
    warn('');
    manual.current?.();
    if (id && info.expressions.includes(id)) {
      void model.expression(id, { fadeInMs: 270, fadeOutMs: 350 }).catch(() => {
        if (active) warn('表情加载失败，请检查表情文件');
      });
    } else {
      model.clearExpression();
      if (expression !== 'calm' && !group) warn('模型没有对应表情或动作，已使用日常形象');
    }
    if (group && info.motions[group]) {
      void model.motion(group, 0, { priority: 'force', fadeOutMs: 250 }).catch(() => {
        if (active) warn('动作加载失败，请检查动作文件');
      });
    }
    return () => { active = false; };
  }, [model, expression, manifest, replay]);
  useEffect(() => {
    if (!model) return;
    const follow = (event: PointerEvent) => {
      if (!manual.current) model.focusAt(event.clientX, event.clientY);
    };
    window.addEventListener('pointermove', follow, { passive: true });
    return () => window.removeEventListener('pointermove', follow);
  }, [model]);
  useEffect(() => {
    if (!model || !speaking) return;
    const mouth = model.getModelInfo().parameters?.find(p => p.id === 'ParamMouthOpenY');
    if (!mouth) return;
    const meter = mouthMeter(audio);
    const remove = model.addLipSync({ driver: { getMouthOpen: meter.read, isSpeaking: () => true } });
    return () => { remove(); meter.dispose(); };
  }, [model, speaking, audio]);

  const info = model?.getModelInfo();
  function gesture(ids: string[], value: number) {
    manual.current?.();
    if (!model || !info) return;
    const remove = ids.filter(id => info.parameters?.some(p => p.id === id))
      .map(id => model.addParameterDriver(id, { getValue: () => value }));
    const timer = window.setTimeout(() => manual.current?.(), value ? 950 : 170);
    manual.current = () => {
      window.clearTimeout(timer);
      remove.forEach(fn => fn());
      manual.current = null;
    };
  }
  return (
    <>
      <div
        ref={host}
        className="live2d-canvas"
        data-ready={!!model}
        role="img"
        aria-label={name + ' 的动态形象'}
        aria-hidden={!model}
        style={{ transform: 'scale(' + scale + ')' }}
      />
      {!model && poster}
      {!model && (
        <span className="muted-xs" role="status">
          {failed
            ? '动态形象未加载，已显示静态形象。' + failed
            : '正在加载动态形象…'}
        </span>
      )}
      {failed && controls && <Button variant="secondary" onClick={() => retry(v => v + 1)}>重新加载模型</Button>}
      {controls && warning && <span role="status">{warning}</span>}
      {controls && info && model && <details className="live2d-tests">
        <summary>试播模型动作 · {info.expressions.length} 个表情 / {Object.keys(info.motions).length} 组动作</summary>
        <div className="expression-row">
          {info.expressions.map(id => <Button key={id} variant="secondary"
            onClick={() => void model.expression(id).catch(() => warn('表情播放失败'))}>{id}</Button>)}
          <Button variant="secondary" onClick={() => model.clearExpression()}>清除表情</Button>
        </div>
        <div className="expression-row">
          {Object.entries(info.motions).filter(([, n]) => n).map(([group]) => <Button key={group} variant="secondary"
            onClick={() => void model.motion(group, 0).catch(() => warn('动作播放失败'))}>{group}</Button>)}
        </div>
        <div className="expression-row">
          {info.parameters?.some(p => p.id === 'ParamEyeLOpen') &&
            <Button variant="secondary" onClick={() => gesture(['ParamEyeLOpen', 'ParamEyeROpen'], 0)}>眨眼</Button>}
          {info.parameters?.some(p => p.id === 'ParamEyeBallX') && <>
            <Button variant="secondary" onClick={() => gesture(['ParamEyeBallX'], -0.7)}>左看</Button>
            <Button variant="secondary" onClick={() => gesture(['ParamEyeBallX'], 0.7)}>右看</Button>
          </>}
          {info.parameters?.some(p => p.id === 'ParamEyeBallY') &&
            <Button variant="secondary" onClick={() => gesture(['ParamEyeBallY'], -0.7)}>向下看</Button>}
        </div>
        {!info.parameters?.some(p => p.id === 'ParamMouthOpenY') && <p>模型缺少 ParamMouthOpenY，无法驱动口型。</p>}
      </details>}
    </>
  );
}

import { useEffect, useRef, useState } from 'react';
import type { Live2DInstance } from 'live2d-web';
import type { CharacterPackManifest } from '@pilgrim/contracts';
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
}: {
  source: Source;
  name: string;
  expression: CharacterExpression;
  speaking: boolean;
  scale: number;
  poster: React.ReactNode;
}) {
  const host = useRef<HTMLDivElement>(null);
  const [model, setModel] = useState<Live2DInstance | null>(null);
  const [failed, setFailed] = useState(false);
  const { packId, manifest, assets } = source;
  useEffect(() => {
    const root = host.current!;
    setModel(null);
    setFailed(false);
    const abort = new AbortController();
    let runtime: Live2DInstance | undefined;
    const fail = () => {
      if (abort.signal.aborted) return;
      abort.abort();
      runtime?.dispose();
      setModel(null);
      setFailed(true);
    };
    const deadline = window.setTimeout(fail, 20000);
    root.addEventListener('webglcontextlost', fail, true);
    async function load() {
      if (!manifest.model || !window.WebGL2RenderingContext) throw Error();
      const { createLive2D } = await import('live2d-web');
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
        followPointer: true,
        onError: fail,
        async resolveAsset(path, signal) {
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
          return res.blob();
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
      abort.abort();
      runtime?.dispose();
    };
  }, [packId, assets, manifest.model]);
  useEffect(() => {
    if (!model) return;
    const info = model.getModelInfo();
    const id = manifest.live2d?.expressions?.[expression] ?? expression;
    const group = manifest.live2d?.motions?.[expression];
    if (info.expressions.includes(id)) void model.expression(id).catch(() => {});
    else model.clearExpression();
    if (group && info.motions[group]) void model.motion(group, 0).catch(() => {});
  }, [model, expression, manifest.live2d]);
  useEffect(() => {
    if (!model || !speaking) return;
    const mouth = model.getModelInfo().parameters?.find((p) => p.id === 'ParamMouthOpenY');
    if (!mouth) return;
    // Speech activity only. Never open the microphone or infer phonemes.
    return model.addParameterDriver(mouth.id, {
      getValue: () => Math.min(mouth.maximum, 0.28 + 0.19 * Math.sin(performance.now() / 52)),
    });
  }, [model, speaking]);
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
            ? '动态形象未加载，已显示静态形象。请检查本地运行库、模型和 WebGL 2。'
            : '正在加载动态形象…'}
        </span>
      )}
    </>
  );
}

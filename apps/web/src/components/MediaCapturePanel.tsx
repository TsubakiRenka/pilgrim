import { useEffect, useRef, useState } from 'react';
import { ApiError, uploadFormData } from '../api/client';
import {
  captureLabel,
  captureUploadQuery,
  classifyCaptureError,
  encodeWavPcm16,
  isCurrentCaptureGeneration,
  nextCaptureGeneration,
} from '../lib/media-capture';

export interface CapturedMedia {
  mediaId: string;
  kind: string;
  mimeType: string;
  name: string;
  previewUrl?: string;
}

interface Props {
  conversationId: string | null;
  disabled?: boolean;
  /** U2：输入区麦克风短按入口/“＋”单次录音，每次数值递增触发开始录音（仍需预览确认才上传）。 */
  autoStartMicSignal?: number;
  onUploaded: (media: CapturedMedia) => void;
  onConsentRequired?: (scope: 'media.image' | 'media.audio', retry: () => void) => void;
}

type CaptureSource = 'camera' | 'screen' | 'microphone';

interface PendingCapture {
  kind: 'image' | 'audio';
  source: CaptureSource;
  blob: Blob;
  url: string;
  name: string;
  durationMs?: number;
}

const MAX_RECORD_MS = 60_000;

async function captureVideoFrame(stream: MediaStream): Promise<Blob> {
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;
  await video.play().catch(() => undefined);
  await new Promise((resolve) => window.setTimeout(resolve, 250));
  const canvas = document.createElement('canvas');
  canvas.width = video.videoWidth || 1280;
  canvas.height = video.videoHeight || 720;
  canvas.getContext('2d')?.drawImage(video, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.9));
  video.srcObject = null;
  if (!blob) throw new Error('capture_empty');
  return blob;
}

export function MediaCapturePanel({ conversationId, disabled, autoStartMicSignal, onUploaded, onConsentRequired }: Props) {
  const [busy, setBusy] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordingMs, setRecordingMs] = useState(0);
  const [note, setNote] = useState<string | null>(null);
  const [pending, setPending] = useState<PendingCapture | null>(null);

  const genRef = useRef(0);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const chunksRef = useRef<Float32Array[]>([]);
  const sampleRateRef = useRef(44100);
  const recordStartRef = useRef(0);
  const tickRef = useRef<number | null>(null);
  const autoStopRef = useRef<number | null>(null);
  const previewUrlRef = useRef<string | null>(null);

  const stopTracks = () => {
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
  };

  const closeAudio = () => {
    try {
      processorRef.current?.disconnect();
    } catch {
      /* noop */
    }
    processorRef.current = null;
    const ctx = audioCtxRef.current;
    audioCtxRef.current = null;
    if (ctx) void ctx.close().catch(() => undefined);
  };

  const clearRecordTimers = () => {
    if (tickRef.current !== null) window.clearInterval(tickRef.current);
    if (autoStopRef.current !== null) window.clearTimeout(autoStopRef.current);
    tickRef.current = null;
    autoStopRef.current = null;
  };

  const releaseMedia = () => {
    clearRecordTimers();
    stopTracks();
    closeAudio();
    chunksRef.current = [];
  };

  const revokePreviewUrl = () => {
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
    previewUrlRef.current = null;
  };

  const discardPending = () => {
    revokePreviewUrl();
    setPending(null);
  };

  const showPending = (p: PendingCapture) => {
    revokePreviewUrl();
    previewUrlRef.current = p.url;
    setPending(p);
  };

  useEffect(() => {
    if (!autoStartMicSignal) return;
    void startMic();
    // 仅在外部信号递增时触发一次；startMic 内部有 busy/recording 与代次防护。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [autoStartMicSignal]);

  useEffect(() => {
    return () => {
      genRef.current = nextCaptureGeneration(genRef.current);
      releaseMedia();
      revokePreviewUrl();
    };
  }, []);

  const captureCamera = async () => {
    if (busy || recording) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      setNote('当前浏览器或连接环境不支持摄像头（需要 HTTPS 或 localhost，且浏览器提供 getUserMedia）。');
      return;
    }
    const gen = nextCaptureGeneration(genRef.current);
    genRef.current = gen;
    discardPending();
    setBusy(true);
    setNote(null);
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      if (!isCurrentCaptureGeneration(gen, genRef.current)) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const blob = await captureVideoFrame(stream);
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
      if (!isCurrentCaptureGeneration(gen, genRef.current)) return;
      showPending({ kind: 'image', source: 'camera', blob, url: URL.createObjectURL(blob), name: 'camera.jpg' });
      setNote('摄像头轨道已立即停止。请预览后再决定确认上传或取消。');
    } catch (err) {
      stream?.getTracks().forEach((t) => t.stop());
      if (isCurrentCaptureGeneration(gen, genRef.current)) {
        const c = classifyCaptureError(err);
        setNote(c.message);
      }
    } finally {
      if (isCurrentCaptureGeneration(gen, genRef.current)) setBusy(false);
    }
  };

  const captureScreen = async () => {
    if (busy || recording) return;
    if (!navigator.mediaDevices?.getDisplayMedia) {
      setNote('当前浏览器不支持屏幕截取，请使用文件上传。');
      return;
    }
    const gen = nextCaptureGeneration(genRef.current);
    genRef.current = gen;
    discardPending();
    setBusy(true);
    setNote(null);
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
      if (!isCurrentCaptureGeneration(gen, genRef.current)) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      const blob = await captureVideoFrame(stream);
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
      if (!isCurrentCaptureGeneration(gen, genRef.current)) return;
      showPending({ kind: 'image', source: 'screen', blob, url: URL.createObjectURL(blob), name: 'screen.jpg' });
      setNote('仅截取一帧并已停止屏幕轨道。请预览后再决定确认上传或取消。');
    } catch (err) {
      stream?.getTracks().forEach((t) => t.stop());
      if (isCurrentCaptureGeneration(gen, genRef.current)) {
        const c = classifyCaptureError(err);
        setNote(c.message);
      }
    } finally {
      if (isCurrentCaptureGeneration(gen, genRef.current)) setBusy(false);
    }
  };

  const startMic = async () => {
    if (busy || recording) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      setNote('当前浏览器或连接环境不支持麦克风（需要 HTTPS 或 localhost，且浏览器提供 getUserMedia）。');
      return;
    }
    const gen = nextCaptureGeneration(genRef.current);
    genRef.current = gen;
    discardPending();
    setNote(null);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (!isCurrentCaptureGeneration(gen, genRef.current)) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      const ctx = new Ctx();
      audioCtxRef.current = ctx;
      sampleRateRef.current = ctx.sampleRate;
      chunksRef.current = [];
      const source = ctx.createMediaStreamSource(stream);
      const processor = ctx.createScriptProcessor(4096, 1, 1);
      processor.onaudioprocess = (ev) => {
        if (!isCurrentCaptureGeneration(gen, genRef.current)) return;
        chunksRef.current.push(new Float32Array(ev.inputBuffer.getChannelData(0)));
      };
      source.connect(processor);
      processor.connect(ctx.destination);
      processorRef.current = processor;
      recordStartRef.current = Date.now();
      setRecordingMs(0);
      setRecording(true);
      setNote('正在录音（最长 60 秒），停止后将先提供试听预览，不会自动上传。');
      tickRef.current = window.setInterval(() => {
        if (!isCurrentCaptureGeneration(gen, genRef.current)) return;
        setRecordingMs(Math.min(MAX_RECORD_MS, Date.now() - recordStartRef.current));
      }, 250);
      autoStopRef.current = window.setTimeout(() => {
        if (isCurrentCaptureGeneration(gen, genRef.current)) void stopMic(true);
      }, MAX_RECORD_MS);
    } catch (err) {
      releaseMedia();
      setRecording(false);
      setRecordingMs(0);
      const c = classifyCaptureError(err);
      setNote(c.message);
    }
  };

  const stopMic = async (autoStopped: boolean) => {
    const gen = genRef.current;
    const elapsed = Math.min(MAX_RECORD_MS, Date.now() - recordStartRef.current);
    const chunks = chunksRef.current;
    chunksRef.current = [];
    const sampleRate = sampleRateRef.current;
    clearRecordTimers();
    setRecording(false);
    setRecordingMs(elapsed);
    setBusy(true);
    releaseMedia();
    try {
      if (!isCurrentCaptureGeneration(gen, genRef.current)) return;
      let total = 0;
      for (const c of chunks) total += c.length;
      const maxSamples = Math.round((MAX_RECORD_MS / 1000) * sampleRate);
      if (total === 0) {
        setNote('未录到音频，已取消且未上传。');
        return;
      }
      if (total > maxSamples) {
        let remaining = maxSamples;
        const trimmed: Float32Array[] = [];
        for (const c of chunks) {
          if (remaining <= 0) break;
          const part = c.length <= remaining ? c : c.subarray(0, remaining);
          trimmed.push(new Float32Array(part));
          remaining -= part.length;
        }
        chunks.length = 0;
        chunks.push(...trimmed);
        total = maxSamples;
      }
      const durationMs = Math.round((total / sampleRate) * 1000);
      const wav = encodeWavPcm16(chunks, sampleRate);
      const blob = new Blob([wav.buffer as ArrayBuffer], { type: 'audio/wav' });
      showPending({
        kind: 'audio',
        source: 'microphone',
        blob,
        url: URL.createObjectURL(blob),
        name: 'microphone.wav',
        durationMs,
      });
      setNote(
        `${autoStopped ? '已到 60 秒上限并自动停止。' : '录音已停止。'}时长 ${(durationMs / 1000).toFixed(1)} 秒，请试听后确认上传或取消。`,
      );
    } finally {
      if (isCurrentCaptureGeneration(gen, genRef.current)) setBusy(false);
    }
  };

  const uploadBlob = async (blob: Blob, name: string, source: CaptureSource) => {
    if (!conversationId) throw new Error('请先选择会话');
    const form = new FormData();
    form.append('file', blob, name);
    return uploadFormData<{ media: { mediaId: string; kind: string; mimeType: string } }>(
      `/media?${captureUploadQuery(source, 'chat', conversationId)}`,
      form,
    );
  };

  const confirmUpload = async () => {
    const p = pending;
    if (!p || !conversationId || busy) return;
    const gen = genRef.current;
    setBusy(true);
    setNote(null);
    try {
      const res = await uploadBlob(p.blob, p.name, p.source);
      if (!isCurrentCaptureGeneration(gen, genRef.current)) return;
      previewUrlRef.current = null;
      setPending(null);
      const previewUrl = p.kind === 'image' ? p.url : undefined;
      if (p.kind === 'audio') URL.revokeObjectURL(p.url);
      onUploaded({
        mediaId: res.media.mediaId,
        kind: res.media.kind,
        mimeType: res.media.mimeType,
        name: p.name,
        previewUrl,
      });
      const scope = p.kind === 'image' ? 'media.image' : 'media.audio';
      setNote(
        `已加入待发送附件：${captureLabel(p.source, 'chat')} · 同意范围 ${scope} · 保留期限 session（提交后由媒体保留策略管理）。未自动发送。`,
      );
    } catch (err) {
      if (isCurrentCaptureGeneration(gen, genRef.current)) {
        if (err instanceof ApiError && err.code === 'CONSENT_REQUIRED' && onConsentRequired) {
          const scope = p.kind === 'image' ? 'media.image' : 'media.audio';
          setNote(`上传前需要授予「${scope}」同意：预览已保留、尚未上传；可取消，或在聊天内授权后重试。`);
          onConsentRequired(scope, () => { void confirmUpload(); });
        } else {
          const c = classifyCaptureError(err);
          const message = err instanceof Error && err.message ? err.message : c.message;
          setNote(`上传失败：${message}（可重试确认上传或取消，不影响文字聊天）。`);
        }
      }
    } finally {
      if (isCurrentCaptureGeneration(gen, genRef.current)) setBusy(false);
    }
  };

  const cancelPending = () => {
    genRef.current = nextCaptureGeneration(genRef.current);
    discardPending();
    setBusy(false);
    setNote('已取消预览，未上传任何内容。');
  };

  const off = !conversationId || disabled;
  const seconds = Math.min(60, Math.ceil(recordingMs / 1000));

  return (
    <div className="mb-2 rounded-lg border border-slate-200 bg-slate-50/60 p-2">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <span className="font-medium text-slate-600">单次采集（预览确认后才上传，不自动发送）：</span>
        <button
          type="button"
          data-testid="capture-camera"
          className="rounded-md border border-slate-300 bg-white px-2 py-1 text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          disabled={off || busy || recording}
          onClick={() => void captureCamera()}
        >
          📷 拍照
        </button>
        <button
          type="button"
          data-testid="capture-mic"
          className="rounded-md border border-slate-300 bg-white px-2 py-1 text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          disabled={off || busy}
          onClick={() => void (recording ? stopMic(false) : startMic())}
        >
          {recording ? '⏹ 停止录音' : '🎙 麦克风录音'}
        </button>
        <button
          type="button"
          data-testid="capture-screen"
          className="rounded-md border border-slate-300 bg-white px-2 py-1 text-slate-700 hover:bg-slate-50 disabled:opacity-50"
          disabled={off || busy || recording}
          onClick={() => void captureScreen()}
        >
          🖥 截取屏幕
        </button>
      </div>
      {recording && (
        <div role="status" className="mt-2 flex items-center gap-2 rounded-md border border-rose-200 bg-rose-50 px-2 py-1.5 text-xs text-rose-700">
          <span className="inline-block h-2 w-2 animate-pulse rounded-full bg-rose-600" />
          <span className="font-medium">正在录音 {seconds}s / 60s</span>
          <span className="text-rose-500">（到 60 秒自动停止并进入预览）</span>
        </div>
      )}
      {pending && (
        <div data-testid="capture-pending" className="mt-2 rounded-md border border-indigo-200 bg-white p-2 text-xs">
          <div className="mb-1.5 text-slate-600">
            <span className="font-medium">{captureLabel(pending.source, 'chat')}</span> · 同意范围{' '}
            {pending.kind === 'image' ? 'media.image' : 'media.audio'} · 保留期限 session 类（按媒体保留策略） · 尚未上传
          </div>
          {pending.kind === 'image' ? (
            <img src={pending.url} alt="采集预览" className="max-h-48 max-w-full rounded border border-slate-200 object-contain" />
          ) : (
            <audio controls src={pending.url} className="max-w-full" />
          )}
          <div className="mt-2 flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="capture-confirm"
              className="rounded-md bg-indigo-600 px-2.5 py-1 font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
              disabled={busy || off}
              onClick={() => void confirmUpload()}
            >
              {busy ? '上传中…' : '确认上传'}
            </button>
            <button
              type="button"
              data-testid="capture-cancel"
              className="rounded-md border border-slate-300 bg-white px-2.5 py-1 text-slate-700 hover:bg-slate-50 disabled:opacity-50"
              disabled={busy}
              onClick={cancelPending}
            >
              取消
            </button>
            <span className="text-[11px] text-slate-500">
              {pending.kind === 'image' ? '该画面来自摄像头/你的屏幕，' : '该录音来自麦克风，'}将按当前同意与保留规则处理；确认上传后仍需点击发送。
            </span>
          </div>
        </div>
      )}
      {note && <div data-testid="capture-note" className="mt-1.5 text-xs text-slate-600">{note}</div>}
      <div className="mt-1 text-[11px] text-slate-600">
        停止采集/取消/卸载时立即停掉媒体轨道并递增请求代际，旧回调结果不会上传；失败不会锁定文字聊天或文件上传。
      </div>
    </div>
  );
}
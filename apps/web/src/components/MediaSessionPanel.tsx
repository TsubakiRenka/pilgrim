import { useEffect, useRef, useState } from 'react';
import { api, ApiError, uploadFormData } from '../api/client';
import { classifyCaptureError, encodeWavPcm16 } from '../lib/media-capture';

interface SessionDto {
  id: string;
  conversationId: string;
  mode: 'audio' | 'video';
  state: string;
  epoch: number;
  expiresAt: string;
  endReason: string | null;
}

interface ChunkDto {
  id: string;
  epoch: number;
  seq: number;
  kind: string;
  status: string;
  errorCode: string | null;
}

interface TurnDto {
  id: string;
  state: string;
  completionAt: string | null;
  interruptedAt: string | null;
}

interface DetailDto {
  session: SessionDto;
  chunks: ChunkDto[];
  turns: TurnDto[];
  transcripts: { chunkId: string; observationId: string | null }[];
}

interface Props {
  conversationId: string | null;
}

const STATE_LABEL: Record<string, string> = {
  active: '进行中',
  paused: '已暂停',
  disconnected: '已断线',
  ended: '已结束',
  revoked: '已撤销',
  expired: '已过期',
};

export function MediaSessionPanel({ conversationId }: Props) {
  const [session, setSession] = useState<SessionDto | null>(null);
  const [detail, setDetail] = useState<DetailDto | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [lastReply, setLastReply] = useState<{ discarded: boolean; text: string; reason?: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [capturing, setCapturing] = useState(false);

  const sessionRef = useRef<SessionDto | null>(null);
  const stateRef = useRef<string | null>(null);
  const seqRef = useRef(0);
  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const processorRef = useRef<ScriptProcessorNode | null>(null);
  const pendingPcmRef = useRef<Float32Array[]>([]);
  const sampleRateRef = useRef(44100);
  const frameTimerRef = useRef<number | null>(null);
  const flushTimerRef = useRef<number | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const uploadingRef = useRef(false);

  const updateSession = (s: SessionDto | null) => {
    sessionRef.current = s;
    stateRef.current = s?.state ?? null;
    setSession(s);
  };

  const stopMedia = () => {
    if (frameTimerRef.current !== null) window.clearInterval(frameTimerRef.current);
    if (flushTimerRef.current !== null) window.clearInterval(flushTimerRef.current);
    frameTimerRef.current = null;
    flushTimerRef.current = null;
    pendingPcmRef.current = [];
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    try {
      processorRef.current?.disconnect();
    } catch {
      /* noop */
    }
    processorRef.current = null;
    const ctx = audioCtxRef.current;
    audioCtxRef.current = null;
    if (ctx) void ctx.close().catch(() => undefined);
    if (videoRef.current) videoRef.current.srcObject = null;
    setCapturing(false);
  };

  const disconnectNow = () => {
    const s = sessionRef.current;
    if (!s || stateRef.current !== 'active') {
      stopMedia();
      return;
    }
    stateRef.current = 'disconnected';
    stopMedia();
    void api.post(`/media/sessions/${s.id}/actions`, { action: 'disconnect' }).catch(() => undefined);
  };

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') disconnectNow();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      disconnectNow();
    };
  }, []);

  const refresh = async (id: string) => {
    try {
      const d = await api.get<DetailDto>(`/media/sessions/${id}`);
      setDetail(d);
      if (d.session) {
        updateSession(d.session);
        if (['ended', 'revoked', 'expired'].includes(d.session.state)) stopMedia();
      }
    } catch {
      /* 轮询失败不打断当前操作 */
    }
  };

  useEffect(() => {
    if (!session) return;
    const id = session.id;
    const t = window.setInterval(() => void refresh(id), 1500);
    return () => window.clearInterval(t);
  }, [session?.id]);

  const uploadChunk = async (blob: Blob, name: string, kind: 'audio' | 'frame') => {
    const s = sessionRef.current;
    if (!s || stateRef.current !== 'active' || uploadingRef.current) return;
    uploadingRef.current = true;
    try {
      const seq = seqRef.current;
      seqRef.current += 1;
      const form = new FormData();
      form.append('file', blob, name);
      await uploadFormData(
        `/media/sessions/${s.id}/chunks?epoch=${s.epoch}&seq=${seq}&kind=${kind}`,
        form,
      );
    } catch (err) {
      const code = err instanceof ApiError ? err.code : '';
      if (code === 'MEDIA_SESSION_OLD_EPOCH' || code === 'MEDIA_SESSION_TERMINAL') {
        setNote('当前 epoch 已失效，分片被拒绝；请重新开始会话。');
      } else {
        setNote(err instanceof Error ? err.message : '分片上传失败');
      }
    } finally {
      uploadingRef.current = false;
    }
  };

  const beginAudioPipeline = (stream: MediaStream, s: SessionDto) => {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    audioCtxRef.current = ctx;
    sampleRateRef.current = ctx.sampleRate;
    pendingPcmRef.current = [];
    const source = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    processor.onaudioprocess = (ev) => {
      if (stateRef.current !== 'active') return;
      pendingPcmRef.current.push(new Float32Array(ev.inputBuffer.getChannelData(0)));
    };
    source.connect(processor);
    processor.connect(ctx.destination);
    processorRef.current = processor;
    seqRef.current = 0;
    flushTimerRef.current = window.setInterval(() => {
      if (stateRef.current !== 'active' || uploadingRef.current) return;
      const chunks = pendingPcmRef.current;
      if (chunks.length === 0) return;
      pendingPcmRef.current = [];
      const wav = encodeWavPcm16(chunks, sampleRateRef.current);
      const blob = new Blob([wav.buffer as ArrayBuffer], { type: 'audio/wav' });
      void uploadChunk(blob, 'chunk.wav', 'audio');
    }, 3500);
  };

  const startAudioCapture = async (s: SessionDto) => {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    streamRef.current = stream;
    beginAudioPipeline(stream, s);
    setCapturing(true);
    setNote(`语音会话已开始（epoch ${s.epoch}），每 ~3.5 秒上传一个 WAV 分片。`);
  };

  const startVideoCapture = async (s: SessionDto) => {
    const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    streamRef.current = stream;
    try {
      if (stream.getAudioTracks().length === 0) throw new Error('视频会话需要麦克风音频轨道');
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => undefined);
      }
      beginAudioPipeline(stream, s);
      setCapturing(true);
      let tick = 0;
      frameTimerRef.current = window.setInterval(() => {
        if (stateRef.current !== 'active' || uploadingRef.current || !videoRef.current) return;
        tick += 1;
        const v = videoRef.current;
        const canvas = document.createElement('canvas');
        canvas.width = v.videoWidth || 640;
        canvas.height = v.videoHeight || 360;
        canvas.getContext('2d')?.drawImage(v, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((blob) => {
          if (blob) void uploadChunk(blob, `frame-${tick}.jpg`, 'frame');
        }, 'image/jpeg', 0.82);
      }, 2200);
      setNote(`视频会话已开始（epoch ${s.epoch}）：每 ~2.2 秒上传一帧画面、每 ~3.5 秒上传 WAV 音频分片，均标注为模型推断。`);
    } catch (err) {
      stopMedia();
      throw err;
    }
  };

  const startCaptureFor = async (s: SessionDto) => {
    if (s.mode === 'audio') await startAudioCapture(s);
    else await startVideoCapture(s);
  };

  const startSession = async (mode: 'audio' | 'video') => {
    if (!conversationId || busy) return;
    setBusy(true);
    setNote(null);
    setLastReply(null);
    try {
      const res = await api.post<{ session: SessionDto }>('/media/sessions', { mode, conversationId });
      updateSession(res.session);
      if (mode === 'audio') await startAudioCapture(res.session);
      else await startVideoCapture(res.session);
    } catch (err) {
      const code = err instanceof ApiError ? err.code : '';
      stopMedia();
      if (code === 'CONSENT_REQUIRED') {
        setNote(err instanceof Error ? err.message : '需要先授予媒体处理同意（media.audio / media.image）');
      } else {
        const c = classifyCaptureError(err);
        setNote(code ? (err instanceof Error ? err.message : c.message) : c.message);
      }
      const sid = sessionRef.current?.id;
      if (sid) {
        await api.post(`/media/sessions/${sid}/actions`, { action: 'end' }).catch(() => undefined);
        await refresh(sid);
      }
    } finally {
      setBusy(false);
    }
  };

  const act = async (action: 'pause' | 'resume' | 'end' | 'revoke' | 'disconnect' | 'reconnect' | 'interrupt') => {
    const s = sessionRef.current;
    if (!s || busy) return;
    setBusy(true);
    try {
      const res = await api.post<{ session?: SessionDto; interruptedCount?: number }>(`/media/sessions/${s.id}/actions`, {
        action,
      });
      if (action === 'interrupt') {
        setNote(`已打断 ${res.interruptedCount ?? 0} 个进行中的轮次；迟到回复将被丢弃。`);
      } else if (res.session) {
        updateSession(res.session);
        if (action === 'pause' || action === 'disconnect' || action === 'end' || action === 'revoke') stopMedia();
        if (action === 'resume' || action === 'reconnect') {
          seqRef.current = 0;
          try {
            await startCaptureFor(res.session);
          } catch (capErr) {
            stopMedia();
            await api.post(`/media/sessions/${s.id}/actions`, { action: 'end' }).catch(() => undefined);
            setNote(capErr instanceof Error ? capErr.message : '无法重新获取媒体轨道，会话已结束');
            await refresh(s.id);
            return;
          }
        }
        setNote(`会话已${STATE_LABEL[res.session.state] ?? res.session.state}（epoch ${res.session.epoch}）。`);
      }
      await refresh(s.id);
    } catch (err) {
      setNote(err instanceof Error ? err.message : '会话操作失败');
      await refresh(s.id);
    } finally {
      setBusy(false);
    }
  };

  const sendTurn = async () => {
    const s = sessionRef.current;
    if (!s || busy) return;
    setBusy(true);
    setNote(null);
    try {
      const res = await api.post<{
        discarded: boolean;
        state: string;
        reason?: string | null;
        reply: { text: string } | null;
      }>(`/media/sessions/${s.id}/turns`);
      if (res.discarded) {
        setLastReply({
          discarded: true,
          text: '该轮回复因暂停/结束/撤销/epoch 变化被丢弃，未写入助手消息。',
          reason: res.reason ?? undefined,
        });
      } else {
        setLastReply({
          discarded: false,
          text: res.reply?.text ?? '',
        });
      }
      await refresh(s.id);
    } catch (err) {
      const code = err instanceof ApiError ? err.code : '';
      if (code === 'MEDIA_SESSION_PROCESSING') setNote('仍有分片在处理中，请稍后重新点击发送本段。');
      else setNote(err instanceof Error ? err.message : '发送本段失败');
      await refresh(s.id);
    } finally {
      setBusy(false);
    }
  };

  const processedCount = detail?.chunks.filter((c) => c.status === 'processed').length ?? 0;
  const discardedCount = detail?.chunks.filter((c) => c.status === 'discarded').length ?? 0;

  return (
    <div className="mb-2 rounded-xl border border-indigo-200 bg-indigo-50/40 p-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <span className="font-semibold text-slate-800">实时语音 / 画面会话</span>
          <span className="ml-2 text-slate-500">分片与转写/视觉结果均标注「模型推断」，不会混充用户事实。</span>
        </div>
        {!session && (
          <div className="flex gap-2">
            <button
              type="button"
              className="rounded-md bg-indigo-600 px-2.5 py-1.5 font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
              disabled={!conversationId || busy}
              onClick={() => void startSession('audio')}
            >
              开始语音会话
            </button>
            <button
              type="button"
              className="rounded-md border border-indigo-300 bg-white px-2.5 py-1.5 font-medium text-indigo-700 hover:bg-indigo-50 disabled:opacity-50"
              disabled={!conversationId || busy}
              onClick={() => void startSession('video')}
            >
              开始视频会话
            </button>
          </div>
        )}
      </div>

      {session && (
        <div className="mt-2 space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-full bg-white px-2 py-0.5 font-medium text-indigo-700">
              {session.mode === 'audio' ? '语音' : '视频'} · {STATE_LABEL[session.state] ?? session.state} · epoch {session.epoch}
            </span>
            <span className="text-slate-500">
              已处理 {processedCount} · 丢弃 {discardedCount}
              {capturing ? ' · 采集中' : ''}
            </span>
            <div className="ml-auto flex flex-wrap gap-1.5">
              {session.state === 'active' && (
                <>
                  <button type="button" className="rounded border border-slate-300 bg-white px-2 py-1" disabled={busy} onClick={() => void act('pause')}>
                    暂停
                  </button>
                  <button type="button" className="rounded border border-slate-300 bg-white px-2 py-1" disabled={busy} onClick={() => void act('interrupt')}>
                    打断当前回复
                  </button>
                  <button type="button" className="rounded border border-slate-300 bg-white px-2 py-1" disabled={busy} onClick={() => void act('disconnect')}>
                    模拟断线
                  </button>
                  <button type="button" className="rounded bg-indigo-600 px-2 py-1 text-white" disabled={busy} onClick={() => void sendTurn()}>
                    发送本段并生成回复
                  </button>
                </>
              )}
              {session.state === 'paused' && (
                <button type="button" className="rounded bg-indigo-600 px-2 py-1 text-white" disabled={busy} onClick={() => void act('resume')}>
                  恢复（新 epoch）
                </button>
              )}
              {session.state === 'disconnected' && (
                <button type="button" className="rounded bg-indigo-600 px-2 py-1 text-white" disabled={busy} onClick={() => void act('reconnect')}>
                  重连（新 epoch）
                </button>
              )}
              {['active', 'paused', 'disconnected'].includes(session.state) && (
                <>
                  <button type="button" className="rounded border border-rose-300 bg-white px-2 py-1 text-rose-700" disabled={busy} onClick={() => void act('end')}>
                    结束
                  </button>
                  <button type="button" className="rounded border border-rose-300 bg-white px-2 py-1 text-rose-700" disabled={busy} onClick={() => void act('revoke')}>
                    结束并撤销媒体同意
                  </button>
                </>
              )}
            </div>
          </div>
          {session.mode === 'video' && (
            <video ref={videoRef} muted playsInline className="max-h-40 rounded-lg border border-slate-200 bg-black" />
          )}
          {detail && (
            <div className="flex flex-wrap gap-1">
              {detail.chunks.slice(-12).map((c) => (
                <span
                  key={c.id}
                  className={`rounded px-1.5 py-0.5 text-[11px] ${
                    c.status === 'processed'
                      ? 'bg-emerald-100 text-emerald-700'
                      : c.status === 'discarded'
                        ? 'bg-amber-100 text-amber-800'
                        : c.status === 'failed'
                          ? 'bg-rose-100 text-rose-700'
                          : 'bg-white text-slate-600'
                  }`}
                  title={`epoch ${c.epoch} seq ${c.seq} · ${c.status}${c.errorCode ? ` · ${c.errorCode}` : ''}`}
                >
                  e{c.epoch}s{c.seq} {c.status}
                </span>
              ))}
            </div>
          )}
          {detail && detail.transcripts.length > 0 && (
            <div className="text-slate-600">
              已生成 {detail.transcripts.length} 条语音转写观察（模型推断）；回放/正文请在聊天消息中查看。
            </div>
          )}
        </div>
      )}

      {note && <div className="mt-2 rounded-lg border border-indigo-200 bg-white px-2.5 py-2 text-slate-700">{note}</div>}
      {lastReply && (
        <div
          className={`mt-2 rounded-lg border px-2.5 py-2 ${
            lastReply.discarded
              ? 'border-amber-200 bg-amber-50 text-amber-800'
              : 'border-emerald-200 bg-emerald-50 text-emerald-800'
          }`}
        >
          {lastReply.discarded ? (
            <div>
              {lastReply.text}
              {lastReply.reason ? `（原因：${lastReply.reason}）` : ''}
            </div>
          ) : (
            <div>
              <span className="rounded bg-white px-1.5 py-0.5 text-[11px] font-medium text-emerald-700">模型回复</span>
              <div className="mt-1 whitespace-pre-wrap text-slate-800">{lastReply.text}</div>
            </div>
          )}
        </div>
      )}
      <div className="mt-2 text-[11px] text-slate-400">
        会话需要已授予 media.audio（视频还需 media.image）同意；暂停/结束/撤销/断线/过期后，仍在处理的迟到分片与回复会被丢弃并留审计。
      </div>
    </div>
  );
}
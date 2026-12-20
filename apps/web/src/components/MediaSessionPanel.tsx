import { useEffect, useRef, useState } from 'react';
import { api, ApiError, uploadFormData } from '../api/client';
import { classifyCaptureError, encodeWavPcm16 } from '../lib/media-capture';

interface SessionDto {
  id: string;
  conversationId: string;
  mode: 'audio' | 'video';
  state: string;
  epoch: number;
  startedAt: string;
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

interface TtsRequestDto {
  id: string;
  turnId: string;
  epoch: number;
  state: string;
  mediaId: string | null;
  mediaUrl: string | null;
  reason: string | null;
}

interface DetailDto {
  session: SessionDto;
  chunks: ChunkDto[];
  turns: TurnDto[];
  transcripts: { chunkId: string; observationId: string | null }[];
  ttsRequests?: TtsRequestDto[];
}

interface VoiceStateMeta {
  sessionId: string;
  turnId: string;
  epoch: number;
}

interface TtsResponseDto {
  ttsId: string;
  sessionId: string;
  turnId: string;
  epoch: number;
  state: 'ready' | 'discarded';
  discarded: boolean;
  reason: string | null;
  mediaId: string | null;
  url: string | null;
}

type TtsUiStatus = 'idle' | 'generating' | 'ready' | 'playing' | 'stopped' | 'discarded' | 'failed';

interface ReplyState {
  discarded: boolean;
  text: string;
  reason?: string;
  sessionId?: string;
  turnId?: string;
  epoch?: number;
  assistantMessageId?: string | null;
  ttsStatus?: TtsUiStatus;
  ttsError?: string | null;
  audioUrl?: string | null;
  ttsId?: string | null;
}

interface Props {
  conversationId: string | null;
  onVoiceChange?: (speaking: boolean, meta?: VoiceStateMeta) => void;
}

const STATE_LABEL: Record<string, string> = {
  active: '进行中',
  paused: '已暂停',
  disconnected: '已断线',
  ended: '已结束',
  revoked: '已撤销',
  expired: '已过期',
};

const TIMER_VISIBLE_STATES = ['active', 'paused', 'disconnected'];

function formatElapsed(startedAt: string, nowMs: number): string {
  const startedMs = Date.parse(startedAt);
  const elapsedSeconds = Number.isFinite(startedMs) ? Math.max(0, Math.floor((nowMs - startedMs) / 1000)) : 0;
  const minutes = String(Math.floor(elapsedSeconds / 60)).padStart(2, '0');
  const seconds = String(elapsedSeconds % 60).padStart(2, '0');
  return `${minutes}:${seconds}`;
}

export function MediaSessionPanel({ conversationId, onVoiceChange }: Props) {
  const [session, setSession] = useState<SessionDto | null>(null);
  const [detail, setDetail] = useState<DetailDto | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [lastReply, setLastReply] = useState<ReplyState | null>(null);
  const [busy, setBusy] = useState(false);
  const [capturing, setCapturing] = useState(false);
  const [clockNow, setClockNow] = useState(() => Date.now());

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

  const lastReplyRef = useRef<ReplyState | null>(null);
  const voiceTokenRef = useRef(0);
  const speakingRef = useRef(false);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const onVoiceChangeRef = useRef<Props['onVoiceChange']>(onVoiceChange);

  useEffect(() => {
    onVoiceChangeRef.current = onVoiceChange;
  }, [onVoiceChange]);

  const updateLastReply = (next: ReplyState | null | ((prev: ReplyState | null) => ReplyState | null)) => {
    const value = typeof next === 'function' ? next(lastReplyRef.current) : next;
    lastReplyRef.current = value;
    setLastReply(value);
  };

  const notifyVoice = (speaking: boolean, meta?: VoiceStateMeta) => {
    if (speakingRef.current === speaking) return;
    speakingRef.current = speaking;
    onVoiceChangeRef.current?.(speaking, speaking ? meta : undefined);
  };

  const stopVoice = (nextStatus?: TtsUiStatus, reason?: string) => {
    voiceTokenRef.current += 1;
    const audio = audioRef.current;
    if (audio) {
      try {
        audio.pause();
      } catch {
        /* noop */
      }
      try {
        audio.removeAttribute('src');
        audio.load();
      } catch {
        /* noop */
      }
    }
    notifyVoice(false);
    const current = lastReplyRef.current;
    if (current && nextStatus !== undefined) {
      updateLastReply({
        ...current,
        audioUrl: null,
        ttsStatus: nextStatus,
        ttsError: reason ?? null,
      });
    } else if (current && current.audioUrl) {
      updateLastReply({ ...current, audioUrl: null });
    }
  };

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
      stopVoice('discarded', 'session_disconnected');
      stopMedia();
      return;
    }
    stateRef.current = 'disconnected';
    stopVoice('discarded', 'session_disconnected');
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
        const prev = sessionRef.current;
        const epochChanged = !!prev && prev.id === d.session.id && prev.epoch !== d.session.epoch;
        updateSession(d.session);
        if (['ended', 'revoked', 'expired'].includes(d.session.state)) stopMedia();
        const reply = lastReplyRef.current;
        if (reply && reply.sessionId === d.session.id) {
          const latestTurn = d.turns.length > 0 ? d.turns[d.turns.length - 1]!.id : null;
          const activeVoice = ['generating', 'ready', 'playing'].includes(reply.ttsStatus ?? '');
          const latestTts = (d.ttsRequests ?? [])
            .filter((r) => r.turnId === reply.turnId)
            .slice(-1)[0];
          if (activeVoice && d.session.state !== 'active') {
            stopVoice('discarded', `session_${d.session.state}`);
          } else if (activeVoice && epochChanged) {
            stopVoice('discarded', 'epoch_changed');
          } else if (activeVoice && latestTurn && reply.turnId && latestTurn !== reply.turnId) {
            stopVoice('discarded', 'newer_turn');
          } else if (activeVoice && latestTts?.state === 'discarded') {
            stopVoice('discarded', latestTts.reason ?? 'discarded');
          }
        }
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

  // 已进行时间：仅非终态显示并每秒按 startedAt 刷新；结束/卸载/切换会话时清理 interval。
  useEffect(() => {
    if (!session || !TIMER_VISIBLE_STATES.includes(session.state)) return;
    setClockNow(Date.now());
    const timer = window.setInterval(() => setClockNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [session?.id, session?.startedAt, session?.state]);

  // 显式点击“朗读本条回复”并拿到 TTS 媒体后播放；audioUrl 变化才触发，绝不自动播放。
  useEffect(() => {
    const url = lastReply?.audioUrl;
    if (!url) return;
    const audio = audioRef.current;
    const meta =
      lastReply.sessionId && lastReply.turnId && typeof lastReply.epoch === 'number'
        ? { sessionId: lastReply.sessionId, turnId: lastReply.turnId, epoch: lastReply.epoch }
        : null;
    if (!audio || !meta) return;
    const token = voiceTokenRef.current;
    const onPlaying = () => {
      if (token !== voiceTokenRef.current) {
        audio.pause();
        return;
      }
      const cur = lastReplyRef.current;
      const cs = sessionRef.current;
      if (
        !cur ||
        cur.sessionId !== meta.sessionId ||
        cur.turnId !== meta.turnId ||
        cur.epoch !== meta.epoch ||
        !cs ||
        cs.id !== meta.sessionId ||
        cs.state !== 'active' ||
        cs.epoch !== meta.epoch
      ) {
        stopVoice('discarded', 'session_changed');
        return;
      }
      if (cur.ttsStatus !== 'playing') updateLastReply({ ...cur, ttsStatus: 'playing', ttsError: null });
      notifyVoice(true, meta);
    };
    const onEnded = () => {
      if (token !== voiceTokenRef.current) return;
      stopVoice('idle');
    };
    const onError = () => {
      if (token !== voiceTokenRef.current) return;
      stopVoice('failed', '语音播放失败');
    };
    audio.addEventListener('playing', onPlaying);
    audio.addEventListener('ended', onEnded);
    audio.addEventListener('error', onError);
    try {
      audio.currentTime = 0;
    } catch {
      /* noop */
    }
    void audio.play().catch(() => {
      if (token !== voiceTokenRef.current) return;
      stopVoice('failed', '浏览器无法播放语音，可点击重试');
    });
    return () => {
      audio.removeEventListener('playing', onPlaying);
      audio.removeEventListener('ended', onEnded);
      audio.removeEventListener('error', onError);
    };
  }, [lastReply?.audioUrl]);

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
    stopVoice('discarded', 'new_session');
    updateLastReply(null);
    setDetail(null);
    seqRef.current = 0;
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
    if (action === 'pause' || action === 'disconnect' || action === 'end' || action === 'revoke') {
      stopVoice('discarded', action === 'pause' ? 'session_paused' : action === 'revoke' ? 'session_revoked' : action === 'end' ? 'session_ended' : 'session_disconnected');
      stopMedia();
    } else if (action === 'interrupt') {
      stopVoice('stopped', 'interrupted');
    } else {
      stopVoice('discarded', 'epoch_changed');
    }
    try {
      const res = await api.post<{ session?: SessionDto; interruptedCount?: number; ttsDiscardedCount?: number }>(
        `/media/sessions/${s.id}/actions`,
        { action },
      );
      if (action === 'interrupt') {
        setNote(
          `已打断 ${res.interruptedCount ?? 0} 个进行中的轮次，并丢弃 ${res.ttsDiscardedCount ?? 0} 条语音结果；迟到回复/语音将被丢弃。`,
        );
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

  const playReplySpeech = async () => {
    const s = sessionRef.current;
    const reply = lastReplyRef.current;
    if (!s || !reply || reply.discarded || busy) return;
    if (s.state !== 'active') {
      setNote('会话未处于进行中，无法播放语音。');
      return;
    }
    if (!reply.turnId || reply.sessionId !== s.id || reply.epoch !== s.epoch) {
      setNote('该轮语音绑定已过期（session/turn/epoch 已变化），请对新一轮回复再点击朗读。');
      return;
    }
    const token = voiceTokenRef.current + 1;
    voiceTokenRef.current = token;
    updateLastReply({ ...reply, ttsStatus: 'generating', ttsError: null, audioUrl: null });
    try {
      const res = await api.post<TtsResponseDto>(`/media/sessions/${s.id}/turns/${reply.turnId}/tts`, {
        epoch: reply.epoch,
      });
      const currentSession = sessionRef.current;
      const currentReply = lastReplyRef.current;
      const stale =
        token !== voiceTokenRef.current ||
        !currentSession ||
        currentSession.id !== s.id ||
        currentSession.state !== 'active' ||
        currentSession.epoch !== reply.epoch ||
        !currentReply ||
        currentReply.turnId !== reply.turnId ||
        currentReply.sessionId !== s.id;
      if (stale || res.discarded || !res.mediaId || !res.url) {
        if (token === voiceTokenRef.current && currentReply && currentReply.turnId === reply.turnId) {
          const reason = res.reason ?? (stale ? 'stale_response' : 'discarded');
          updateLastReply({ ...currentReply, ttsStatus: 'discarded', audioUrl: null, ttsError: reason });
          setNote(`语音结果已丢弃（${reason}），不会播放，也不会写入消息。`);
        }
        return;
      }
      if (res.sessionId !== s.id || res.turnId !== reply.turnId || res.epoch !== reply.epoch) {
        updateLastReply({
          ...currentReply,
          ttsStatus: 'discarded',
          audioUrl: null,
          ttsError: 'binding_mismatch',
        });
        setNote('语音结果绑定不匹配，已丢弃。');
        return;
      }
      updateLastReply({
        ...currentReply,
        ttsStatus: 'ready',
        audioUrl: res.url,
        ttsId: res.ttsId,
        ttsError: null,
      });
    } catch (err) {
      if (token !== voiceTokenRef.current) return;
      const currentReply = lastReplyRef.current;
      if (currentReply && currentReply.turnId === reply.turnId) {
        updateLastReply({
          ...currentReply,
          ttsStatus: 'failed',
          audioUrl: null,
          ttsError: err instanceof Error ? err.message : '语音生成失败',
        });
      }
      setNote(err instanceof Error ? err.message : '语音生成失败');
    }
  };

  const sendTurn = async () => {
    const s = sessionRef.current;
    if (!s || busy) return;
    setBusy(true);
    setNote(null);
    stopVoice('discarded', 'new_turn');
    updateLastReply(null);
    try {
      const res = await api.post<{
        turnId: string;
        epoch?: number;
        assistantMessageId?: string | null;
        discarded: boolean;
        state: string;
        reason?: string | null;
        reply: { text: string } | null;
      }>(`/media/sessions/${s.id}/turns`);
      if (res.discarded) {
        updateLastReply({
          discarded: true,
          text: '该轮回复因暂停/结束/撤销/epoch 变化被丢弃，未写入助手消息。',
          reason: res.reason ?? undefined,
          sessionId: s.id,
          turnId: res.turnId,
          epoch: res.epoch ?? s.epoch,
        });
      } else {
        updateLastReply({
          discarded: false,
          text: res.reply?.text ?? '',
          sessionId: s.id,
          turnId: res.turnId,
          epoch: res.epoch ?? s.epoch,
          assistantMessageId: res.assistantMessageId ?? null,
          ttsStatus: 'idle',
          ttsError: null,
          audioUrl: null,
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
  const isLatestTurn =
    !detail || detail.turns.length === 0 || !lastReply?.turnId || detail.turns[detail.turns.length - 1]!.id === lastReply.turnId;
  const canSpeakReply =
    !!session &&
    session.state === 'active' &&
    !!lastReply &&
    !lastReply.discarded &&
    !!lastReply.turnId &&
    lastReply.sessionId === session.id &&
    lastReply.epoch === session.epoch &&
    isLatestTurn;
  const replySpeaking = lastReply?.ttsStatus === 'playing';

  return (
    <div
      data-testid="media-session-panel"
      data-session-id={session?.id ?? ''}
      data-session-state={session?.state ?? ''}
      data-session-epoch={session?.epoch ?? ''}
      className="mb-2 rounded-xl border border-indigo-200 bg-indigo-50/40 p-3 text-xs"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <span className="font-semibold text-slate-800">实时语音 / 画面会话</span>
          <span className="ml-2 text-slate-500">分片与转写/视觉结果均标注「模型推断」，不会混充用户事实。</span>
        </div>
        {(!session || ['ended', 'revoked', 'expired'].includes(session.state)) && (
          <div className="flex gap-2">
            <button
              type="button"
              data-testid="session-start-audio"
              className="rounded-md bg-indigo-600 px-2.5 py-1.5 font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
              disabled={!conversationId || busy}
              onClick={() => void startSession('audio')}
            >
              开始语音会话
            </button>
            <button
              type="button"
              data-testid="session-start-video"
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
            {TIMER_VISIBLE_STATES.includes(session.state) && (
              <span data-testid="session-timer" className="tabular-nums text-slate-600">
                已进行 {formatElapsed(session.startedAt, clockNow)}
              </span>
            )}
            <span className="text-slate-500">
              已处理 {processedCount} · 丢弃 {discardedCount}
              {capturing ? ' · 采集中' : ''}
            </span>
            <div className="ml-auto flex flex-wrap gap-1.5">
              {session.state === 'active' && (
                <>
                  <button
                    type="button"
                    data-testid="session-pause"
                    className="rounded border border-slate-300 bg-white px-2 py-1"
                    disabled={busy}
                    onClick={() => void act('pause')}
                  >
                    暂停
                  </button>
                  <button
                    type="button"
                    data-testid="session-interrupt"
                    className="rounded border border-slate-300 bg-white px-2 py-1"
                    disabled={busy}
                    onClick={() => void act('interrupt')}
                  >
                    打断当前回复
                  </button>
                  <button
                    type="button"
                    data-testid="session-disconnect"
                    className="rounded border border-slate-300 bg-white px-2 py-1"
                    disabled={busy}
                    onClick={() => void act('disconnect')}
                  >
                    模拟断线
                  </button>
                  <button
                    type="button"
                    data-testid="session-send-turn"
                    className="rounded bg-indigo-600 px-2 py-1 text-white"
                    disabled={busy}
                    onClick={() => void sendTurn()}
                  >
                    发送本段并生成回复
                  </button>
                </>
              )}
              {session.state === 'paused' && (
                <button
                  type="button"
                  data-testid="session-resume"
                  className="rounded bg-indigo-600 px-2 py-1 text-white"
                  disabled={busy}
                  onClick={() => void act('resume')}
                >
                  恢复（新 epoch）
                </button>
              )}
              {session.state === 'disconnected' && (
                <button
                  type="button"
                  data-testid="session-reconnect"
                  className="rounded bg-indigo-600 px-2 py-1 text-white"
                  disabled={busy}
                  onClick={() => void act('reconnect')}
                >
                  重连（新 epoch）
                </button>
              )}
              {['active', 'paused', 'disconnected'].includes(session.state) && (
                <>
                  <button
                    type="button"
                    data-testid="session-end"
                    className="rounded border border-rose-300 bg-white px-2 py-1 text-rose-700"
                    disabled={busy}
                    onClick={() => void act('end')}
                  >
                    结束
                  </button>
                  <button
                    type="button"
                    data-testid="session-revoke"
                    className="rounded border border-rose-300 bg-white px-2 py-1 text-rose-700"
                    disabled={busy}
                    onClick={() => void act('revoke')}
                  >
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
          data-testid="session-reply"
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
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded bg-white px-1.5 py-0.5 text-[11px] font-medium text-emerald-700">模型回复</span>
                {lastReply.turnId && (
                  <span className="text-[11px] text-slate-500">
                    绑定 turn {lastReply.turnId.slice(0, 8)} · epoch {lastReply.epoch}
                  </span>
                )}
                {canSpeakReply && !replySpeaking && (
                  <button
                    type="button"
                    data-testid="session-tts-play"
                    title="播放语音"
                    className="rounded border border-emerald-300 bg-white px-2 py-0.5 text-[11px] font-medium text-emerald-700 disabled:opacity-50"
                    disabled={busy || lastReply.ttsStatus === 'generating' || !isLatestTurn}
                    onClick={() => void playReplySpeech()}
                  >
                    {lastReply.ttsStatus === 'generating'
                      ? '语音生成中…'
                      : lastReply.ttsStatus === 'failed'
                        ? '重试朗读本条回复'
                        : '🔊 朗读本条回复'}
                  </button>
                )}
                {replySpeaking && (
                  <button
                    type="button"
                    data-testid="session-tts-stop"
                    className="rounded border border-amber-300 bg-white px-2 py-0.5 text-[11px] font-medium text-amber-700"
                    onClick={() => stopVoice('idle')}
                  >
                    停止朗读
                  </button>
                )}
                {lastReply.ttsStatus === 'playing' && (
                  <span data-testid="session-tts-status" className="font-medium text-indigo-700">
                    🔊 正在说话（说话/表情状态同步）
                  </span>
                )}
                {lastReply.ttsStatus === 'generating' && (
                  <span data-testid="session-tts-status" className="text-slate-600">
                    语音生成中…
                  </span>
                )}
                {lastReply.ttsStatus === 'discarded' && (
                  <span data-testid="session-tts-status" className="text-amber-800">
                    语音结果已丢弃{lastReply.ttsError ? `（${lastReply.ttsError}）` : ''}
                  </span>
                )}
                {lastReply.ttsStatus === 'failed' && (
                  <span data-testid="session-tts-status" className="text-rose-700">
                    语音不可用{lastReply.ttsError ? `：${lastReply.ttsError}` : ''}
                  </span>
                )}
              </div>
              <div className="mt-1 whitespace-pre-wrap text-slate-800">{lastReply.text}</div>
              {lastReply.audioUrl && (
                <audio
                  ref={audioRef}
                  data-testid="session-tts-audio"
                  controls
                  playsInline
                  src={lastReply.audioUrl}
                  className="mt-2 h-8 w-full max-w-xs"
                />
              )}
              {lastReply.turnId && session && lastReply.epoch !== session.epoch && (
                <div className="mt-1 text-[11px] text-amber-700">旧轮次/旧 epoch 的语音绑定已失效，迟到 TTS 不会播放。</div>
              )}
            </div>
          )}
        </div>
      )}
      <div className="mt-2 text-[11px] text-slate-600">
        会话需要已授予 media.audio（视频还需 media.image）同意；暂停/结束/撤销/断线/过期后，仍在处理的迟到分片、回复与语音结果会被丢弃并留审计。
        朗读仅在点击后按需生成（绑定 session/turn/epoch），不自动播放；说话状态只同步现有 expression.play 表情，不含角色动画或音素级口型。
      </div>
    </div>
  );
}
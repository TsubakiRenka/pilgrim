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
  availableSeq?: number;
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
const TERMINAL_STATES = ['ended', 'revoked', 'expired'];
const POLL_INTERVAL_MS = 1500;
/** P0-2：失联宽限期可配，且永不超过会话 expiresAt 剩余授权。 */
const POLL_GRACE_MS = (() => {
  const raw = Number((import.meta as unknown as { env?: Record<string, string> }).env?.VITE_SESSION_POLL_GRACE_MS ?? 5000);
  return Number.isFinite(raw) && raw >= 0 ? raw : 5000;
})();
const POLL_GRACE_FAILURES = 3;

type ControlAction = 'pause' | 'resume' | 'end' | 'revoke' | 'disconnect' | 'reconnect' | 'interrupt';

interface PendingTurnRequest {
  sessionId: string;
  epoch: number;
  requestId: string;
  throughSeq?: number;
  retryTurnId?: string;
}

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
  // P0-1：生成/控制分离——生成中的轮次不再锁死暂停/结束/撤权/打断。
  const [sendingTurn, setSendingTurn] = useState(false);
  const [acting, setActing] = useState<ControlAction | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [clockNow, setClockNow] = useState(() => Date.now());
  const [revokePending, setRevokePending] = useState(false);
  const [retryTurnId, setRetryTurnId] = useState<string | null>(null);

  const sessionRef = useRef<SessionDto | null>(null);
  const stateRef = useRef<string | null>(null);
  const epochRef = useRef(0);
  const turnTokenRef = useRef(0);
  const captureTokenRef = useRef(0);
  const lookNowRef = useRef(false);
  const uploadAbortRef = useRef<AbortController | null>(null);
  const pollFailuresRef = useRef(0);
  const graceDeadlineRef = useRef<number | null>(null);
  const pollingRef = useRef(false);
  const pendingTurnRef = useRef<PendingTurnRequest | null>(null);
  const actInFlightRef = useRef(false);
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
    if (s) epochRef.current = s.epoch;
    setSession(s);
  };

  /** 统一幂等清理：轨道、定时器、音频节点、待上传、晚到 getMedia 回调、播放与授权预览缓存。 */
  const stopMedia = () => {
    captureTokenRef.current += 1;
    uploadAbortRef.current?.abort();
    uploadAbortRef.current = null;
    uploadingRef.current = false;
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
    if (videoRef.current) {
      videoRef.current.pause?.();
      videoRef.current.srcObject = null;
    }
    setCapturing(false);
  };

  const localStopAll = (reason: string) => {
    turnTokenRef.current += 1;
    stopVoice('discarded', reason);
    stopMedia();
  };

  /** 失联宽限期：轮询连续失败达阈值或宽限期到期立即本地停采/停播；上限不超过 expiresAt。 */
  const recordPollFailure = (s: SessionDto) => {
    pollFailuresRef.current += 1;
    const now = Date.now();
    const expiresMs = Date.parse(s.expiresAt);
    const remaining = Number.isFinite(expiresMs) ? Math.max(0, expiresMs - now) : POLL_GRACE_MS;
    const cap = Math.min(POLL_GRACE_MS, remaining);
    if (graceDeadlineRef.current === null) graceDeadlineRef.current = now + cap;
    const deadline = graceDeadlineRef.current;
    const failures = pollFailuresRef.current;
    if (failures === 1) {
      setNote('会话连接不稳定：正在核对远端状态，恢复前不会停止本地采集。');
    }
    if ((failures >= POLL_GRACE_FAILURES && now >= deadline - Math.max(0, cap - 150 * POLL_GRACE_FAILURES)) || now >= deadline) {
      localStopAll('poll_grace_exhausted');
      stateRef.current = 'disconnected';
      setNote('连接中断超过宽限期，已在本地停止采集、朗读与上传；恢复连接后请核对会话状态。');
    }
  };

  const disconnectNow = () => {
    turnTokenRef.current += 1;
    const s = sessionRef.current;
    stopVoice('discarded', 'session_disconnected');
    stopMedia();
    if (!s || !['active', 'paused'].includes(stateRef.current ?? '')) return;
    stateRef.current = 'disconnected';
    void api.post(`/media/sessions/${s.id}/actions`, { action: 'disconnect' }).catch(() => undefined);
  };

  useEffect(() => {
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') disconnectNow();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      document.removeEventListener('visibilitychange', onVisibility);
      // 卸载：清理 interval、播放、轨道、上传与授权预览缓存（不等待下一次轮询）。
      turnTokenRef.current += 1;
      captureTokenRef.current += 1;
      stopMedia();
      stopVoice('discarded', 'component_unmounted');
      disconnectNow();
    };
  }, []);

  // P0-2：按 expiresAt 设置本地截止计时，到期立即停止，不等下一次轮询；暂停/断开期间同样生效。
  useEffect(() => {
    if (!session || TERMINAL_STATES.includes(session.state)) return;
    const expiresMs = Date.parse(session.expiresAt);
    if (!Number.isFinite(expiresMs)) return;
    const delay = Math.max(0, expiresMs - Date.now());
    const timer = window.setTimeout(() => {
      const cur = sessionRef.current;
      if (cur && cur.id === session.id) {
        stopVoice('discarded', 'session_expired');
        stopMedia();
        stateRef.current = 'expired';
        setSession((prev) => (prev && prev.id === cur.id ? { ...prev, state: 'expired' } : prev));
        setNote('会话授权已到期，已在本地停止采集与朗读。');
        void refresh(cur.id);
      }
    }, Math.min(delay, 2_147_483_647));
    return () => window.clearTimeout(timer);
  }, [session?.id, session?.expiresAt, session?.state]);

  const refresh = async (id: string) => {
    if (pollingRef.current) return;
    pollingRef.current = true;
    try {
      const d = await api.get<DetailDto>(`/media/sessions/${id}`);
      const cur = sessionRef.current;
      if (!cur || cur.id !== id) return;
      pollFailuresRef.current = 0;
      graceDeadlineRef.current = null;
      setDetail(d);
      if (d.session) {
        const prev = sessionRef.current;
        const epochChanged = !!prev && prev.id === d.session.id && prev.epoch !== d.session.epoch;
        updateSession(d.session);
        // 远端 paused/disconnected/终态或旧代次：立即停止本地采集、播放、上传。
        if (d.session.state !== 'active') {
          stopMedia();
          const activeVoice = ['generating', 'ready', 'playing'].includes(lastReplyRef.current?.ttsStatus ?? '');
          if (activeVoice) stopVoice('discarded', `session_${d.session.state}`);
        }
        if (epochChanged) {
          turnTokenRef.current += 1;
          stopMedia();
          stopVoice('discarded', 'epoch_changed');
          pendingTurnRef.current = null;
        }
        if (d.session.state === 'revoked') {
          setRevokePending(false);
          pendingRevokeRef.current = false;
        }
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
      const cur = sessionRef.current;
      if (cur && cur.id === id) recordPollFailure(cur);
    } finally {
      pollingRef.current = false;
    }
  };

  const pendingRevokeRef = useRef(false);

  useEffect(() => {
    if (!session) return;
    const id = session.id;
    const t = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      if (!['active', 'paused', 'disconnected'].includes(stateRef.current ?? '')) return;
      void refresh(id);
    }, POLL_INTERVAL_MS);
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
    const token = captureTokenRef.current;
    if (!s || stateRef.current !== 'active' || uploadingRef.current) return;
    if (epochRef.current !== s.epoch) return;
    uploadingRef.current = true;
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    try {
      const seq = seqRef.current;
      seqRef.current += 1;
      const form = new FormData();
      form.append('file', blob, name);
      await uploadFormData(
        `/media/sessions/${s.id}/chunks?epoch=${s.epoch}&seq=${seq}&kind=${kind}`,
        form,
        { signal: controller.signal },
      );
    } catch (err) {
      if (controller.signal.aborted || token !== captureTokenRef.current) return;
      const code = err instanceof ApiError ? err.code : '';
      if (code === 'MEDIA_SESSION_OLD_EPOCH' || code === 'MEDIA_SESSION_TERMINAL') {
        setNote('当前会话已失效，语音段被拒绝；请在本地停止后重新开始会话。');
        localStopAll('server_rejected_chunk');
      } else {
        setNote(err instanceof Error ? err.message : '语音段上传失败');
      }
    } finally {
      if (uploadAbortRef.current === controller) uploadAbortRef.current = null;
      if (token === captureTokenRef.current) uploadingRef.current = false;
    }
  };

  const beginAudioPipeline = (stream: MediaStream, s: SessionDto, token: number) => {
    const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = new Ctx();
    audioCtxRef.current = ctx;
    sampleRateRef.current = ctx.sampleRate;
    pendingPcmRef.current = [];
    const source = ctx.createMediaStreamSource(stream);
    const processor = ctx.createScriptProcessor(4096, 1, 1);
    processor.onaudioprocess = (ev) => {
      if (token !== captureTokenRef.current || stateRef.current !== 'active') return;
      if (epochRef.current !== s.epoch) return;
      // 采集侧静音过滤：连续低于阈值的帧丢弃；保留低声/短句（不把整段低音量静音化）。
      const frame = ev.inputBuffer.getChannelData(0);
      let sumSq = 0;
      let peak = 0;
      for (let i = 0; i < frame.length; i += 1) {
        const v = frame[i]!;
        sumSq += v * v;
        if (Math.abs(v) > peak) peak = Math.abs(v);
      }
      const rms = Math.sqrt(sumSq / Math.max(1, frame.length));
      if (rms < 0.0015 && peak < 0.01) return;
      pendingPcmRef.current.push(new Float32Array(frame));
    };
    source.connect(processor);
    processor.connect(ctx.destination);
    processorRef.current = processor;
    seqRef.current = 0;
    flushTimerRef.current = window.setInterval(() => {
      if (token !== captureTokenRef.current || stateRef.current !== 'active' || uploadingRef.current) return;
      const chunks = pendingPcmRef.current;
      if (chunks.length === 0) return;
      pendingPcmRef.current = [];
      const wav = encodeWavPcm16(chunks, sampleRateRef.current);
      const blob = new Blob([wav.buffer as ArrayBuffer], { type: 'audio/wav' });
      void uploadChunk(blob, 'chunk.wav', 'audio');
    }, 3500);
  };

  const startAudioCapture = async (s: SessionDto) => {
    const token = captureTokenRef.current + 1;
    captureTokenRef.current = token;
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    // 晚到的 getUserMedia 回调：会话已停/切换/代次变化时立即停止轨道，不建立管道。
    if (
      token !== captureTokenRef.current ||
      stateRef.current !== 'active' ||
      sessionRef.current?.id !== s.id ||
      epochRef.current !== s.epoch
    ) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    streamRef.current = stream;
    beginAudioPipeline(stream, s, token);
    setCapturing(true);
    setNote(`语音会话进行中（本场授权至 ${new Date(s.expiresAt).toLocaleTimeString()}）。每段录音请点击“发送本段并生成回复”。`);
  };

  const startVideoCapture = async (s: SessionDto) => {
    const token = captureTokenRef.current + 1;
    captureTokenRef.current = token;
    const stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    if (
      token !== captureTokenRef.current ||
      stateRef.current !== 'active' ||
      sessionRef.current?.id !== s.id ||
      epochRef.current !== s.epoch
    ) {
      stream.getTracks().forEach((t) => t.stop());
      return;
    }
    streamRef.current = stream;
    try {
      if (stream.getAudioTracks().length === 0) throw new Error('视频会话需要麦克风音频轨道');
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => undefined);
      }
      if (token !== captureTokenRef.current || stateRef.current !== 'active') {
        stopMedia();
        return;
      }
      beginAudioPipeline(stream, s, token);
      setCapturing(true);
      let tick = 0;
      let lastFrameSig = '';
      let lastFrameSentAt = 0;
      frameTimerRef.current = window.setInterval(() => {
        if (token !== captureTokenRef.current || stateRef.current !== 'active' || uploadingRef.current || !videoRef.current) return;
        const v = videoRef.current;
        // 近似帧去重：低分辨率采样签名相同的帧跳过上传（保留画面突变）。
        const sigCanvas = document.createElement('canvas');
        sigCanvas.width = 16;
        sigCanvas.height = 16;
        const sctx = sigCanvas.getContext('2d');
        if (!sctx) return;
        sctx.drawImage(v, 0, 0, 16, 16);
        const sigData = sctx.getImageData(0, 0, 16, 16).data;
        let sig = '';
        // R09：对完整 16×16 的 RGB 三通道量化签名，蓝通道单独变化也必须触发新帧。
        for (let i = 0; i < sigData.length; i += 4) {
          sig +=
            (sigData[i]! >> 4).toString(16) +
            (sigData[i + 1]! >> 4).toString(16) +
            (sigData[i + 2]! >> 4).toString(16);
        }
        const forceNow = lookNowRef.current;
        lookNowRef.current = false;
        const nowMs = Date.now();
        // R09：相同画面也至少每 30 秒刷新一次；“看看现在”强制立即刷新。
        // 撤权/停止/预算和上传中限制优先于刷新（上面已检查）。
        if (!forceNow && sig === lastFrameSig && nowMs - lastFrameSentAt < 30_000) return;
        lastFrameSig = sig;
        lastFrameSentAt = nowMs;
        tick += 1;
        const canvas = document.createElement('canvas');
        canvas.width = v.videoWidth || 640;
        canvas.height = v.videoHeight || 360;
        canvas.getContext('2d')?.drawImage(v, 0, 0, canvas.width, canvas.height);
        canvas.toBlob((blob) => {
          if (!blob) return;
          if (token !== captureTokenRef.current || stateRef.current !== 'active') return;
          void uploadChunk(blob, `frame-${tick}.png`, 'frame');
        }, 'image/png');
      }, 2200);
      setNote(`视频会话进行中（本场授权至 ${new Date(s.expiresAt).toLocaleTimeString()}）：画面与语音仅作模型推断，不会写成用户事实。`);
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
    if (!conversationId || acting || sendingTurn) return;
    setActing(null);
    setSendingTurn(true);
    setNote(null);
    pendingTurnRef.current = null;
    pendingRevokeRef.current = false;
    setRevokePending(false);
    turnTokenRef.current += 1;
    stopVoice('discarded', 'new_session');
    stopMedia();
    updateLastReply(null);
    setDetail(null);
    seqRef.current = 0;
    pollFailuresRef.current = 0;
    graceDeadlineRef.current = null;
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
      setSendingTurn(false);
    }
  };

  const act = async (action: ControlAction) => {
    const s = sessionRef.current;
    if (!s || actInFlightRef.current) return;
    actInFlightRef.current = true;
    setActing(action);
    const isStopControl = action === 'pause' || action === 'disconnect' || action === 'end' || action === 'revoke' || action === 'interrupt';
    if (isStopControl) {
      // P0-1：本地立即停止展示/朗读/轨道/上传/播放；不等待生成请求返回。
      turnTokenRef.current += 1;
      setSendingTurn(false);
      if (action === 'interrupt') {
        stopVoice('stopped', 'interrupted');
      } else {
        pendingTurnRef.current = null;
        stopVoice('discarded', action === 'pause' ? 'session_paused' : action === 'revoke' ? 'session_revoked' : action === 'end' ? 'session_ended' : 'session_disconnected');
        stopMedia();
      }
      if (action === 'revoke') {
        pendingRevokeRef.current = true;
        setRevokePending(true);
      }
      if (action === 'end' || action === 'pause' || action === 'disconnect') {
        setSession((prev) => (prev && prev.id === s.id && action === 'pause' ? { ...prev, state: 'paused' } : prev));
        if (action === 'pause') stateRef.current = 'paused';
      }
    } else if (action === 'resume' || action === 'reconnect') {
      stopVoice('discarded', 'epoch_changed');
      stopMedia();
    }
    try {
      const res = await api.post<{ session?: SessionDto; interruptedCount?: number; ttsDiscardedCount?: number }>(
        `/media/sessions/${s.id}/actions`,
        { action },
      );
      if (action === 'interrupt') {
        setNote(
          `已打断 ${res.interruptedCount ?? 0} 个进行中的轮次，并丢弃 ${res.ttsDiscardedCount ?? 0} 条语音结果；迟到的文字回复与语音都不会写入。`,
        );
      } else if (action === 'revoke') {
        pendingRevokeRef.current = false;
        setRevokePending(false);
        setNote('已在本地停止并确认撤销媒体授权。');
      } else if (res.session) {
        updateSession(res.session);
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
        setNote(`会话已${STATE_LABEL[res.session.state] ?? res.session.state}。`);
      }
      await refresh(s.id);
    } catch (err) {
      if (action === 'revoke') {
        // 撤权请求断网：本地已停，但必须保留“撤权待确认”，恢复后核对回执。
        setNote('本地已停，撤权待确认：网络恢复后请点击“核对撤权回执”。');
      } else {
        setNote(err instanceof Error ? err.message : '会话操作失败');
      }
      if (action !== 'revoke') await refresh(s.id);
    } finally {
      actInFlightRef.current = false;
      setActing(null);
    }
  };

  const confirmRevokePending = async () => {
    const s = sessionRef.current;
    if (!s || actInFlightRef.current) return;
    actInFlightRef.current = true;
    setActing('revoke');
    try {
      const res = await api.post<{ session?: SessionDto }>(`/media/sessions/${s.id}/actions`, { action: 'revoke' });
      if (res.session) updateSession(res.session);
      pendingRevokeRef.current = false;
      setRevokePending(false);
      setNote('已确认服务端撤权回执，媒体同意已撤销。');
      await refresh(s.id);
    } catch (err) {
      setNote(`撤权仍未确认：${err instanceof Error ? err.message : '网络异常'}。本地保持停止采集。`);
    } finally {
      actInFlightRef.current = false;
      setActing(null);
    }
  };

  const playReplySpeech = async () => {
    const s = sessionRef.current;
    const reply = lastReplyRef.current;
    if (!s || !reply || reply.discarded || acting) return;
    if (s.state !== 'active') {
      setNote('会话未处于进行中，无法播放语音。');
      return;
    }
    if (!reply.turnId || reply.sessionId !== s.id || reply.epoch !== s.epoch) {
      setNote('该轮语音绑定已过期（会话或回复轮次已变化），请对新一轮回复再点击朗读。');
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

  const sendTurn = async (retry?: { turnId?: string; failed?: boolean }) => {
    const s = sessionRef.current;
    if (!s || sendingTurn || acting || stateRef.current !== 'active') return;
    // P0-3：发送时冻结 throughSeq 边界；同一逻辑请求复用稳定 requestId，失败重试不重复领取新片段。
    let pending = pendingTurnRef.current;
    if (retry?.turnId || !pending || pending.sessionId !== s.id || pending.epoch !== s.epoch) {
      pending = {
        sessionId: s.id,
        epoch: s.epoch,
        requestId:
          typeof crypto !== 'undefined' && 'randomUUID' in crypto
            ? crypto.randomUUID()
            : `turn-${Date.now()}-${Math.random().toString(36).slice(2, 12)}`,
        throughSeq:
          typeof detail?.availableSeq === 'number' && detail.availableSeq >= 0
            ? detail.availableSeq
            : undefined,
        ...(retry?.turnId ? { retryTurnId: retry.turnId } : {}),
      };
      pendingTurnRef.current = pending;
    }
    const request = pending;
    const token = turnTokenRef.current + 1;
    turnTokenRef.current = token;
    setSendingTurn(true);
    setNote(null);
    stopVoice('discarded', 'new_turn');
    if (!retry?.turnId) updateLastReply(null);
    try {
      const res = await api.post<{
        turnId?: string | null;
        epoch?: number;
        assistantMessageId?: string | null;
        discarded?: boolean;
        empty?: boolean;
        processing?: boolean;
        duplicate?: boolean;
        retried?: boolean;
        state?: string;
        reason?: string | null;
        reply?: { text: string } | null;
      }>(`/media/sessions/${s.id}/turns`, {
        requestId: request.requestId,
        ...(typeof request.throughSeq === 'number' ? { throughSeq: request.throughSeq } : {}),
        ...(request.retryTurnId ? { retryTurnId: request.retryTurnId } : {}),
      });
      // 迟到响应：暂停/结束/撤权/切会话后返回的结果不写界面，也不影响下一轮。
      if (
        token !== turnTokenRef.current ||
        sessionRef.current?.id !== s.id ||
        stateRef.current !== 'active' ||
        sessionRef.current?.epoch !== request.epoch
      ) {
        return;
      }
      if (res.empty || res.state === 'empty') {
        pendingTurnRef.current = null;
        setNote('这段没有新的语音或画面内容，未生成回复、未调用模型、未扣费。');
      } else if (res.processing) {
        setNote('上一轮仍在生成中，请先等待或打断后再发送。');
      } else if (res.discarded) {
        pendingTurnRef.current = null;
        updateLastReply({
          discarded: true,
          text: '该轮回复因暂停/结束/撤销/会话变化被丢弃，未写入助手消息。',
          reason: res.reason ?? undefined,
          sessionId: s.id,
          turnId: res.turnId ?? undefined,
          epoch: res.epoch ?? s.epoch,
        });
      } else if (res.turnId) {
        pendingTurnRef.current = null;
        setRetryTurnId(null);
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
      if (token !== turnTokenRef.current) return;
      const code = err instanceof ApiError ? err.code : '';
      const failedTurnId =
        err instanceof ApiError && err.details && typeof (err.details as { turnId?: unknown }).turnId === 'string'
          ? String((err.details as { turnId: string }).turnId)
          : null;
      if (failedTurnId) setRetryTurnId(failedTurnId);
      if (code === 'MEDIA_SESSION_PROCESSING') {
        setNote('边界内仍有语音段在处理中，请稍后点击“重试这一轮”；已冻结的请求 ID 不会重复领取语音段。');
      } else if (code === 'IDEMPOTENCY_CONFLICT') {
        pendingTurnRef.current = null;
        setNote('请求标识与参数不一致，请重新点击发送本段。');
      } else if (failedTurnId) {
        setNote('这一轮生成失败，用户发言与轮次归属已保留；点击“重试这一轮”显式重试原轮次（不会把旧语音段混入下一轮）。');
      } else {
        setNote(
          `发送本段失败：${err instanceof Error ? err.message : '网络或模型异常'}。可点击“重试这一轮”显式重试原请求。`,
        );
      }
      await refresh(s.id);
    } finally {
      if (token === turnTokenRef.current) setSendingTurn(false);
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
          <span className="font-semibold text-slate-800">{session?.mode === 'video' ? '视频会话' : '语音会话'}</span>
          <span className="ml-2 text-slate-500">语音段与转写/画面描述均标注「AI 识别结果，仅供参考」，不会混充用户事实。</span>
        </div>
        {(!session || ['ended', 'revoked', 'expired'].includes(session.state)) && (
          <div className="flex gap-2">
            <button
              type="button"
              data-testid="session-start-audio"
              className="rounded-md bg-indigo-600 px-2.5 py-1.5 font-medium text-white hover:bg-indigo-700 disabled:opacity-50"
              disabled={!conversationId || acting !== null || sendingTurn}
              onClick={() => void startSession('audio')}
            >
              开始语音会话
            </button>
            <button
              type="button"
              data-testid="session-start-video"
              className="rounded-md border border-indigo-300 bg-white px-2.5 py-1.5 font-medium text-indigo-700 hover:bg-indigo-50 disabled:opacity-50"
              disabled={!conversationId || acting !== null || sendingTurn}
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
              {session.mode === 'audio' ? '语音' : '视频'} · {STATE_LABEL[session.state] ?? session.state} · 第 {session.epoch} 轮会话
            </span>
            {TIMER_VISIBLE_STATES.includes(session.state) && (
              <span data-testid="session-timer"
                data-session-state={session.state}
                className="tabular-nums text-slate-600"
              >
                已进行 {formatElapsed(session.startedAt, clockNow)}
              </span>
            )}
            <span className="text-slate-500">
              已理解 {processedCount} 条 · 已忽略 {discardedCount} 条
              {capturing ? ' · 采集中' : ''}
            </span>
            <div className="ml-auto flex flex-wrap gap-1.5">
              {session.state === 'active' && (
                <>
                  {session.mode === 'video' && (
                    <button
                      type="button"
                      data-testid="session-look-now"
                      className="rounded border border-indigo-300 bg-white px-2 py-1 text-indigo-700"
                      disabled={acting !== null || uploadingRef.current}
                      onClick={() => {
                        lookNowRef.current = true;
                        setNote('已请求立即看一帧（“看看现在”），将忽略相似帧去重。');
                      }}
                    >
                      看看现在
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid="session-pause"
                    className="rounded border border-slate-300 bg-white px-2 py-1"
                    disabled={acting !== null}
                    onClick={() => void act('pause')}
                  >
                    暂停
                  </button>
                  <button
                    type="button"
                    data-testid="session-interrupt"
                    className="rounded border border-slate-300 bg-white px-2 py-1"
                    disabled={acting !== null}
                    onClick={() => void act('interrupt')}
                  >
                    打断当前回复
                  </button>
                  <button
                    type="button"
                    data-testid="session-disconnect"
                    className="rounded border border-slate-300 bg-white px-2 py-1"
                    disabled={acting !== null}
                    onClick={() => void act('disconnect')}
                  >
                    模拟断线
                  </button>
                  <button
                    type="button"
                    data-testid="session-send-turn"
                    className="rounded bg-indigo-600 px-2 py-1 text-white disabled:opacity-50"
                    disabled={sendingTurn || acting !== null}
                    onClick={() => void sendTurn()}
                  >
                    {sendingTurn ? '生成中…' : '发送本段'}
                  </button>
                  {sendingTurn && (
                    <span className="self-center text-[11px] text-slate-500" aria-live="polite">
                      可随时暂停/打断/结束/撤权
                    </span>
                  )}
                </>
              )}
              {session.state === 'paused' && (
                <button
                  type="button"
                  data-testid="session-resume"
                  className="rounded bg-indigo-600 px-2 py-1 text-white"
                  disabled={acting !== null}
                  onClick={() => void act('resume')}
                >
                  恢复（开启新一段会话）
                </button>
              )}
              {session.state === 'disconnected' && (
                <button
                  type="button"
                  data-testid="session-reconnect"
                  className="rounded bg-indigo-600 px-2 py-1 text-white"
                  disabled={acting !== null}
                  onClick={() => void act('reconnect')}
                >
                  重连（开启新一段会话）
                </button>
              )}
              {['active', 'paused', 'disconnected'].includes(session.state) && (
                <>
                  <button
                    type="button"
                    data-testid="session-end"
                    className="rounded border border-rose-300 bg-white px-2 py-1 text-rose-700"
                    disabled={acting !== null}
                    onClick={() => void act('end')}
                  >
                    结束
                  </button>
                  <button
                    type="button"
                    data-testid="session-revoke"
                    className="rounded border border-rose-300 bg-white px-2 py-1 text-rose-700"
                    disabled={acting !== null}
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
              {detail.chunks.slice(-12).map((c) => {
                const statusLabel =
                  c.status === 'processed'
                    ? '已理解'
                    : c.status === 'discarded'
                      ? '已忽略'
                      : c.status === 'failed'
                        ? '失败'
                        : c.status === 'received'
                          ? '已接收'
                          : '处理中';
                return (
                <span
                  key={c.id}
                  data-epoch={c.epoch}
                  data-seq={c.seq}
                  data-status={c.status}
                  className={`rounded px-1.5 py-0.5 text-[11px] ${
                    c.status === 'processed'
                      ? 'bg-emerald-100 text-emerald-700'
                      : c.status === 'discarded'
                        ? 'bg-amber-100 text-amber-800'
                        : c.status === 'failed'
                          ? 'bg-rose-100 text-rose-700'
                          : 'bg-white text-slate-600'
                  }`}
                  title={`第 ${c.epoch} 轮会话 · 第 ${c.seq} 条语音 · ${statusLabel}`}
                >
                  第{c.epoch}轮·{c.seq} {statusLabel}
                </span>
                );
              })}
            </div>
          )}
          {detail && detail.transcripts.length > 0 && (
            <div className="text-slate-600">
              已生成 {detail.transcripts.length} 条语音转写（模型推断）；回放/正文请在聊天消息中查看。
            </div>
          )}
        </div>
      )}

      {note && <div className="mt-2 rounded-lg border border-indigo-200 bg-white px-2.5 py-2 text-slate-700">{note}</div>}
      {revokePending && (
        <div className="mt-2 flex flex-wrap items-center gap-2 rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-2 text-amber-900">
          <span data-testid="revoke-pending">本地已停，撤权待确认（网络恢复后核对服务端回执）。</span>
          <button
            type="button"
            data-testid="session-revoke-confirm"
            disabled={acting !== null}
            onClick={() => void confirmRevokePending()}
            className="min-h-[36px] rounded-lg border border-amber-400 bg-white px-3 py-1 font-medium text-amber-900 disabled:opacity-50"
          >
            核对撤权回执
          </button>
        </div>
      )}
      {session && session.state === 'active' && !sendingTurn && (retryTurnId || (pendingTurnRef.current && note?.includes('重试'))) && (
        <div className="mt-2">
          <button
            type="button"
            data-testid="session-retry-turn"
            disabled={acting !== null}
            onClick={() => void sendTurn(retryTurnId ? { turnId: retryTurnId, failed: true } : undefined)}
            className="min-h-[36px] rounded-lg border border-indigo-300 bg-white px-3 py-1 font-medium text-indigo-700 disabled:opacity-50"
          >
            重试这一轮
          </button>
        </div>
      )}
      {lastReply && (
        <div
          data-testid="session-reply"
          data-reply-epoch={lastReply.epoch}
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
                    绑定第 {lastReply.epoch} 轮会话 · 已生成回复
                  </span>
                )}
                {canSpeakReply && !replySpeaking && (
                  <button
                    type="button"
                    data-testid="session-tts-play"
                    title="播放语音"
                    className="rounded border border-emerald-300 bg-white px-2 py-0.5 text-[11px] font-medium text-emerald-700 disabled:opacity-50"
                    disabled={acting !== null || lastReply.ttsStatus === 'generating' || !isLatestTurn}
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
                    🔊 正在说话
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
                <div className="mt-1 text-[11px] text-amber-700">上一轮会话的语音结果已失效，迟到语音不会播放。</div>
              )}
            </div>
          )}
        </div>
      )}
      <div className="mt-2 text-[11px] text-slate-600">
        会话需要已授予 media.audio（视频还需 media.image）同意；暂停/结束/撤销/断线/过期后，仍在处理的迟到语音段、回复与语音结果会被丢弃并留审计。
        朗读仅在点击后按需生成（绑定当前会话与回复轮次），不自动播放；说话状态只同步现有表情动作，不含角色动画或音素级口型。
      </div>
    </div>
  );
}
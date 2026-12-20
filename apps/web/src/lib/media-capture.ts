export type CaptureSourceKind = 'camera' | 'microphone' | 'screen';
export type CapturePurpose = 'chat' | 'research' | 'record' | 'other';

/** 采集代际守卫：每次开始/停止/切换 source 都递增，旧异步回调发现代际变化即忽略。 */
export function nextCaptureGeneration(current: number): number {
  return current + 1;
}

export function isCurrentCaptureGeneration(gen: number, current: number): boolean {
  return gen === current;
}

export function captureUploadQuery(
  source: CaptureSourceKind,
  purpose: CapturePurpose,
  conversationId?: string | null,
): string {
  const params = new URLSearchParams();
  params.set('retentionClass', 'session');
  params.set('captureSource', source);
  params.set('capturePurpose', purpose);
  if (conversationId) params.set('conversationId', conversationId);
  params.set('sourceChannel', 'web');
  return params.toString();
}

/** 权限取消/拒绝/无设备等统一映射为可展示文案；不把原始异常详情回显给用户。 */
export function classifyCaptureError(err: unknown): { code: string; message: string } {
  const name = err && typeof err === 'object' && 'name' in err ? String((err as { name?: unknown }).name) : '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return { code: 'permission_denied', message: '采集权限被取消或拒绝，未上传任何内容。' };
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') {
    return { code: 'device_unavailable', message: '未找到可用的采集设备。' };
  }
  if (name === 'NotReadableError' || name === 'AbortError') {
    return { code: 'device_busy', message: '采集设备不可用或读取被中断。' };
  }
  return { code: 'capture_failed', message: '采集失败，请重试。' };
}

export function captureLabel(source: string, purpose: string): string {
  const s: Record<string, string> = {
    file: '文件上传',
    camera: '相机拍摄',
    screen: '屏幕截取',
    microphone: '麦克风录制',
  };
  const p: Record<string, string> = {
    chat: '聊天',
    research: '研究',
    record: '记录',
    other: '其他',
  };
  return `${s[source] ?? source} · ${p[purpose] ?? purpose}`;
}

/** 将 PCM Float32 声道片段编码为 16-bit 单声道 WAV（纯函数，便于单测）。 */
export function encodeWavPcm16(chunks: Float32Array[], sampleRate: number): Uint8Array {
  let total = 0;
  for (const c of chunks) total += c.length;
  const dataBytes = total * 2;
  const out = new Uint8Array(44 + dataBytes);
  const view = new DataView(out.buffer);
  const writeStr = (off: number, s: string) => {
    for (let i = 0; i < s.length; i += 1) out[off + i] = s.charCodeAt(i);
  };
  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);
  let offset = 44;
  for (const c of chunks) {
    for (let i = 0; i < c.length; i += 1) {
      const clamped = Math.max(-1, Math.min(1, c[i]!));
      view.setInt16(offset, clamped < 0 ? Math.round(clamped * 0x8000) : Math.round(clamped * 0x7fff), true);
      offset += 2;
    }
  }
  return out;
}
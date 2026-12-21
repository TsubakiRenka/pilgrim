/**
 * M15.2 B5：本地感知降频纯函数（不调用模型）。
 * - 音频：WAV PCM 静音检测；短促高能量片段（如“嗯/停/不要”）保留。
 * - 画面：PNG 8x8 平均哈希近似去重；其他格式退化为精确 sha256。
 */
import { createHash } from 'node:crypto';
import { inflateSync } from 'node:zlib';

export const FRAME_SIMILARITY_THRESHOLD = 6;
export const MAX_FRAME_REFRESH_INTERVAL_MS = 30_000;

export interface AudioActivity {
  silent: boolean;
  rms: number;
  peak: number;
  durationMs: number | null;
  reason: string;
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

export function analyzeAudioBuffer(buffer: Buffer): AudioActivity {
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF' || buffer.toString('ascii', 8, 12) !== 'WAVE') {
    // 压缩音频无法在本地可靠判定静音：保守保留。
    return { silent: false, rms: 1, peak: 1, durationMs: null, reason: 'non_pcm_passthrough' };
  }
  let offset = 12;
  let fmt: { channels: number; sampleRate: number; bits: number } | null = null;
  let dataStart = -1;
  let dataLen = 0;
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === 'fmt ' && body + 16 <= buffer.length) {
      fmt = {
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bits: buffer.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      dataStart = body;
      dataLen = Math.min(size, buffer.length - body);
      break;
    }
    offset = body + size + (size % 2);
  }
  if (!fmt || dataStart < 0 || dataLen <= 0) {
    return { silent: false, rms: 1, peak: 1, durationMs: null, reason: 'invalid_pcm_passthrough' };
  }
  let sumSq = 0;
  let peak = 0;
  let count = 0;
  if (fmt.bits === 16) {
    const n = Math.floor(dataLen / 2);
    for (let i = 0; i < n; i++) {
      const v = buffer.readInt16LE(dataStart + i * 2) / 32768;
      sumSq += v * v;
      peak = Math.max(peak, Math.abs(v));
    }
    count = n;
  } else if (fmt.bits === 8) {
    const n = dataLen;
    for (let i = 0; i < n; i++) {
      const v = (buffer.readUInt8(dataStart + i) - 128) / 128;
      sumSq += v * v;
      peak = Math.max(peak, Math.abs(v));
    }
    count = n;
  } else {
    return { silent: false, rms: 1, peak: 1, durationMs: null, reason: 'unsupported_bits_passthrough' };
  }
  const rms = count > 0 ? Math.sqrt(sumSq / count) : 0;
  const durationMs =
    fmt.sampleRate > 0 && fmt.channels > 0 && fmt.bits > 0
      ? Math.round((dataLen / (fmt.sampleRate * fmt.channels * (fmt.bits / 8))) * 1000)
      : null;
  // 静音判定必须同时满足低峰值与低 RMS；短促高能量保留，宁保守不漏“嗯/停/不要”。
  const silent = peak < 0.012 || (rms < 0.006 && peak < 0.03);
  return {
    silent,
    rms: Number(clamp01(rms).toFixed(5)),
    peak: Number(clamp01(peak).toFixed(5)),
    durationMs,
    reason: silent ? 'silence_skipped' : 'activity_keep',
  };
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export interface ImageFingerprint {
  algorithm: 'ahash8' | 'sha256';
  hash: string;
  exact: boolean;
}

export function fingerprintFrame(buffer: Buffer): ImageFingerprint {
  const exactHash = createHash('sha256').update(buffer).digest('hex');
  if (
    buffer.length > 33 &&
    buffer[0] === 0x89 &&
    buffer.subarray(1, 4).toString('ascii') === 'PNG' &&
    buffer.subarray(12, 16).toString('ascii') === 'IHDR'
  ) {
    try {
      const width = buffer.readUInt32BE(16);
      const height = buffer.readUInt32BE(20);
      const bitDepth = buffer[24]!;
      const colorType = buffer[25]!;
      const interlace = buffer[28]!;
      if (bitDepth === 8 && interlace === 0 && [0, 2, 4, 6].includes(colorType) && width > 0 && height > 0 && width <= 4096 && height <= 4096) {
        const bpp = colorType === 2 ? 3 : colorType === 6 ? 4 : colorType === 4 ? 2 : 1;
        const idat: Buffer[] = [];
        let p = 8;
        while (p + 8 <= buffer.length) {
          const len = buffer.readUInt32BE(p);
          const type = buffer.toString('ascii', p + 4, p + 8);
          if (type === 'IDAT') idat.push(buffer.subarray(p + 8, p + 8 + len));
          if (type === 'IEND') break;
          p += 12 + len;
        }
        const raw = inflateSync(Buffer.concat(idat));
        const stride = width * bpp;
        if (raw.length >= (stride + 1) * height) {
          const prev = Buffer.alloc(stride);
          const cur = Buffer.alloc(stride);
          const cells: number[] = [];
          for (let y = 0; y < height; y++) {
            const filter = raw[y * (stride + 1)]!;
            const row = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
            for (let i = 0; i < stride; i++) {
              const x = row[i]!;
              const a = i >= bpp ? cur[i - bpp]! : 0;
              const b = prev[i]!;
              const c = i >= bpp ? prev[i - bpp]! : 0;
              let v: number;
              if (filter === 0) v = x;
              else if (filter === 1) v = x + a;
              else if (filter === 2) v = x + b;
              else if (filter === 3) v = x + Math.floor((a + b) / 2);
              else v = x + paeth(a, b, c);
              cur[i] = v & 0xff;
            }
            if (y % Math.max(1, Math.floor(height / 8)) === 0) {
              for (let bx = 0; bx < 8; bx++) {
                const sx = Math.min(width - 1, Math.floor((bx * width) / 8));
                const off = sx * bpp;
                const lum = colorType === 0 || colorType === 4 ? cur[off]! : Math.round(0.299 * cur[off]! + 0.587 * cur[off + 1]! + 0.114 * cur[off + 2]!);
                cells.push(lum);
              }
            }
            cur.copy(prev);
          }
          const avg = cells.reduce((a, b) => a + b, 0) / Math.max(1, cells.length);
          let bits = '';
          for (let i = 0; i < 64; i++) bits += (cells[i] ?? avg) >= avg ? '1' : '0';
          return { algorithm: 'ahash8', hash: BigInt(`0b${bits}`).toString(16).padStart(16, '0'), exact: false };
        }
      }
    } catch {
      // 解压失败时安全退化到精确哈希，绝不因降频误丢新画面。
    }
  }
  return { algorithm: 'sha256', hash: exactHash, exact: true };
}

export function hammingDistanceHex(a: string, b: string): number {
  if (a.length !== b.length) return 64;
  let d = 0;
  for (let i = 0; i < a.length; i++) {
    let x = parseInt(a[i]!, 16) ^ parseInt(b[i]!, 16);
    while (x) {
      d += x & 1;
      x >>= 1;
    }
  }
  return d;
}

export function areFramesSimilar(prev: ImageFingerprint | null, next: ImageFingerprint): boolean {
  if (!prev) return false;
  if (prev.exact || next.exact) return prev.hash === next.hash;
  if (prev.algorithm !== next.algorithm) return false;
  return hammingDistanceHex(prev.hash, next.hash) <= FRAME_SIMILARITY_THRESHOLD;
}

export function shouldSkipFrame(params: {
  previous: ImageFingerprint | null;
  next: ImageFingerprint;
  lastProcessedAt: Date | null;
  now: Date;
  maxRefreshIntervalMs?: number;
}): { skip: boolean; reason: string; distance: number | null } {
  if (!params.previous || !params.lastProcessedAt) return { skip: false, reason: 'first_frame', distance: null };
  const gap = params.now.getTime() - new Date(params.lastProcessedAt).getTime();
  const maxInterval = params.maxRefreshIntervalMs ?? MAX_FRAME_REFRESH_INTERVAL_MS;
  if (gap >= maxInterval) return { skip: false, reason: 'max_refresh_interval', distance: null };
  const similar = areFramesSimilar(params.previous, params.next);
  const distance =
    !params.previous.exact && !params.next.exact
      ? hammingDistanceHex(params.previous.hash, params.next.hash)
      : null;
  return similar
    ? { skip: true, reason: 'similar_frame_skipped', distance }
    : { skip: false, reason: 'frame_changed', distance };
}
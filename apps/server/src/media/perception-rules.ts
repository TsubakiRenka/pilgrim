/**
 * M15.2 B5：本地感知降频纯函数（不调用模型）。
 * - 音频：WAV PCM 静音检测；短促高能量片段（如“嗯/停/不要”）保留。
 * - 画面：PNG/JPEG(baseline) 同步 8x8 平均哈希；JPEG(任意)/WebP 经 sharp 受限解码近似去重；失败保守退化精确 sha256。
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
  /** 受限解码得到的平均亮度/颜色特征，用于识别纯色/大幅色变（aHash 在均匀色块上会全 1）。 */
  meanLuma?: number;
  meanColor?: [number, number, number];
}


/** 读取 JPEG 段（0xFF marker）。返回 segment payload 起止位置。 */
function readJpegSegments(buffer: Buffer): {
  width: number;
  height: number;
  precision: number;
  components: Array<{ id: number; h: number; v: number }>;
  scanComponents: Array<{ id: number; td: number; ta: number }>;
  dcTables: Map<number, Map<number, number>>;
  acTables: Map<number, Map<number, number>>;
  restartInterval: number;
  entropy: Buffer;
} | null {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let pos = 2;
  let width = 0;
  let height = 0;
  let precision = 0;
  let components: Array<{ id: number; h: number; v: number }> = [];
  let scanComponents: Array<{ id: number; td: number; ta: number }> = [];
  const dcTables = new Map<number, Map<number, number>>();
  const acTables = new Map<number, Map<number, number>>();
  let restartInterval = 0;
  let entropyStart = -1;
  let entropyEnd = -1;
  while (pos + 1 < buffer.length) {
    if (buffer[pos] !== 0xff) { pos++; continue; }
    let marker = buffer[pos + 1]!;
    pos += 2;
    while (marker === 0xff && pos < buffer.length) marker = buffer[pos++]!;
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (pos + 2 > buffer.length) break;
    const len = buffer.readUInt16BE(pos);
    if (len < 2 || pos + len > buffer.length) break;
    const body = pos + 2;
    const bodyEnd = pos + len;
    if (marker === 0xc0 || marker === 0xc1) {
      if (bodyEnd - body < 6) return null;
      precision = buffer[body]!;
      height = buffer.readUInt16BE(body + 1);
      width = buffer.readUInt16BE(body + 3);
      const count = buffer[body + 5]!;
      if (body + 6 + count * 3 > bodyEnd) return null;
      components = [];
      for (let i = 0; i < count; i++) {
        const o = body + 6 + i * 3;
        components.push({ id: buffer[o]!, h: buffer[o + 1]! >> 4, v: buffer[o + 1]! & 0xf });
      }
    } else if (marker === 0xc2 || marker === 0xc3 || marker === 0xc5 || marker === 0xc6 || marker === 0xc7 || marker === 0xc9 || marker === 0xca || marker === 0xcb || marker === 0xcd || marker === 0xce || marker === 0xcf) {
      // 渐进/无损/算术编码 JPEG 不做本地近似解码，保守退化到精确哈希。
      return null;
    } else if (marker === 0xc4) {
      let p = body;
      while (p + 17 <= bodyEnd) {
        const tcTh = buffer[p++]!;
        const tableClass = tcTh >> 4;
        const tableId = tcTh & 0xf;
        const counts: number[] = [];
        for (let i = 0; i < 16; i++) counts.push(buffer[p++]!);
        const table = new Map<number, number>();
        let code = 0;
        for (let bits = 1; bits <= 16; bits++) {
          for (let j = 0; j < counts[bits - 1]!; j++) {
            if (p >= bodyEnd) return null;
            table.set((bits << 16) | code, buffer[p++]!);
            code++;
          }
          code <<= 1;
        }
        (tableClass === 0 ? dcTables : acTables).set(tableId, table);
      }
    } else if (marker === 0xdd) {
      if (bodyEnd - body >= 2) restartInterval = buffer.readUInt16BE(body);
    } else if (marker === 0xda) {
      const count = buffer[body]!;
      if (body + 1 + count * 2 + 3 > bodyEnd) return null;
      scanComponents = [];
      for (let i = 0; i < count; i++) {
        const o = body + 1 + i * 2;
        scanComponents.push({ id: buffer[o]!, td: buffer[o + 1]! >> 4, ta: buffer[o + 1]! & 0xf });
      }
      entropyStart = bodyEnd;
      // 找到 EOI 或下一个非填充标记
      let q = entropyStart;
      entropyEnd = buffer.length;
      while (q + 1 < buffer.length) {
        if (buffer[q] === 0xff) {
          const n = buffer[q + 1]!;
          if (n === 0x00 || (n >= 0xd0 && n <= 0xd7) || n === 0xff) { q += 2; continue; }
          entropyEnd = q;
          break;
        }
        q++;
      }
      break;
    }
    pos = bodyEnd;
  }
  if (!width || !height || precision !== 8 || components.length === 0 || scanComponents.length === 0 || entropyStart < 0 || entropyEnd <= entropyStart) return null;
  return { width, height, precision, components, scanComponents, dcTables, acTables, restartInterval, entropy: buffer.subarray(entropyStart, entropyEnd) };
}

function jpegDcHash(buffer: Buffer): ImageFingerprint | null {
  const info = readJpegSegments(buffer);
  if (!info) return null;
  const { width, height, components, scanComponents, dcTables, acTables, restartInterval, entropy } = info;
  if (width > 4096 || height > 4096 || width <= 0 || height <= 0) return null;
  const maxH = Math.max(...components.map((c) => c.h));
  const maxV = Math.max(...components.map((c) => c.v));
  const mcuW = maxH * 8;
  const mcuH = maxV * 8;
  const mcusX = Math.ceil(width / mcuW);
  const mcusY = Math.ceil(height / mcuH);
  const compById = new Map(components.map((c) => [c.id, c]));
  const scanByComp = new Map(scanComponents.map((c) => [c.id, c]));
  // 选第一个分量作为亮度（JFIF 约定 Y 为首分量）。
  const luma = scanComponents[0];
  const lumaComp = compById.get(luma.id);
  if (!lumaComp) return null;
  const yBlockCols = Math.ceil(width / 8);
  const yBlockRows = Math.ceil(height / 8);
  const cellSum = new Float64Array(64);
  const cellCount = new Uint32Array(64);

  let pos = 0;
  let bitBuf = 0;
  let bitCount = 0;
  const readBit = (): number => {
    if (bitCount === 0) {
      if (pos >= entropy.length) return 0;
      let b = entropy[pos++]!;
      if (b === 0xff && pos < entropy.length && entropy[pos] === 0x00) pos++;
      bitBuf = b;
      bitCount = 8;
    }
    bitCount--;
    return (bitBuf >> bitCount) & 1;
  };
  const readBits = (n: number): number => {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | readBit();
    return v;
  };
  const decodeHuff = (table: Map<number, number> | undefined): number => {
    if (!table) throw new Error('missing huffman table');
    let code = 0;
    for (let len = 1; len <= 16; len++) {
      code = (code << 1) | readBit();
      const sym = table.get((len << 16) | code);
      if (sym !== undefined) return sym;
    }
    throw new Error('bad huffman code');
  };
  const extend = (v: number, bits: number): number => (bits === 0 ? 0 : v < (1 << (bits - 1)) ? v - ((1 << bits) - 1) : v);

  const alignRestart = (expected: number): boolean => {
    // 丢弃当前字节剩余填充位，找到 RSTn 标记。
    bitCount = 0;
    while (pos + 1 < entropy.length) {
      if (entropy[pos] === 0xff) {
        const marker = entropy[pos + 1]!;
        if (marker === 0xd0 + expected) { pos += 2; return true; }
        if (marker >= 0xd0 && marker <= 0xd7) { pos += 2; continue; }
        if (marker === 0xff) { pos++; continue; }
      }
      pos++;
    }
    return false;
  };

  try {
    const prevDc = new Map<number, number>();
    const compDcSum = new Map<number, number>();
    const compDcCount = new Map<number, number>();
    let mcuIndex = 0;
    let rstIndex = 0;
    for (let my = 0; my < mcusY; my++) {
      for (let mx = 0; mx < mcusX; mx++) {
        if (restartInterval > 0 && mcuIndex > 0 && mcuIndex % restartInterval === 0) {
          if (!alignRestart(rstIndex)) return null;
          rstIndex = (rstIndex + 1) % 8;
          prevDc.clear();
        }
        for (const sc of scanComponents) {
          const comp = compById.get(sc.id)!;
          for (let vy = 0; vy < comp.v; vy++) {
            for (let hx = 0; hx < comp.h; hx++) {
              // 必须在每个块中完整遍历 Huffman 码流；亮度块额外累计 DC 供 8x8 aHash。
              const dcSym = decodeHuff(dcTables.get(sc.td));
              const diff = extend(readBits(dcSym), dcSym);
              const dc = (prevDc.get(sc.id) ?? 0) + diff;
              prevDc.set(sc.id, dc);
              let k = 1;
              while (k < 64) {
                const rs = decodeHuff(acTables.get(sc.ta));
                const r = rs >> 4;
                const s = rs & 0xf;
                if (s === 0) {
                  if (r === 15) { k += 16; continue; }
                  break;
                }
                k += r;
                readBits(s);
                k++;
              }
              compDcSum.set(sc.id, (compDcSum.get(sc.id) ?? 0) + dc);
              compDcCount.set(sc.id, (compDcCount.get(sc.id) ?? 0) + 1);
              if (sc.id === luma.id && lumaComp) {
                const blockCol = (mx * lumaComp.h + hx) % yBlockCols;
                const blockRow = (my * lumaComp.v + vy) % yBlockRows;
                const cx = Math.min(7, Math.floor((blockCol * 8) / yBlockCols));
                const cy = Math.min(7, Math.floor((blockRow * 8) / yBlockRows));
                const idx = cy * 8 + cx;
                cellSum[idx] += dc;
                cellCount[idx]++;
              }
            }
          }
        }
        mcuIndex++;
      }
    }
    const cells: number[] = [];
    for (let i = 0; i < 64; i++) cells.push(cellCount[i] ? cellSum[i]! / cellCount[i]! : 0);
    const avg = cells.reduce((a, b) => a + b, 0) / 64;
    let bits = '';
    for (let i = 0; i < 64; i++) bits += cells[i]! >= avg ? '1' : '0';
    const meanOf = (id: number): number | null => {
      const count = compDcCount.get(id) ?? 0;
      if (!count) return null;
      return Math.max(0, Math.min(255, (compDcSum.get(id) ?? 0) / count / 8 + 128));
    };
    const yMean = meanOf(luma.id) ?? 128;
    const cbMean = scanComponents[1] ? meanOf(scanComponents[1].id) : null;
    const crMean = scanComponents[2] ? meanOf(scanComponents[2].id) : null;
    let meanColor: [number, number, number] | undefined;
    if (cbMean !== null && crMean !== null) {
      const cb = cbMean - 128;
      const cr = crMean - 128;
      const r = Math.max(0, Math.min(255, yMean + 1.402 * cr));
      const g = Math.max(0, Math.min(255, yMean - 0.344136 * cb - 0.714136 * cr));
      const bl = Math.max(0, Math.min(255, yMean + 1.772 * cb));
      meanColor = [Math.round(r * 100) / 100, Math.round(g * 100) / 100, Math.round(bl * 100) / 100];
    }
    return {
      algorithm: 'ahash8',
      hash: BigInt(`0b${bits}`).toString(16).padStart(16, '0'),
      exact: false,
      meanLuma: Math.round(yMean * 100) / 100,
      ...(meanColor ? { meanColor } : {}),
    };
  } catch {
    return null;
  }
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
          let sumR = 0, sumG = 0, sumB = 0, sumLum = 0, samples = 0;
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
            if (y % 4 === 0) {
              for (let x = 0; x < width; x += 4) {
                const off = x * bpp;
                let r: number, g: number, bl: number;
                if (colorType === 0 || colorType === 4) { r = g = bl = cur[off]!; }
                else { r = cur[off]!; g = cur[off + 1]!; bl = cur[off + 2]!; }
                sumR += r; sumG += g; sumB += bl;
                sumLum += 0.299 * r + 0.587 * g + 0.114 * bl;
                samples++;
              }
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
          const n = Math.max(1, samples);
          return {
            algorithm: 'ahash8',
            hash: BigInt(`0b${bits}`).toString(16).padStart(16, '0'),
            exact: false,
            meanLuma: Math.round((sumLum / n) * 100) / 100,
            meanColor: [Math.round((sumR / n) * 100) / 100, Math.round((sumG / n) * 100) / 100, Math.round((sumB / n) * 100) / 100],
          };
        }
      }
    } catch {
      // 解压失败时安全退化到精确哈希，绝不因降频误丢新画面。
    }
  }
  if (buffer.length > 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
    const jpegHash = jpegDcHash(buffer);
    if (jpegHash) return jpegHash;
  }
  return { algorithm: 'sha256', hash: exactHash, exact: true };
}

export async function fingerprintFrameAsync(buffer: Buffer): Promise<ImageFingerprint> {
  const sync = fingerprintFrame(buffer);
  if (sync.algorithm === 'ahash8') return sync;
  try {
    const mod = await import('sharp');
    const sharp = mod.default;
    const resized = await sharp(buffer, { limitInputPixels: 4096 * 4096, failOn: 'none' })
      .rotate()
      .resize(8, 8, { fit: 'fill' })
      .flatten({ background: '#000000' })
      .raw()
      .toBuffer({ resolveWithObject: true });
    const { data, info } = resized;
    if (!info.width || !info.height || info.width !== 8 || info.height !== 8 || info.channels < 3) return sync;
    const cells: number[] = [];
    let sumLum = 0, sumR = 0, sumG = 0, sumB = 0;
    for (let i = 0; i < 64; i++) {
      const r = data[i * info.channels]!, g = data[i * info.channels + 1]!, b = data[i * info.channels + 2]!;
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      cells.push(lum); sumLum += lum; sumR += r; sumG += g; sumB += b;
    }
    const avg = cells.reduce((a, b) => a + b, 0) / 64;
    let bits = '';
    for (let i = 0; i < 64; i++) bits += (cells[i] ?? avg) >= avg ? '1' : '0';
    return {
      algorithm: 'ahash8',
      hash: BigInt(`0b${bits}`).toString(16).padStart(16, '0'),
      exact: false,
      meanLuma: Math.round((sumLum / 64) * 100) / 100,
      meanColor: [
        Math.round((sumR / 64) * 100) / 100,
        Math.round((sumG / 64) * 100) / 100,
        Math.round((sumB / 64) * 100) / 100,
      ],
    };
  } catch {
    return sync;
  }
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
  // 均匀色块/整体色变不会改变 aHash 位型（全 0/全 1），必须比较受限解码的均值特征。
  if (prev.meanLuma !== undefined && next.meanLuma !== undefined && Math.abs(prev.meanLuma - next.meanLuma) > 10) return false;
  if (prev.meanColor && next.meanColor) {
    const dr = prev.meanColor[0] - next.meanColor[0];
    const dg = prev.meanColor[1] - next.meanColor[1];
    const db = prev.meanColor[2] - next.meanColor[2];
    if (Math.sqrt(dr * dr + dg * dg + db * db) > 24) return false;
  }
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
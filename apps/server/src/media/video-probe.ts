/**
 * M15.5.1：受限本地媒体探测与抽帧。
 * - 固定参数数组，禁止 shell 拼接；
 * - 子进程最小环境变量（不传数据库/模型密钥），单并发/超时/输出大小上限；
 * - 仅访问服务端存储的本地文件，不访问网络；
 * - 抽帧默认 4–8 帧（硬上限 8），每帧记录时间戳/哈希，临时文件与子进程在取消/超时后清理。
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { getConfig } from '../config.js';
import { AppError } from '../lib/errors.js';

const execFileAsync = promisify(execFile);

export interface MediaProbeResult {
  container: string;
  durationMs: number;
  hasVideo: boolean;
  hasAudio: boolean;
  videoCodec: string | null;
  audioCodec: string | null;
  width: number | null;
  height: number | null;
  sizeBytes: number;
}

function mediaBin(name: 'ffprobe' | 'ffmpeg'): string {
  const env = name === 'ffprobe' ? process.env.FFPROBE_PATH : process.env.FFMPEG_PATH;
  if (env && existsSync(env)) return env;
  for (const candidate of [`/usr/bin/${name}`, `/usr/local/bin/${name}`]) {
    if (existsSync(candidate)) return candidate;
  }
  return name;
}

function minEnv(): NodeJS.ProcessEnv {
  if (process.platform === 'win32') {
    return {
      PATH: process.env.PATH ?? '',
      SystemRoot: process.env.SystemRoot ?? 'C:\\Windows',
      TEMP: process.env.TEMP ?? '',
    };
  }
  return { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: process.env.DATA_DIR || '/tmp', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8' };
}

let activeMediaProcesses = 0;
const MAX_CONCURRENT_MEDIA_PROCESSES = 2;

async function withMediaSlot<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  while (activeMediaProcesses >= MAX_CONCURRENT_MEDIA_PROCESSES) {
    if (signal?.aborted) throw new AppError('EXPIRED', '媒体处理已取消');
    await new Promise((r) => setTimeout(r, 50));
  }
  if (signal?.aborted) throw new AppError('EXPIRED', '媒体处理已取消');
  activeMediaProcesses += 1;
  try {
    return await fn();
  } finally {
    activeMediaProcesses = Math.max(0, activeMediaProcesses - 1);
  }
}

function runFixed(bin: string, args: string[], timeoutMs: number, signal?: AbortSignal): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      bin,
      args,
      { timeout: timeoutMs, maxBuffer: 2 * 1024 * 1024, env: minEnv(), windowsHide: true, encoding: 'utf8' },
      (err, stdout, stderr) => {
        signal?.removeEventListener('abort', onAbort);
        if (err) {
          const aborted = signal?.aborted || (err as { killed?: boolean }).killed;
          const code = (err as { code?: string }).code;
          if (code === 'ENOENT') {
            reject(new AppError('MEDIA_UNSUPPORTED', `未找到媒体工具 ${bin}（请确认运行环境已安装 ffmpeg）`, { retryable: false }));
            return;
          }
          reject(new AppError(aborted ? 'EXPIRED' : 'MEDIA_UNSUPPORTED', aborted ? '媒体处理已取消或超时' : '受限媒体探测失败', { retryable: false }));
          return;
        }
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      },
    );
    const onAbort = () => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

/** 受限 ffprobe：确认容器/轨道/时长，MP4 与 M4A 不凭 ftyp 品牌单独判定。 */
export async function probeVideoFile(filePath: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<MediaProbeResult> {
  const st = await stat(filePath).catch(() => null);
  if (!st || !st.isFile()) throw new AppError('MEDIA_NOT_FOUND', '媒体文件不存在');
  const args = [
    '-v', 'error',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    '-protocol_whitelist', 'file',
    '-i', filePath,
  ];
  return withMediaSlot(async () => {
    const { stdout } = await runFixed(mediaBin('ffprobe'), args, opts.timeoutMs ?? 10_000, opts.signal);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(stdout) as Record<string, unknown>;
    } catch {
      throw new AppError('MEDIA_UNSUPPORTED', '媒体探测输出无法解析');
    }
    const format = (parsed.format && typeof parsed.format === 'object' ? parsed.format : {}) as Record<string, unknown>;
    const streams = Array.isArray(parsed.streams) ? parsed.streams as Record<string, unknown>[] : [];
    const video = streams.find((s) => s.codec_type === 'video');
    const audio = streams.find((s) => s.codec_type === 'audio');
    const durationSec = Number(format.duration ?? video?.duration ?? 0);
    const container = String(format.format_name ?? '');
    if (!Number.isFinite(durationSec) || durationSec <= 0) {
      throw new AppError('MEDIA_UNSUPPORTED', '媒体时长无效');
    }
    const videoDuration = Number(video?.duration ?? durationSec);
    const durationMs = Math.round((Number.isFinite(videoDuration) && videoDuration > 0 ? Math.min(durationSec, videoDuration) : durationSec) * 1000);
    return {
      container,
      durationMs,
      hasVideo: Boolean(video),
      hasAudio: Boolean(audio),
      videoCodec: video ? String(video.codec_name ?? '') || null : null,
      audioCodec: audio ? String(audio.codec_name ?? '') || null : null,
      width: video && Number(video.width) > 0 ? Number(video.width) : null,
      height: video && Number(video.height) > 0 ? Number(video.height) : null,
      sizeBytes: st.size,
    };
  }, opts.signal);
}

export interface SampledFrame {
  timestampMs: number;
  mimeType: 'image/jpeg';
  sha256: string;
  bytes: number;
  buffer: Buffer;
}

export interface FrameSamplingResult {
  strategy: 'uniform_4_8' | 'scene_limited_uniform';
  requestedFrames: number;
  actualFrames: SampledFrame[];
  timestampsMs: number[];
  durationMs: number;
  limitations: string[];
}

/** 选取 4–8 个均匀时间点（避开开头/结尾黑帧），可选场景变化候选仅作补充，仍受硬上限约束。 */
export function chooseFrameTimestamps(durationMs: number, maxFrames = 6): number[] {
  const count = Math.max(4, Math.min(8, Math.floor(maxFrames || 6)));
  if (durationMs <= 0) return [];
  const effective = Math.max(1, Math.min(count, Math.floor(durationMs / 200) || count));
  if (effective <= 1) return [Math.floor(durationMs / 2)];
  const out: number[] = [];
  for (let i = 0; i < effective; i++) {
    const ratio = 0.05 + (0.9 * i) / (effective - 1);
    out.push(Math.max(0, Math.min(durationMs - 1, Math.round(durationMs * ratio))));
  }
  return Array.from(new Set(out));
}

/** 受限 ffmpeg 抽帧：每帧独立进程、单线程、固定滤镜与超时；无论成功失败都清理临时目录。 */
export async function sampleVideoFrames(
  filePath: string,
  opts: { durationMs?: number; timestampsMs?: number[]; maxFrames?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<FrameSamplingResult> {
  const probe = opts.durationMs ? null : await probeVideoFile(filePath, { signal: opts.signal });
  const durationMs = Math.max(0, Math.floor(opts.durationMs ?? probe?.durationMs ?? 0));
  if (durationMs <= 0) throw new AppError('MEDIA_UNSUPPORTED', '无法确认视频时长');
  if (probe && !probe.hasVideo) throw new AppError('MEDIA_UNSUPPORTED', '媒体不包含视频轨道');
  const maxFrames = Math.max(4, Math.min(8, Math.floor(opts.maxFrames ?? 6)));
  const timestamps = opts.timestampsMs
    ? opts.timestampsMs.filter(t=>Number.isSafeInteger(t) && t>=0 && t<durationMs).slice(0,8)
    : chooseFrameTimestamps(durationMs, maxFrames);
  const root = join(getConfig().DATA_DIR, 'tmp');
  await mkdir(root, { recursive: true });
  const workdir = await mkdtemp(join(root, 'video-frames-'));
  const frames: SampledFrame[] = [];
  const limitations: string[] = [];
  try {
    for (let i = 0; i < timestamps.length; i++) {
      if (opts.signal?.aborted) throw new AppError('EXPIRED', '抽帧已取消');
      const ts = timestamps[i]!;
      const outPath = join(workdir, `frame-${String(i).padStart(2, '0')}.jpg`);
      const args = [
        '-nostdin', '-hide_banner', '-loglevel', 'error',
        '-threads', '1', '-filter_threads', '1',
        '-protocol_whitelist', 'file',
        '-ss', (ts / 1000).toFixed(3),
        '-i', filePath,
        '-frames:v', '1',
        '-vf', "scale='min(640,iw)':-2",
        '-q:v', '4',
        '-f', 'image2', '-y', outPath,
      ];
      try {
        await withMediaSlot(() => runFixed(mediaBin('ffmpeg'), args, opts.timeoutMs ?? 15_000, opts.signal), opts.signal);
        const buf = await readFile(outPath);
        if (!buf.length || buf.length > 2 * 1024 * 1024) {
          limitations.push(`frame_${ts}ms_size_out_of_limit`);
          continue;
        }
        if (!(buf[0] === 0xff && buf[1] === 0xd8)) {
          limitations.push(`frame_${ts}ms_invalid_jpeg`);
          continue;
        }
        frames.push({
          timestampMs: ts,
          mimeType: 'image/jpeg',
          sha256: createHash('sha256').update(buf).digest('hex'),
          bytes: buf.length,
          buffer: buf,
        });
      } catch (err) {
        if (err instanceof AppError && err.code === 'EXPIRED') throw err;
        limitations.push(`frame_${ts}ms_extract_failed`);
      }
    }
    if (!frames.length) throw new AppError('MEDIA_UNSUPPORTED', '未能从视频中抽取任何有效帧');
    return {
      strategy: 'uniform_4_8',
      requestedFrames: timestamps.length,
      actualFrames: frames,
      timestampsMs: frames.map((f) => f.timestampMs),
      durationMs,
      limitations,
    };
  } finally {
    await rm(workdir, { recursive: true, force: true }).catch(() => undefined);
  }
}
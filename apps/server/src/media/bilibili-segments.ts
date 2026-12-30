import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { getConfig } from '../config.js';
import { sampleVideoFrames } from './video-probe.js';

export interface Segment { start: number; end: number; timestampMs: number }
type Range = {start: number; end: number};
export class SegmentError extends Error {}

function range(value: unknown): Range {
  const m = /^(\d+)-(\d+)$/.exec(String(value));
  if (!m || +m[1]! > +m[2]! || +m[2]! >= 1024 * 1024) throw new SegmentError('MEDIA_INDEX_INVALID');
  return {start: Number(m[1]), end: Number(m[2])};
}

// ISO BMFF SegmentIndexBox. Only flat, independently addressable media fragments.
export function parseSidx(data: Buffer, offset: number): Segment[] {
  const invalid = () => { throw new SegmentError('MEDIA_INDEX_INVALID'); };
  if (data.length < 32 || data.readUInt32BE(0) !== data.length || data.toString('ascii',4,8) !== 'sidx') invalid();
  const version = data[8], scale = data.readUInt32BE(16);
  if (!scale || (version !== 0 && version !== 1) || (version === 1 && data.length < 40)) invalid();
  let cursor = 20;
  function number() {
    const n = version ? Number(data.readBigUInt64BE(cursor)) : data.readUInt32BE(cursor);
    cursor += version ? 8 : 4;
    if (!Number.isSafeInteger(n)) invalid();
    return n;
  }
  let time = number();
  let start = offset + data.length + number();
  const count = data.readUInt16BE(cursor + 2);
  cursor += 4;
  if (!count || count > 16384 || data.length !== cursor + count * 12) invalid();
  const segments: Segment[] = [];
  for (let i=0; i<count; i++, cursor+=12) {
    const size = data.readUInt32BE(cursor), duration = data.readUInt32BE(cursor+4);
    const end = start + size - 1;
    const timestampMs = Math.round(time * 1000 / scale);
    if (!size || size > 0x7fffffff || !duration || !Number.isSafeInteger(end) || timestampMs > 2147483647) invalid();
    segments.push({ start, end, timestampMs });
    time += duration;
    start = end + 1;
  }
  return segments;
}

export function chooseSegments(all: Segment[], requested: number, budget: number) {
  const count = Math.min(all.length, Math.max(1, Math.min(8, Math.floor(requested))));
  for (let n=count; n>0; n--) {
    const selected = Array.from({length:n}, (_,i) => all[Math.floor((i+0.5)*all.length/n)]!);
    if (selected.reduce((sum,seg)=>sum + seg.end - seg.start + 1,0) <= budget) return selected;
  }
  throw new SegmentError('MEDIA_TOO_LARGE');
}

export async function prepareDash(video: Record<string,unknown>, opts:{
  request:(start:number,end:number)=>Promise<Response>;
  charge:(bytes:number)=>Promise<void>;
  maxBytes:number; maxFrames:number; durationMs:number; signal?:AbortSignal;
}) {
  const base = (video.SegmentBase ?? video.segment_base) as Record<string,unknown> | undefined;
  const init = range(base?.Initialization ?? base?.initialization);
  const index = range(base?.indexRange ?? base?.index_range);
  if (init.start !== 0 || init.end >= index.start) throw new SegmentError('MEDIA_INDEX_INVALID');
  let left = opts.maxBytes;
  let total = 0;
  const read = async ({start,end}: Range) => {
    const size = end-start+1;
    if (size > left || size > 16*1024*1024) throw new SegmentError('MEDIA_TOO_LARGE');
    const response = await opts.request(start,end);
    const match = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(response.headers.get('content-range') ?? '');
    if (response.status !== 206 || !match || Number(match[1]) !== start || Number(match[2]) !== end ||
        Number(match[3]) <= end || (total && Number(match[3]) !== total)) {
      await response.body?.cancel().catch(()=>undefined);
      throw new SegmentError('MEDIA_RANGE_UNSUPPORTED');
    }
    total = Number(match[3]);
    const bytes = Buffer.from(await response.arrayBuffer());
    if (bytes.length !== size) throw new SegmentError('MEDIA_RANGE_INVALID');
    left -= size;
    await opts.charge(size);
    return bytes;
  };
  const head = await read(init);
  const all = parseSidx(await read(index),index.start);
  if (head.toString('ascii',4,8) !== 'ftyp' || !head.includes('moov') ||
      all.at(-1)!.end >= total || all.at(-1)!.timestampMs >= opts.durationMs + 1000) throw new SegmentError('MEDIA_INDEX_INVALID');
  const plan = chooseSegments(all,opts.maxFrames,left);
  return {
    plan,
    async frame(timestampMs:number) {
      const segment = plan.find(s=>s.timestampMs === timestampMs);
      if (!segment) throw new SegmentError('MEDIA_INDEX_INVALID');
      const bytes = await read(segment);
      if (!bytes.includes('moof') || !bytes.includes('mdat')) throw new SegmentError('MEDIA_SEGMENT_INVALID');
      const tmp = join(getConfig().DATA_DIR,'tmp');
      await mkdir(tmp,{recursive:true});
      const dir = await mkdtemp(join(tmp,'bili-'));
      try {
        const path = join(dir,'sample.mp4');
        await writeFile(path,Buffer.concat([head,bytes]),{mode:0o600});
        const result = await sampleVideoFrames(path,{durationMs:opts.durationMs,timestampsMs:[0],signal:opts.signal});
        return {...result.actualFrames[0]!,timestampMs};
      } finally {
        await rm(dir,{recursive:true,force:true});
      }
    },
  };
}

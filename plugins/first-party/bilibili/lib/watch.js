// B2：去重、选片与观看进度（毫秒半开区间，取并集后计算覆盖率）。
export function normalizeRanges(ranges) {
  const sorted = ranges
    .filter((r) => Array.isArray(r) && r.length === 2 && Number.isFinite(r[0]) && Number.isFinite(r[1]) && r[1] > r[0])
    .map(([s, e]) => [Math.max(0, Number(s)), Math.max(0, Number(e))])
    .sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const [s, e] of sorted) {
    const last = out[out.length - 1];
    if (last && s <= last[1]) last[1] = Math.max(last[1], e);
    else out.push([s, e]);
  }
  return out;
}

export function coverageMs(ranges) {
  return normalizeRanges(ranges).reduce((sum, [s, e]) => sum + (e - s), 0);
}

export function selectNextVideoCandidates(candidates) {
  const seen = new Set();
  const selected = [];
  const skipped = [];
  for (const c of candidates) {
    const key = `${c.bvid ?? c.videoRef ?? ''}:${c.partRef ?? ''}:${c.sourceVersion ?? ''}`;
    if (c.paused || c.stoppedByUser) {
      skipped.push({ ...c, reason: 'stopped_or_paused' });
      continue;
    }
    if ((c.budgetRemainingMs !== undefined && c.budgetRemainingMs <= 0)) {
      skipped.push({ ...c, reason: 'budget' });
      continue;
    }
    if (seen.has(key)) {
      skipped.push({ ...c, reason: 'duplicate' });
      continue;
    }
    seen.add(key);
    selected.push({ ...c, reason: c.unresolvedQuestion ? 'unresolved_question' : 'new_source' });
  }
  return { selected, skipped };
}

export function nextResumeProgress(progress, observed) {
  const played = normalizeRanges([...(progress.playedRanges ?? []), ...(observed.playedRanges ?? [])]);
  const subtitles = normalizeRanges([...(progress.subtitleRanges ?? []), ...(observed.subtitleRanges ?? [])]);
  const frames = Array.from(new Set([...(progress.analyzedFrameMs ?? []), ...(observed.analyzedFrameMs ?? [])])).sort((a, b) => a - b);
  const durationMs = Number(observed.durationMs ?? progress.durationMs ?? 0);
  const resumeAtMs = Array.isArray(observed.playedRanges) && observed.playedRanges.length
    ? Math.min(durationMs || Infinity, Math.max(...observed.playedRanges.map((r) => r[1])))
    : progress.resumeAtMs ?? 0;
  const state = observed.paused ? 'paused' : observed.finished ? 'completed' : 'active';
  return {
    ...progress,
    ...(observed.videoRef ? { videoRef: observed.videoRef } : {}),
    ...(observed.partRef ? { partRef: observed.partRef } : {}),
    ...(observed.sourceVersion ? { sourceVersion: observed.sourceVersion } : {}),
    durationMs: Number.isFinite(durationMs) ? durationMs : progress.durationMs ?? 0,
    playedRanges: played,
    subtitleRanges: subtitles,
    analyzedFrameMs: frames,
    resumeAtMs: Number.isFinite(resumeAtMs) ? resumeAtMs : 0,
    state,
    reason: observed.reason ?? progress.reason ?? null,
    evidenceRefs: Array.from(new Set([...(progress.evidenceRefs ?? []), ...(observed.evidenceRefs ?? [])])),
  };
}

/** 仅播放结束事件或拖到片尾不能证明完整观看。 */
export function canClaimWatched(progress) {
  const duration = Number(progress.durationMs ?? 0);
  if (!duration) return { watched: false, reason: 'duration_unknown' };
  if (!progress.playedRanges?.length) return { watched: false, reason: 'no_video_evidence' };
  const covered = coverageMs(progress.playedRanges);
  return covered >= duration ? { watched: true, reason: null } : { watched: false, reason: 'not_fully_covered' };
}

/** 分段理解默认 30s、单段上限 60s；用真实区间计算采样窗口。 */
export function planSegmentWindows(durationMs, segmentMs = 30000) {
  const total = Math.max(0, Math.floor(Number(durationMs) || 0));
  const size = Math.min(60000, Math.max(1000, Math.floor(Number(segmentMs) || 30000)));
  const windows = [];
  for (let start = 0; start < total; start += size) {
    windows.push({ index: windows.length, startMs: start, endMs: Math.min(total, start + size) });
  }
  return windows;
}

/** 均匀采样 + 上限控制的抽帧时间点；字幕转折/场景热区可再补充（不伪造已抽帧）。 */
export function planFrameSamples(startMs, endMs, opts = {}) {
  const start = Math.max(0, Math.floor(Number(startMs) || 0));
  const end = Math.max(start, Math.floor(Number(endMs) || 0));
  const maxFrames = Math.min(12, Math.max(1, Math.floor(Number(opts.maxFrames) || 6)));
  if (end === start) return [start];
  const interval = Math.max(1000, Math.floor(Number(opts.intervalMs) || 5000));
  const times = [];
  for (let t = start; t < end && times.length < maxFrames; t += interval) times.push(t);
  if (times.length < maxFrames && times[times.length - 1] !== end) times.push(end);
  return [...new Set(times)].slice(0, maxFrames);
}

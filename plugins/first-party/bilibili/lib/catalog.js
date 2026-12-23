// B1：能力登记——分开保存实现、平台许可、授权对象和验证状态；未核实写入能力保持关闭。
export const BILIBILI_ACTIONS = [
  'video.discover', 'video.metadata', 'video.play', 'video.subtitles', 'video.frames', 'video.audio',
  'comment.list', 'comment.create', 'comment.reply', 'comment.notifications',
  'dm.receive', 'dm.reply', 'dm.initiate',
];

export const BILIBILI_CAPABILITIES = {
  'video.discover': { implemented: true, mode: 'authorized_import_or_platform', platformPermission: 'unverified_for_platform_api' },
  'video.metadata': { implemented: true, mode: 'authorized_import_or_platform', platformPermission: 'unverified_for_platform_api' },
  'video.play': { implemented: true, mode: 'authorized_source_only', platformPermission: 'unverified_for_platform_api' },
  'video.subtitles': { implemented: true, mode: 'authorized_source_only', platformPermission: 'unverified_for_platform_api' },
  'video.frames': { implemented: true, mode: 'authorized_source_only', platformPermission: 'unverified_for_platform_api' },
  'video.audio': { implemented: true, mode: 'authorized_source_only', platformPermission: 'unverified_for_platform_api' },
  'comment.list': { implemented: true, mode: 'authorized_or_import', platformPermission: 'unverified_for_platform_api' },
  'comment.create': { implemented: true, mode: 'draft_only', platformPermission: 'restricted_or_unverified_per_open_platform_rules' },
  'comment.reply': { implemented: true, mode: 'draft_only', platformPermission: 'restricted_or_unverified_per_open_platform_rules' },
  'comment.notifications': { implemented: true, mode: 'offline_events_or_draft', platformPermission: 'unverified_for_platform_api' },
  'dm.receive': { implemented: true, mode: 'offline_events_only', platformPermission: 'unverified_for_platform_api' },
  'dm.reply': { implemented: true, mode: 'draft_only', platformPermission: 'restricted_or_unverified_per_open_platform_rules' },
  'dm.initiate': { implemented: true, mode: 'draft_only', platformPermission: 'restricted_or_unverified_per_open_platform_rules' },
};

export function describeCapabilities() {
  return BILIBILI_ACTIONS.map((action) => ({
    action,
    ...BILIBILI_CAPABILITIES[action],
    verifiedOnRealPlatform: false,
    reason: '未核实目标账号获准使用平台流/字幕/评论/私信写入接口；本地批准不能替代平台许可。',
  }));
}

/** 解析 BV/av/可信 B站视频 URL；短链需宿主受控解析，此处只识别不自动访问。 */
export function parseVideoRef(input) {
  const raw = String(input ?? '').trim();
  if (!raw) return null;
  if (!raw.includes('://')) {
    const bv = /^(BV[0-9A-Za-z]{10})$/.exec(raw);
    if (bv) return { kind: 'bvid', value: bv[1] };
    const av = /^av(\d{1,15})$/i.exec(raw);
    if (av) return { kind: 'aid', value: av[1] };
    return null;
  }
  try {
    const u = new URL(raw);
    if (u.protocol !== 'https:') return null;
    if (u.hostname === 'b23.tv') return { kind: 'short', value: u.toString() };
    if (u.hostname === 'www.bilibili.com' || u.hostname === 'm.bilibili.com') {
      const m = /\/video\/(BV[0-9A-Za-z]{10})/.exec(u.pathname);
      if (m) return { kind: 'bvid', value: m[1] };
      const a = /\/video\/av(\d{1,15})/i.exec(u.pathname);
      if (a) return { kind: 'aid', value: a[1] };
    }
  } catch { /* ignore */ }
  return null;
}

/** P0 候选规则粗排：去重、兴趣权重、同主题上限、保留探索名额；不调用模型。 */
export function rankVideoCandidates(candidates, opts = {}) {
  const input = Array.isArray(candidates) ? candidates : [];
  const max = Math.min(20, Math.max(1, Number(opts.maxCandidates) || 6));
  const maxPerTopic = Math.max(1, Number(opts.maxPerTopic) || 2);
  const explorationRatio = Math.min(0.5, Math.max(0, Number(opts.explorationRatio ?? 0.2)));
  const terms = (Array.isArray(opts.interests) ? opts.interests : []).map((t) => String(t).trim().toLowerCase()).filter(Boolean);
  const seen = new Set();
  const deduped = input.filter((c) => {
    const key = `${c?.bvid ?? c?.aid ?? ''}:${c?.partRef ?? 'p1'}`;
    if (!key || seen.has(key)) return false;
    if (!c?.bvid && !c?.aid) return false;
    seen.add(key);
    return true;
  });
  const scored = deduped.map((c) => {
    const hay = `${c.title ?? ''} ${(c.tags ?? []).join(' ')} ${c.description ?? ''}`.toLowerCase();
    const score = terms.filter((t) => hay.includes(t)).length;
    const topic = (Array.isArray(c.tags) && c.tags[0]) || c.authorUid || c.bvid || c.aid || 'unknown';
    return { c, score, topic };
  }).sort((a, b) => b.score - a.score || String(b.c.publishedAt ?? '').localeCompare(String(a.c.publishedAt ?? '')));
  const out = [];
  const perTopic = new Map();
  const explorationTarget = Math.max(0, Math.floor(max * explorationRatio));
  for (const s of scored) {
    if (out.length >= max - explorationTarget) break;
    if (s.score <= 0) continue;
    if ((perTopic.get(s.topic) ?? 0) >= maxPerTopic) continue;
    out.push(s.c);
    perTopic.set(s.topic, (perTopic.get(s.topic) ?? 0) + 1);
  }
  for (const s of scored) {
    if (out.length >= max) break;
    if (s.score > 0 || out.includes(s.c)) continue;
    if ((perTopic.get(s.topic) ?? 0) >= maxPerTopic) continue;
    out.push(s.c);
    perTopic.set(s.topic, (perTopic.get(s.topic) ?? 0) + 1);
  }
  return out.slice(0, max);
}

// 上游 onebot-qzone 返回字段经过 feeds3 HTML 解析，命名存在历史别名。
// 本模块只做防御性抽取与摘要化，不补造不存在的 ID/时间，不保留原始 HTML。

const SUMMARY_LIMIT = 280;

function asString(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return '';
}

function decodeEntities(text) {
  return text
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#x27;/g, "'");
}

/** 从字符串或富文本数组/对象中提取纯文本。 */
export function toPlainText(value, depth = 0) {
  if (depth > 6) return '';
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') {
    return decodeEntities(value.replace(/<[^>]*>/g, ' ')).replace(/\s+/g, ' ').trim();
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map((v) => toPlainText(v, depth + 1)).filter(Boolean).join(' ');
  if (typeof value === 'object') {
    // OneBot 消息段 / 富文本常见字段
    if (typeof value.text === 'string') return toPlainText(value.text, depth + 1);
    if (typeof value.content === 'string') return toPlainText(value.content, depth + 1);
    if (value.data && typeof value.data === 'object') {
      const segText = value.data.text ?? value.data.content;
      if (typeof segText === 'string') return toPlainText(segText, depth + 1);
    }
    if (Array.isArray(value.content)) return toPlainText(value.content, depth + 1);
    if (Array.isArray(value.message)) return toPlainText(value.message, depth + 1);
  }
  return '';
}

function truncate(text, limit = SUMMARY_LIMIT) {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1)}…`;
}

function normalizeTime(value) {
  if (value === null || value === undefined || value === '') return null;
  let ms;
  if (typeof value === 'number' && Number.isFinite(value)) {
    ms = value < 1e12 ? value * 1000 : value;
  } else if (typeof value === 'string') {
    const n = Number(value);
    if (/^\d+$/.test(value.trim()) && Number.isFinite(n)) {
      ms = n < 1e12 ? n * 1000 : n;
    } else {
      const parsed = Date.parse(value);
      if (Number.isNaN(parsed)) return null;
      ms = parsed;
    }
  } else if (typeof value === 'object') {
    return normalizeTime(value.time ?? value.timestamp ?? value.created_time);
  } else {
    return null;
  }
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function pickFirst(obj, keys) {
  for (const key of keys) {
    const v = obj?.[key];
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return null;
}

function stableFallbackId(prefix, text, time) {
  const basis = `${prefix}:${time ?? ''}:${text.slice(0, 80)}`;
  let h = 5381;
  for (let i = 0; i < basis.length; i++) h = ((h << 5) + h + basis.charCodeAt(i)) >>> 0;
  return `${prefix}-h${h.toString(36)}`;
}

/** 规范化单条动态；无法获得稳定 ID 时生成内容哈希 ID（仅用于展示去重，不能用于写操作定位）。 */
export function normalizeFeed(raw) {
  const item = raw && typeof raw === 'object' ? raw : {};
  const text = truncate(toPlainText(
    item.content ?? item.summary ?? item.abstract ?? item.text ?? item.message
      ?? item.feed?.content ?? item.feed?.summary,
  ));
  const time = normalizeTime(item.created_time ?? item.createdTime ?? item.createTime ?? item.pubTime ?? item.time);
  const feedId = asString(pickFirst(item, ['tid', 'cellid', 'feedId', 'feed_id', 'id', 'topicId']))
    || stableFallbackId('feed', text, time);
  return {
    feedId,
    authorUin: (() => { const v = pickFirst(item, ['uin', 'user_id', 'userId', 'ownerUin', 'hostuin']); return v === null ? null : asString(v); })(),
    authorName: (() => { const v = pickFirst(item, ['nickname', 'nick', 'authorName', 'name']); return v === null ? null : asString(v); })(),
    summary: text,
    publishedAt: time,
  };
}

export function normalizeFeeds(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const feed = normalizeFeed(raw);
    if (!feed.feedId || seen.has(feed.feedId)) continue;
    seen.add(feed.feedId);
    out.push(feed);
  }
  return out;
}

export function normalizeComment(raw, postId) {
  const item = raw && typeof raw === 'object' ? raw : {};
  const text = truncate(toPlainText(item.content ?? item.text ?? item.message ?? item.commentContent), 500);
  const time = normalizeTime(item.created_time ?? item.createdTime ?? item.createTime ?? item.time);
  const commentId = asString(pickFirst(item, ['commentId', 'comment_id', 'tid', 'id', 'commentid']))
    || stableFallbackId(`c-${postId}`, text, time);
  const parentId = pickFirst(item, [
    'parentId', 'parent_id', 'parent_tid', 'parentTid',
    'reply_comment_id', 'replyCommentId', 'reply_tid', 'rootId',
  ]);
  return {
    commentId,
    authorUin: (() => { const v = pickFirst(item, ['uin', 'user_id', 'userId', 'comment_uin']); return v === null ? null : asString(v); })(),
    authorName: (() => { const v = pickFirst(item, ['nickname', 'nick', 'name']); return v === null ? null : asString(v); })(),
    summary: text,
    parentId: parentId === null ? null : asString(parentId),
    publishedAt: time,
  };
}

export function normalizeComments(list, postId) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const comment = normalizeComment(raw, postId);
    if (!comment.commentId || seen.has(comment.commentId)) continue;
    seen.add(comment.commentId);
    out.push(comment);
  }
  return out;
}

/** 从点赞列表判断当前账号是否已赞；无法判断时返回 unknown。 */
export function deriveLikeStatus(likePayload, selfUin) {
  if (!likePayload || typeof likePayload !== 'object') return { liked: null, reason: 'empty_payload' };
  const availability = String(likePayload.availability ?? 'unknown');
  const list = likePayload.likes ?? likePayload.list ?? likePayload.items;
  if (!Array.isArray(list)) {
    return { liked: null, reason: availability === 'not_embedded' ? 'not_embedded' : 'like_list_unavailable', availability };
  }
  if (!selfUin) {
    // 无自身 uin 时只能依据上游显式 liked 标记（当前版本通常没有）。
    const explicit = likePayload.liked ?? likePayload.isLiked ?? likePayload.current_user_liked;
    if (typeof explicit === 'boolean') return { liked: explicit, availability };
    return { liked: null, reason: 'missing_self_uin', availability };
  }
  const self = String(selfUin).replace(/^o/, '');
  const found = list.some((entry) => {
    if (entry === null || entry === undefined) return false;
    if (typeof entry === 'string' || typeof entry === 'number') return String(entry).replace(/^o/, '') === self;
    const uin = entry.uin ?? entry.user_id ?? entry.userId ?? entry.id;
    return uin !== undefined && uin !== null && String(uin).replace(/^o/, '') === self;
  });
  // 列表可能少于计数（feeds3 解析限制），availability=partial 时“未找到”不能证明未赞。
  if (!found && (availability === 'partial' || availability === 'not_embedded')) {
    return { liked: null, reason: `availability_${availability}`, availability };
  }
  return { liked: found, availability };
}

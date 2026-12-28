import { safeFetch } from '../lib/safe-http.js';
import { buildLocalNetworkPolicy } from '../policy/local-network.js';
import { AppError } from '../lib/errors.js';
import type { Data } from '../plugins/private-ledger.js';

// This is a dedicated QZone bridge, never the QQ chat OneBot endpoint.
export function spaceConfig(instanceId: string) {
  const token = process.env.PILGRIM_QZONE_TOKEN;
  if (
    !instanceId ||
    process.env.PILGRIM_QZONE_INSTANCE_ID !== instanceId ||
    !token ||
    !/^[\x21-\x7e]{16,512}$/.test(token)
  )
    return null;
  try {
    const u = new URL(process.env.PILGRIM_QZONE_ORIGIN ?? '');
    if (u.username || u.password || u.search || u.hash || u.pathname !== '/') return null;
    if (
      u.protocol !== 'https:' &&
      !(u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]', 'qzone-bridge'].includes(u.hostname))
    )
      return null;
    return { origin: u.origin, token, writes: process.env.PILGRIM_QZONE_WRITES === '1' };
  } catch {
    return null;
  }
}

export const qqId = /^[1-9]\d{4,14}$/;
export const itemId = /^[a-zA-Z0-9_-]{1,128}$/;
const record = (v: unknown): v is Data => !!v && typeof v === 'object' && !Array.isArray(v);
function id(v: unknown, re: RegExp) {
  if (typeof v !== 'string' && !Number.isSafeInteger(v)) return '';
  return re.test(String(v)) ? String(v) : '';
}
const label = (v: unknown, n: number) =>
  typeof v === 'string'
    ? v.replace(/[\u0000-\u0008\u000b-\u001f\u202a-\u202e\u2066-\u2069]/g, '').slice(0, n)
    : '';
const unavailable = () => AppError.validation('空间桥接不可用或回执异常，请检查地址、令牌和登录状态');
type Endpoint =
  | 'get_version_info'
  | 'check_cookie'
  | 'get_emotion_list'
  | 'get_comment_list'
  | 'pilgrim_capabilities'
  | 'pilgrim_write';
export class SpaceBridge {
  constructor(
    private readonly cfg: NonNullable<ReturnType<typeof spaceConfig>>,
    readonly account: string,
    private readonly until = Date.now() + 18000,
  ) {}
  private async call(action: Endpoint, body: Data = {}): Promise<Data> {
    const ms = this.until - Date.now();
    if (ms <= 0) throw AppError.validation('空间请求已超时');
    const url = this.cfg.origin + '/' + action;
    try {
      const res = await safeFetch(url, {
        method: 'POST',
        allowAuthorization: true,
        localNetworkPolicy: buildLocalNetworkPolicy(url, { allowedPaths: ['/' + action] }),
        maxRedirects: 0,
        maxBytes: 2097152,
        timeoutMs: ms,
        signal: AbortSignal.timeout(ms),
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + this.cfg.token },
        body: JSON.stringify(body),
      });
      if (res.status !== 200) {
        await res.body?.cancel();
        throw unavailable();
      }
      const r: unknown = await res.json();
      if (!record(r) || r.status !== 'ok' || r.retcode !== 0 || !record(r.data)) throw unavailable();
      return r.data;
    } catch {
      throw unavailable();
    }
  }
  async verify() {
    const v = await this.call('get_version_info');
    if (v.app_name !== 'qzone-bridge' || v.protocol_version !== 'v11')
      throw AppError.validation('该地址不是 QQ 空间桥接，请勿填写聊天网关地址');
    const session = await this.call('check_cookie', { probe: true });
    if (
      !qqId.test(this.account) ||
      session.valid !== true ||
      session.expired !== false ||
      id(session.qq, qqId) !== this.account
    )
      throw AppError.validation('空间登录失效或登录账号与机器人 QQ 号不一致');
  }
  async posts(author: string, cursor = '') {
    const d = await this.call('get_emotion_list', {
      user_id: author,
      num: 20,
      max_pages: 1,
      include_image_data: false,
      ...(cursor ? { cursor } : {}),
    });
    if (!Array.isArray(d.msglist) || typeof d.has_more !== 'boolean' || d.msglist.length > 100)
      throw unavailable();
    const next = typeof d.next_cursor === 'string' ? d.next_cursor : '';
    if (d.has_more && (!next.trim() || next.length > 1024 || next === cursor))
      throw AppError.validation('空间分页位置缺失或异常，未声称已读完');
    const seen = new Set<string>();
    const items = [];
    for (const row of d.msglist) {
      if (!record(row) || id(row.uin, qqId) !== author) continue;
      const postId = id(row.tid, itemId);
      if (!postId || seen.has(postId)) continue;
      seen.add(postId);
      items.push({
        author,
        postId,
        nickname: label(row.nickname ?? row.name, 64),
        text: label(row.content, 2600),
        images: Array.isArray(row.pic) ? row.pic.length : 0,
        liked: typeof row.isLiked === 'boolean' ? row.isLiked : null,
      });
    }
    return { items, hasMore: d.has_more, next: d.has_more ? next : '' };
  }
  async comments(author: string, postId: string) {
    const d = await this.call('get_comment_list', { user_id: author, tid: postId, num: 50, pos: 0 });
    if (!Array.isArray(d.comments) || d.comments.length > 200) throw unavailable();
    const items = [];
    const seen = new Set<string>();
    for (const row of d.comments) {
      if (!record(row)) continue;
      const parentId = id(row.commentId ?? row.commentid, itemId),
        replyUin = id(row.uin, qqId);
      if (!parentId || !replyUin || seen.has(parentId)) continue;
      seen.add(parentId);
      items.push({
        parentId,
        replyUin,
        nickname: label(row.name ?? row.nickname, 64),
        text: label(row.content, 1000),
      });
    }
    return { items, partial: true, unavailable: d.availability === 'not_embedded' };
  }
  async preflight(action: string, args: Data) {
    if (!this.cfg.writes) throw AppError.forbidden();
    const caps = await this.call('pilgrim_capabilities');
    if (caps.protocol !== 'pilgrim.qzone.v1' || caps.account !== this.account || caps.singleAttempt !== true)
      throw unavailable();
    if (action === 'publish') {
      if (
        args.audience !== 'public' ||
        !record(caps.audienceGuarantees) ||
        caps.audienceGuarantees.public !== true
      )
        throw AppError.validation('无法保证指定可见范围，已阻止发布');
      return;
    }
    const author = String(args.author),
      tid = String(args.postId);
    const post = (await this.posts(author, String(args.cursor ?? ''))).items.find((x) => x.postId === tid);
    if (!post) throw AppError.validation('动态已变化，请重新读取目标动态');
    if (action === 'like' && post.liked !== false) throw AppError.validation('已经点赞或无法核实点赞状态');
    if (action === 'reply') {
      const comments = await this.comments(author, tid);
      if (!comments.items.some((c) => c.parentId === args.parentId && c.replyUin === args.replyUin))
        throw AppError.validation('回复对象与评论不匹配');
    }
    return post;
  }
  async submit(action: string, params: Data, operationId: string, digest: string) {
    if (!this.cfg.writes || !['publish', 'comment', 'reply', 'like'].includes(action))
      throw AppError.forbidden();
    const result = await this.call('pilgrim_write', {
      action,
      params,
      account: this.account,
      operationId,
      operationDigest: digest,
    });
    if (
      result.operationId !== operationId ||
      result.operationDigest !== digest ||
      result.account !== this.account ||
      result.action !== action ||
      result.accepted !== true
    )
      throw unavailable();
    if (
      action === 'publish' &&
      (!id(result.tid, itemId) ||
        result.audience !== 'public' ||
        !Array.isArray(params.message) ||
        result.imageCount !== params.message.length - 1)
    )
      throw unavailable();
    if (action !== 'publish' && (result.tid !== params.tid || result.author !== params.user_id))
      throw unavailable();
    if (action === 'like' && result.liked !== true) throw unavailable();
    if ((action === 'comment' || action === 'reply') && !id(result.commentId, itemId)) throw unavailable();
    return {
      postId: String(result.tid),
      ...(result.commentId ? { commentId: id(result.commentId, itemId) } : {}),
    };
  }
}

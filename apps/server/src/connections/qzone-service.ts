import { z } from 'zod';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { getConfig } from '../config.js';
import { query } from '../db/pool.js';
import { AppError } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { hashArguments, encryptSecret, decryptSecret } from '../lib/crypto.js';
import { assertMediaReadable } from '../media/multimodal-service.js';
import { resolveStoragePath } from '../media/media-service.js';
import {
  evaluatePluginPermission,
  reservePluginActionRate,
  finalizePluginActionRate,
} from '../plugins/permission-service.js';
import {
  claimBridge,
  assertLiveApproval,
  reserve,
  receipt,
  operationDigest,
  type Data,
  type Operation,
  type Owner,
  type Receipt,
} from '../plugins/private-ledger.js';
import { spaceConfig, qqId, itemId, SpaceBridge } from './qzone-http.js';

const page = { author: z.string().regex(qqId), cursor: z.string().min(1).max(2048).optional() };
const post = { ...page, postId: z.string().regex(itemId) };
const text = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .refine(
    (s) =>
      s === s.normalize('NFC') && !/[\u0000-\u0008\u000b-\u001f\u202a-\u202e\u2066-\u2069]|@\{|\[CQ:/i.test(s),
  );
const schemas = {
  read: z.object(page).strict(),
  read_comments: z.object(post).strict(),
  like: z.object(post).strict(),
  comment: z.object({ ...post, text }).strict(),
  reply: z
    .object({ ...post, text, parentId: z.string().regex(itemId), replyUin: z.string().regex(qqId) })
    .strict(),
  publish: z
    .object({ text, audience: z.literal('public'), mediaIds: z.array(z.string().uuid()).max(4).optional() })
    .strict(),
};
type Action = keyof typeof schemas;
export const livePrefix = 'live.qzone.';
export function parseLive(action: string, input: Data) {
  const key = action.slice(livePrefix.length) as Action;
  if (!action.startsWith(livePrefix) || !Object.hasOwn(schemas, key)) throw AppError.validation('未知空间操作');
  if (key === 'publish' && input.audience !== 'public')
    throw AppError.validation('当前桥接无法保证该可见范围，未发布');
  const parsed = schemas[key].safeParse(input);
  if (!parsed.success) throw AppError.validation('空间参数不完整或格式错误，请重新核对目标、正文和图片');
  return { key, args: parsed.data as Data, write: key !== 'read' && key !== 'read_comments' };
}
const blocked = () => AppError.forbidden('请检查 QQ 插件、伙伴绑定、空间授权与好友权限');
export async function spaceContext(o: Owner, key: Action, args: Data, approved: boolean) {
  const instanceId = process.env.PILGRIM_QZONE_INSTANCE_ID ?? '';
  const cfg = spaceConfig(instanceId);
  if (!cfg) throw blocked();
  const write = key !== 'read' && key !== 'read_comments';
  if (write && !cfg.writes) throw blocked();
  const row = (
    await query(
      `SELECT i.installation_id,i.version,i.config->>'selfId' AS account,p.checksum,b.id AS channel,
   (SELECT jsonb_agg(jsonb_build_array(s.id,s.version,s.mode) ORDER BY s.id) FROM plugin_social_policies s
     WHERE s.tenant_id=i.tenant_id AND s.plugin_instance_id=i.id AND (s.action='*' OR s.action LIKE 'qq.qzone.%')) AS policies,
   (SELECT jsonb_agg(jsonb_build_array(f.id,f.version,f.is_friend) ORDER BY f.id) FROM qq_friend_permissions f
     WHERE f.tenant_id=i.tenant_id AND f.plugin_instance_id=i.id AND f.external_user_id IN ($5,$6)) AS friends
   FROM plugin_instances i JOIN plugin_installations p ON p.tenant_id=i.tenant_id AND p.id=i.installation_id
   JOIN users u ON u.tenant_id=i.tenant_id AND u.id=$2 AND u.role='owner' AND u.disabled_at IS NULL
   JOIN agents a ON a.tenant_id=i.tenant_id AND a.id=$3 AND a.deleted_at IS NULL AND a.archived_at IS NULL
   JOIN channel_agent_bindings b ON b.tenant_id=i.tenant_id AND b.agent_id=a.id AND b.plugin_instance_id=i.id AND b.enabled
   WHERE i.tenant_id=$1 AND i.id=$4 AND i.enabled AND i.desired_enabled AND p.deleted_at IS NULL
     AND p.plugin_id='qq-onebot' AND p.trust_level='first_party' ORDER BY b.id LIMIT 1`,
      [o.tenantId, o.userId, o.agentId, instanceId, args.author ?? '', args.replyUin ?? ''],
    )
  ).rows[0];
  if (!row || !qqId.test(row.account)) throw blocked();
  const account = String(row.account);
  const target = String(args.author ?? account);
  async function permission(k: Action, ref: string) {
    const result = await evaluatePluginPermission({
      tenantId: o.tenantId,
      agentId: o.agentId,
      pluginInstanceId: instanceId,
      capabilityKey: 'qq.qzone.' + k,
      subjectType: k === 'publish' ? 'account' : 'friend',
      subjectRef: ref,
      context: {
        mode: 'interactive',
        isOwner: true,
        userId: o.userId,
        agentId: o.agentId,
        approvalConfirmed: approved && !k.startsWith('read'),
      },
    });
    if (!result.allowed && !(write && !approved && k === key && result.requiresApproval)) throw blocked();
  }
  if (key !== 'publish' && key !== 'read') await permission('read', target);
  if (key === 'reply') await permission('read_comments', target);
  await permission(key, target);
  if (key === 'reply' && args.replyUin !== target) await permission('reply', String(args.replyUin));
  const binding = hashArguments({
    row,
    instanceId,
    origin: cfg.origin,
    credential: hashArguments(cfg.token),
    writes: cfg.writes,
  });
  return { cfg, account, instanceId, installationId: String(row.installation_id), binding, target };
}
function pageScope(
  o: Owner,
  c: { account: string; instanceId: string; cfg: { origin: string } },
  author: string,
) {
  return JSON.stringify([
    'space1',
    o.tenantId,
    o.agentId,
    o.userId,
    c.instanceId,
    c.account,
    c.cfg.origin,
    author,
  ]);
}
function decodeCursor(scope: string, cursor: unknown) {
  if (!cursor) return '';
  if (typeof cursor !== 'string' || Buffer.from(cursor, 'base64').toString('base64') !== cursor)
    throw AppError.validation('翻页位置格式无效');
  try {
    const raw = JSON.parse(decryptSecret(getConfig().APP_MASTER_KEY, String(cursor), scope));
    if (raw.expires > Date.now() && typeof raw.next === 'string' && raw.next.length <= 1024)
      return raw.next as string;
  } catch {}
  throw AppError.validation('翻页位置已失效或不属于该好友');
}
async function images(o: Owner, args: Data) {
  const ids = (args.mediaIds ?? []) as string[];
  if (new Set(ids).size !== ids.length) throw AppError.validation('图片重复');
  const media = [];
  for (const id of ids) {
    await assertMediaReadable(o.tenantId, o.userId, id);
    const m = (
      await query(
        `SELECT storage_path,sha256,size_bytes FROM media_objects WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3
    AND id=$4 AND deleted_at IS NULL AND kind='image' AND mime IN ('image/jpeg','image/png') AND size_bytes BETWEEN 1 AND 4194304`,
        [o.tenantId, o.agentId, o.userId, id],
      )
    ).rows[0];
    if (!m) throw AppError.validation('图片无效、已过期或超过 4 MiB');
    const data = await readFile(resolveStoragePath(m.storage_path));
    if (data.length !== Number(m.size_bytes) || createHash('sha256').update(data).digest('hex') !== m.sha256)
      throw blocked();
    media.push({ sha256: m.sha256, base64: data.toString('base64') });
  }
  return media;
}
export async function invokeSpace(o: Owner, action: string, input: Data, requestKey: string) {
  const { key, args, write } = parseLive(action, input);
  if (!requestKey.trim() || requestKey.length > 180 || /^(api|chat):\s*$/.test(requestKey))
    throw AppError.validation('缺少操作编号');
  const c = await spaceContext(o, key, args, false);
  const scope = pageScope(o, c, c.target);
  const cursor = decodeCursor(scope, args.cursor);
  if (write) {
    const media = await images(o, args);
    const payload = {
      ...args,
      account: c.account,
      ...(media.length ? { imageHashes: media.map((x) => x.sha256) } : {}),
    };
    const r = await reserve(
      o,
      { action, binding: c.binding, instanceId: c.instanceId, installationId: c.installationId },
      payload,
      requestKey,
    );
    return receipt(o, r.id);
  }
  const bridge = new SpaceBridge(c.cfg, c.account);
  await bridge.verify();
  if ((await spaceContext(o, key, args, false)).binding !== c.binding) throw blocked();
  let data: Data;
  if (key === 'read') {
    const { items, next, hasMore } = await bridge.posts(c.target, cursor);
    const nextCursor = next
      ? encryptSecret(getConfig().APP_MASTER_KEY, JSON.stringify({ next, expires: Date.now() + 900000 }), scope)
      : null;
    if (nextCursor && nextCursor.length > 2048) throw AppError.validation('翻页位置超长，未声称已读完');
    data = { items, hasMore, nextCursor };
  } else {
    if (!(await bridge.posts(c.target, cursor)).items.some((i) => i.postId === args.postId))
      throw AppError.validation('动态不在所选好友的这一页中');
    data = await bridge.comments(c.target, String(args.postId));
  }
  if ((await spaceContext(o, key, args, false)).binding !== c.binding) throw blocked();
  return {
    id: newId(),
    state: 'succeeded',
    result: {
      status: 'succeeded',
      errorCode: null,
      outputSummary: { account: c.account, externalData: true, ...data },
    },
  };
}

export async function dispatchSpace(op: Operation): Promise<Receipt> {
  const rateKey = 'qzone:' + op.id;
  let sent = false,
    rate = false;
  try {
    await assertLiveApproval(op);
    const { account, imageHashes, watchVersion, postExcerpt, postHash, ...raw } = op.args;
    const { key, args, write } = parseLive(op.action, raw);
    if (!write || operationDigest(op.action, op.args) !== op.digest) throw blocked();
    const c = await spaceContext(op, key, args, true);
    if (
      c.binding !== op.binding ||
      c.instanceId !== op.instanceId ||
      c.installationId !== op.installationId ||
      account !== c.account
    )
      throw blocked();
    const bridge = new SpaceBridge(c.cfg, c.account);
    const cursor = decodeCursor(pageScope(op, c, c.target), args.cursor);
    const media = await images(op, args);
    if (JSON.stringify(imageHashes ?? []) !== JSON.stringify(media.map((x) => x.sha256))) throw blocked();
    await bridge.verify();
    const post = await bridge.preflight(key, { ...args, cursor });
    if (watchVersion !== undefined && (!post || hashArguments(post) !== postHash || post.text.slice(0, 240) !== postExcerpt))
      throw blocked();
    const params =
      key === 'publish'
        ? {
            audience: 'public',
            message: [
              { type: 'text', data: { text: args.text } },
              ...media.map((m) => ({ type: 'image', data: { file: 'base64://' + m.base64 } })),
            ],
          }
        : {
            user_id: c.target,
            tid: args.postId,
            ...(key === 'like' ? {} : { content: args.text }),
            ...(key === 'reply' ? { reply_comment_id: args.parentId, reply_uin: args.replyUin } : {}),
          };
    const limit = await reservePluginActionRate({
      tenantId: op.tenantId,
      pluginInstanceId: op.instanceId,
      capabilityKey: 'qq.qzone.' + key,
      subjectType: key === 'publish' ? 'account' : 'friend',
      subjectRef: c.target,
      logicalOperationKey: rateKey,
    });
    if (!limit.allowed || limit.duplicate) throw blocked();
    rate = !!limit.reservationId;
    if ((await spaceContext(op, key, args, true)).binding !== op.binding) throw blocked();
    for (const id of (args.mediaIds ?? []) as string[]) await assertMediaReadable(op.tenantId, op.userId, id);
    if (watchVersion !== undefined) {
      const watch = await query(
        `SELECT 1 FROM qzone_watches w JOIN relationship_states r
          ON r.tenant_id=w.tenant_id AND r.agent_id=w.agent_id AND r.user_id=w.user_id AND r.status='active'
          WHERE w.tenant_id=$1 AND w.user_id=$2 AND w.agent_id=$3 AND w.instance_id=$4 AND w.author=$5
          AND w.mode=$6 AND w.version=$7 AND w.binding=$8 AND w.last_op=$9`,
        [op.tenantId,op.userId,op.agentId,op.instanceId,c.target,key,watchVersion,c.binding,op.id]);
      if (!watch.rowCount) throw blocked();
    }
    await claimBridge(op);
    sent = true;
    const output = await bridge.submit(key, params, op.id, op.digest);
    if (rate) await finalizePluginActionRate(op.tenantId, rateKey, 'consumed');
    return { status: 'succeeded', outputSummary: { account, ...output }, errorCode: null };
  } catch {
    if (rate)
      await finalizePluginActionRate(op.tenantId, rateKey, sent ? 'unknown_outcome' : 'released').catch(
        () => {},
      );
    return {
      status: sent ? 'unknown_external_outcome' : 'failed',
      errorCode: sent ? 'DISPATCH_UNCERTAIN' : 'SPACE_PREFLIGHT_FAILED',
      outputSummary: {},
    };
  }
}

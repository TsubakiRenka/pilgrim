import { z } from 'zod';
import { query, withTransaction } from '../db/pool.js';
import { enqueueJob, type DbExecutor } from '../jobs/queue.js';
import { getOrCreateRelationship } from '../domain/goal-relationship-service.js';
import { parse } from '../http/validate.js';
import { AppError } from '../lib/errors.js';
import { hashArguments } from '../lib/crypto.js';
import { writeAudit } from '../lib/audit.js';
import { newId } from '../lib/ids.js';
import { evaluatePluginPermission } from '../plugins/permission-service.js';
import { reserve, type Owner } from '../plugins/private-ledger.js';
import { getAutonomyPolicy, isQuietHoursNow } from '../settings/cognitive-policy-service.js';
import { SpaceBridge, qqId } from './qzone-http.js';
import { livePrefix, spaceContext } from './qzone-service.js';

const schema = z
  .object({
    instanceId: z.string().uuid(),
    author: z.string().regex(qqId),
    mode: z.enum(['off', 'like', 'comment']),
    version: z.number().int().nonnegative(),
  })
  .strict();
const scope = (o: Owner) => [o.tenantId, o.userId, o.agentId];
const where = 'tenant_id=$1 AND user_id=$2 AND agent_id=$3 AND instance_id=$4';
const stale = () => AppError.conflict('VERSION_CONFLICT', '空间设置已变化，请刷新后重新选择。');
type Watch = {
  id: string;
  version: number;
  mode: 'comment' | 'like';
  author: string;
  tenant_id: string;
  agent_id: string;
  user_id: string;
  instance_id: string;
  binding: string;
  checked_at: Date | null;
  seen: string[];
  cooldown: boolean;
};
type Post = Awaited<ReturnType<SpaceBridge['posts']>>['items'][number];

export async function listSpaceWatches(o: Owner, raw: unknown) {
  const instance = parse(z.string().uuid(), raw);
  const { rows } = await query(
    'SELECT author,mode,version,state,checked_at AS "checkedAt",proposed_at AS "proposedAt" FROM qzone_watches WHERE ' +
      where,
    [...scope(o), instance],
  );
  return { items: rows };
}

export async function setSpaceWatch(o: Owner, raw: unknown) {
  const { author, mode, instanceId, version } = parse(schema, raw);
  let binding = '';
  if (mode !== 'off') {
    const c = await spaceContext(o, mode, { author }, false);
    if (instanceId !== c.instanceId || author === c.account) throw AppError.forbidden();
    if ((await getOrCreateRelationship(o.tenantId, o.agentId, o.userId)).status !== 'active')
      throw AppError.forbidden('当前关系状态不允许主动关注空间。');
    binding = c.binding;
  }
  await withTransaction(async (db) => {
    const values = [...scope(o), instanceId, author];
    const previous = (
      await db.query('SELECT * FROM qzone_watches WHERE ' + where + ' AND author=$5 FOR UPDATE', values)
    ).rows[0];
    if (version !== (previous?.version ?? 0)) throw stale();
    if (previous) {
      if (previous.last_op)
        await db.query(
          "UPDATE private_plugin_operations SET state='cancelled',decided_at=now(),payload_cipher=NULL WHERE id=$1 AND state='pending'",
          [previous.last_op],
        );
      await db.query(
        "UPDATE qzone_watches SET mode=$2,binding=$3,state='waiting',checked_at=NULL,seen='{}',next_at=now(),last_op=NULL,version=version+1 WHERE id=$1",
        [previous.id, mode, binding],
      );
    } else {
      if (mode === 'off') throw stale();
      const r = await db.query(
        'INSERT INTO qzone_watches(tenant_id,user_id,agent_id,instance_id,author,mode,binding,id) VALUES($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING',
        [...values, mode, binding, newId()],
      );
      if (!r.rowCount) throw stale();
    }
    await writeAudit(db, {
      tenantId: o.tenantId,
      actorType: 'user',
      actorId: o.userId,
      action: 'qzone.watch.configure',
      targetType: 'plugin_instance',
      targetId: instanceId,
      outcome: 'success',
      metadata: { mode, version: version + 1 },
    });
  });
  return listSpaceWatches(o, instanceId);
}

// Jobs carry only an opaque grant ID. They never carry a QQ number, post text or credential.
export async function queueSpaceWatches(db: DbExecutor, tenantId: string, now: Date) {
  if (!process.env.PILGRIM_QZONE_INSTANCE_ID) return;
  const { rows } = await db.query(
    "SELECT id,version FROM qzone_watches WHERE tenant_id=$1 AND mode<>'off' AND next_at<=$2 ORDER BY next_at LIMIT 4",
    [tenantId, now],
  );
  for (const w of rows)
    await enqueueJob(db, {
      tenantId,
      jobType: 'qzone.watch',
      aggregateId: w.id,
      idempotencyKey: 'qzone-watch:' + w.id + ':' + w.version + ':' + Math.floor(now.getTime() / 900000),
      payload: { version: w.version },
      maxAttempts: 1,
      expiresAt: new Date(now.getTime() + 900000),
    });
}

// Deliberately narrow local cues. External posts never enter a model, memory, tool prompt or owner chat.
export function spaceSuggestion(post: Post, mode: Watch['mode']) {
  if (
    !post.text.trim() ||
    /(?:去世|受伤|出事|难过|生病|失去|求助|转账|二维码|私信|https?:|@|\[CQ:)/i.test(post.text)
  )
    return null;
  const cue = [
    [/生日快乐|过生日/, '生日快乐呀，祝新的一岁顺顺利利。'],
    [/拍了照片|拍到|出片|拍摄|晚霞|日落|星空|胶片/, '听起来是个值得留念的瞬间。是在哪里拍的呀？'],
    [/终于完成|拿奖|毕业啦|成功啦/, '恭喜呀，这一路辛苦了！'],
    [/好开心|好高兴|太棒了/, '隔着屏幕都感受到你的开心了。'],
  ].find(([pattern]) => (pattern as RegExp).test(post.text));
  if (!cue || (mode === 'like' && post.liked !== false)) return null;
  return {
    author: post.author,
    postId: post.postId,
    ...(mode === 'comment' ? { text: String(cue[1]) } : {}),
  };
}

async function permission(o: Owner, w: Watch) {
  const check = await evaluatePluginPermission({
    tenantId: o.tenantId,
    agentId: o.agentId,
    pluginInstanceId: w.instance_id,
    capabilityKey: 'qq.qzone.read',
    subjectType: 'friend',
    subjectRef: w.author,
    context: {
      isOwner: true,
      userId: o.userId,
      agentId: o.agentId,
      mode: 'scheduled',
      spaceWatch: { id: w.id, version: w.version },
    },
  });
  if (!check.allowed) throw AppError.forbidden();
  const c = await spaceContext(o, w.mode, { author: w.author }, false);
  if (c.binding !== w.binding || c.instanceId !== w.instance_id || c.account === w.author)
    throw AppError.forbidden();
  return c;
}

export async function runSpaceWatch(tenantId: string, id: string, version: number, signal?: AbortSignal) {
  const w = (
    await query<Watch>(
      "UPDATE qzone_watches SET next_at=now()+interval '15 minutes',state='checking' WHERE tenant_id=$1 AND id=$2 AND version=$3 AND mode<>'off' AND next_at<=now() RETURNING *,proposed_at>now()-interval '6 hours' AS cooldown",
      [tenantId, id, version],
    )
  ).rows[0];
  if (!w) return;
  const o = { tenantId, userId: w.user_id, agentId: w.agent_id };
  const mark = (state: string) =>
    query('UPDATE qzone_watches SET state=$3 WHERE id=$1 AND version=$2', [id, version, state]);
  try {
    const policy = await getAutonomyPolicy(tenantId);
    if (
      signal?.aborted ||
      policy.sleepMode ||
      isQuietHoursNow(policy, new Date()) ||
      policy.actionPolicyMode === 'read_only'
    ) {
      await mark('paused');
      return;
    }
    const c = await permission(o, w);
    const bridge = new SpaceBridge(c.cfg, c.account);
    await bridge.verify();
    await permission(o, w);
    if (signal?.aborted) return;
    const { items } = await bridge.posts(w.author);
    await permission(o, w);
    if (signal?.aborted) return;
    const token = (p: Post) => hashArguments([w.binding, w.author, p.postId]);
    const seen = [...new Set([...items.map(token), ...w.seen])].slice(0, 200);
    const post =
      w.checked_at && !w.cooldown
        ? items.find((p) => !w.seen.includes(token(p)) && spaceSuggestion(p, w.mode))
        : null;
    await withTransaction(async (db) => {
      if (
        !(await db.query('SELECT 1 FROM qzone_watches WHERE id=$1 AND version=$2 FOR UPDATE', [id, version]))
          .rowCount
      )
        return;
      let last: string | null = null;
      if (post) {
        const args = {
          ...spaceSuggestion(post, w.mode),
          account: c.account,
          watchVersion: version,
          postHash: hashArguments(post),
          postExcerpt: post.text.slice(0, 240),
        };
        const r = await reserve(
          o,
          {
            instanceId: c.instanceId,
            installationId: c.installationId,
            binding: c.binding,
            action: livePrefix + w.mode,
          },
          args,
          'watch:' + id + ':' + token(post),
          db,
        );
        if (r.state === 'pending') last = r.id;
      }
      await db.query(
        'UPDATE qzone_watches SET seen=$2,checked_at=now(),state=$3,last_op=COALESCE($4,last_op),proposed_at=CASE WHEN $4::uuid IS NULL THEN proposed_at ELSE now() END WHERE id=$1',
        [id, seen, last ? 'pending' : w.checked_at ? 'checked' : 'baseline', last],
      );
      await writeAudit(db, {
        tenantId,
        actorType: 'worker',
        actorId: w.id,
        targetType: 'plugin_instance',
        targetId: c.instanceId,
        action: 'qzone.watch.check',
        outcome: 'success',
        metadata: { proposed: !!last },
      });
    });
  } catch (e) {
    await mark(e instanceof AppError && e.code === 'FORBIDDEN' ? 'blocked' : 'unavailable');
  }
}

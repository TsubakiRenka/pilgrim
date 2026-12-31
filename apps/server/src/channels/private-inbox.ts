import type { ChannelInputEnvelope } from '@pilgrim/contracts';
import { getConfig } from '../config.js';
import { query, withTransaction } from '../db/pool.js';
import { encryptSecret, decryptSecret, hashArguments } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { newId } from '../lib/ids.js';
import { assertCurrentJobActive } from '../jobs/job-execution-context.js';
import { enqueueJob } from '../jobs/queue.js';
import { evaluatePluginPermission } from '../plugins/permission-service.js';
import { deliverViaPluginInstance } from '../plugins/manager.js';
import type { Owner } from '../plugins/private-ledger.js';
import { modelTools, choices, planText, handleText } from '../mcp/router.js';
import { qqPeers } from './owner-peers.js';
import type { IngestResult } from './channel-service.js';

const place = (id: string) => ({ kind: 'input' as const, id });
async function grants(o: Owner, peerKey: string) {
  const tools = await choices(o, place(peerKey));
  return tools.length
    ? hashArguments(tools.map((t) => [t.service.id, t.service.version, t.tool.name]))
    : null;
}
type Envelope = {
  owner: Owner;
  peerKey: string;
  grant: string;
  expected: string;
  text: string;
  media: boolean;
};
const aad = (tenantId: string, key: string) => JSON.stringify(['private-input-v1', tenantId, key]);
const denied = () => new AppError('POLICY_DENIED', 'QQ 私聊绑定或授权已变化');
const ttl = 5 * 60_000;
export async function channelOffer(o: Owner, key: unknown, instance: string, conversation: string) {
  if (typeof key !== 'string') return;
  const peer = (await qqPeers(o)).find(
    (p) => p.instance === instance && p.key === key && 'private:' + p.peer === conversation,
  );
  if (!peer) return;
  const grant = await grants(o, key);
  if (!grant) return;
  try {
    await review({ owner: o, peerKey: key, grant });
  } catch {
    return;
  }
  return modelTools(o, place(key));
}
async function review(data: Pick<Envelope, 'owner' | 'peerKey' | 'grant'>) {
  assertCurrentJobActive();
  const { owner: o, peerKey } = data;
  if (!peerKey || (await grants(o, peerKey)) !== data.grant) throw denied();
  const peer = (await qqPeers(o)).find((p) => p.key === peerKey);
  if (!peer) throw denied();
  for (const capabilityKey of ['qq.private.receive', 'qq.private.reply']) {
    const result = await evaluatePluginPermission({
      tenantId: o.tenantId,
      agentId: o.agentId,
      pluginInstanceId: peer.instance,
      capabilityKey,
      subjectType: 'friend',
      subjectRef: peer.peer,
      context: {
        mode: 'interactive',
        isOwner: true,
        userId: o.userId,
        agentId: o.agentId,
        replyToInbound: capabilityKey.endsWith('.reply'),
      },
    });
    if (!result.allowed || result.requiresApproval) throw denied();
  }
  assertCurrentJobActive();
  return { peer };
}

// Called only by the verified first-party owner-private receive path, before
// canonical messages, observations, chat jobs, model routing or memory.
export async function ingestPrivateTool(
  o: Owner,
  instance: string,
  env: ChannelInputEnvelope,
  origin: { key?: string },
): Promise<IngestResult | undefined> {
  if (env.conversationType !== 'private' || env.channel !== 'qq') return;
  // A bare price or "取消" may stop matching after the first answer consumes the question.
  // Consult the inbox before allowing a delayed redelivery through to the chat model.
  const key = hashArguments([
    'workbench-qq-message-v1',
    o.tenantId,
    instance,
    env.rawMeta.selfId,
    env.externalUserId,
    env.externalMessageId,
  ]);
  const prior = await query('SELECT 1 FROM private_channel_inbox WHERE event_key=$1 AND tenant_id=$2', [
    key,
    o.tenantId,
  ]);
  if (prior.rowCount)
    return {
      accepted: false,
      duplicate: true,
      enqueued: false,
      messageId: '',
      conversationId: '',
      addressKind: 'owner_private_tool',
    };
  const peers = await qqPeers(o);
  const verified = peers.find((p) => p.instance === instance && p.peer === env.externalUserId);
  const command = verified ? await planText(o, place(verified.key), env.text) : undefined;
  const grant = command && verified ? await grants(o, verified.key) : null;
  const reject = (reasonCode: string): IngestResult => ({
    accepted: false,
    duplicate: false,
    enqueued: false,
    messageId: '',
    conversationId: '',
    reasonCode,
  });
  const meta = env.rawMeta;
  const bound = verified;
  if (!bound) return;
  if (
    env.externalConversationId !== 'private:' + bound.peer ||
    (env.externalThreadId && env.externalThreadId !== env.externalConversationId) ||
    meta.messageType !== 'private' ||
    meta.groupId != null ||
    meta.actorRef !== bound.peer ||
    meta.selfId !== bound.self ||
    meta.accountRef !== bound.self ||
    meta.sourceVersion !== 'onebot-v11' ||
    env.accountKey !== bound.account ||
    meta.subType !== 'friend' ||
    env.externalEventId !== 'onebot:' + env.externalMessageId
  )
    return command ? reject('PRIVATE_QQ_SCOPE_MISMATCH') : undefined;
  const age = Date.now() - Date.parse(env.receivedAt ?? '');
  if (!Number.isFinite(age) || age > ttl || age < -60000)
    return command ? reject('PRIVATE_QQ_EXPIRED') : undefined;
  const segments = meta.segments;
  const media =
    env.media.length > 0 ||
    !Array.isArray(segments) ||
    segments.some((s) => s?.kind !== 'text') ||
    segments
      .map((s) => s?.text)
      .join('')
      .trim() !== env.text.trim() ||
    /\[CQ:/i.test(env.text);
  if (!media) origin.key = bound.key;
  if (!command) return;
  if (!grant) return reject('MCP_NOT_GRANTED');
  const data: Envelope = {
    owner: o,
    peerKey: bound.key,
    grant,
    expected: hashArguments(command),
    text: env.text,
    media,
  };
  await review(data);
  const messageId = newId();
  const payload = encryptSecret(getConfig().APP_MASTER_KEY, JSON.stringify(data), aad(o.tenantId, key));
  const accepted = await withTransaction(async (db) => {
    await db.query(
      'UPDATE private_channel_inbox SET payload=NULL WHERE expires_at<=now() AND payload IS NOT NULL',
    );
    const inserted = await db.query(
      `INSERT INTO private_channel_inbox(event_key,tenant_id,payload,expires_at)
      VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      [key, o.tenantId, payload, new Date(Date.now() + ttl - Math.max(0, age))],
    );
    if (!inserted.rowCount) return false;
    return enqueueJob(db, {
      tenantId: o.tenantId,
      jobType: 'channel.private_tool',
      aggregateId: messageId,
      partitionKey: 'private-input:' + bound.key,
      priority: 10,
      idempotencyKey: 'private-input:' + key,
      payload: { key },
      maxAttempts: 1,
    });
  });
  return {
    accepted,
    duplicate: !accepted,
    enqueued: accepted,
    messageId: accepted ? messageId : '',
    conversationId: '',
    addressKind: 'owner_private_tool',
  };
}

export async function handlePrivateTool(tenantId: string, key: string) {
  const cipher = await withTransaction(async (db) => {
    const r = await db.query<{ payload: string; active: boolean }>(
      `SELECT payload,expires_at>now() AS active FROM private_channel_inbox
     WHERE tenant_id=$1 AND event_key=$2 AND payload IS NOT NULL FOR UPDATE`,
      [tenantId, key],
    );
    if (!r.rows[0]) return;
    await db.query('UPDATE private_channel_inbox SET payload=NULL WHERE tenant_id=$1 AND event_key=$2', [
      tenantId,
      key,
    ]);
    return r.rows[0].active ? r.rows[0].payload : undefined;
  });
  if (!cipher) return;
  const data: Envelope = JSON.parse(decryptSecret(getConfig().APP_MASTER_KEY, cipher, aad(tenantId, key)));
  if (data.owner.tenantId !== tenantId) throw denied();
  await review(data);
  let text: string;
  try {
    const p = place(data.peerKey);
    const guard = async () => {
      await review(data);
      const plan = await planText(data.owner, p, data.text);
      if (!plan || hashArguments(plan) !== data.expected) throw denied();
    };
    await guard();
    text =
      (await handleText(data.owner, p, 'qq:' + key, data.text, data.media, guard)) ?? '权限有变化，未执行。';
  } catch (e) {
    if (e instanceof AppError && e.code === 'POLICY_DENIED') throw e;
    text =
      e instanceof AppError &&
      ['VALIDATION_ERROR', 'VERSION_CONFLICT', 'IDEMPOTENCY_CONFLICT'].includes(e.code)
        ? e.message
        : '无法确认操作结果，请先核对。';
  }
  const { peer } = await review(data);
  // The existing per-friend caps count social_delivery_receipts. Do not store the receipt text.
  const conversation = 'private:' + peer.peer;
  const id = newId(),
    idempotencyKey = 'private-input:' + key;
  const claim = await query(
    `INSERT INTO social_delivery_receipts
    (id,tenant_id,plugin_instance_id,agent_id,idempotency_key,account_ref,external_conversation_id,status,attempts)
    VALUES ($1,$2,$3,$4,$5,$6,$7,'in_progress',1) ON CONFLICT DO NOTHING`,
    [id, tenantId, peer.instance, data.owner.agentId, idempotencyKey, peer.self, conversation],
  );
  if (!claim.rowCount) return;
  let status = 'unknown',
    external: string | null = null;
  try {
    assertCurrentJobActive();
    const receipt = await deliverViaPluginInstance(tenantId, peer.instance, {
      conversationType: 'private',
      externalConversationId: conversation,
      accountRef: peer.self,
      text,
      segments: [{ type: 'text', text }],
      idempotencyKey,
    });
    if (receipt.ok === true && receipt.externalMessageId) {
      status = 'sent';
      external = String(receipt.externalMessageId);
    } else if (receipt.ok === false && !receipt.unknownOutcome) status = 'failed';
  } catch {
    /* Treat a lost reply as ambiguous. Do not replay the original mutation. */
  }
  await query(
    'UPDATE social_delivery_receipts SET status=$2,external_message_id=$3,updated_at=now() WHERE id=$1',
    [id, status, external],
  );
  if (status !== 'sent') throw new Error('QQ 回执未送达，请先核对操作结果');
}

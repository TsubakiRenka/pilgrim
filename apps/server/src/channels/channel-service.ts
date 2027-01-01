import type pg from 'pg';
import { createHash } from 'node:crypto';
import {
  channelInputEnvelopeSchema,
  channelDeliveryResultSchema,
  normalizeAssistantOutput,
  type ChannelDeliveryResult,
} from '@pilgrim/contracts';
import { getPool, query, withTransaction } from '../db/pool.js';
import { newId, isUuid } from '../lib/ids.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { appendEvent } from '../events/outbox.js';
import { appendObservationCreatedEvent } from '../events/observation-events.js';
import { enqueueJob } from '../jobs/queue.js';
import { ensureCanonicalConversationInTx, recordAssistantMessage } from '../domain/chat-service.js';
import { buildConversationContext } from '../context/builder.js';
import { buildUnifiedConversationContext } from '../context/cognitive-context.js';
import { recordMemoryRecall } from '../domain/memory-decay-service.js';
import { completeChat } from '../capabilities/gateway.js';
import { parseActionProposals } from '../actions/gateway.js';
import {
  matchDeterministicSubjectToolIntent,
  invokeSubjectToolForConversation,
  buildSubjectToolPrompt,
} from '../domain/subject-tool-service.js';
import { registerConversationTurn, completeConversationTurn } from '../domain/conversation-turn-service.js';
import { attachDecisionToContextPackage } from '../domain/cognitive-orchestrator.js';
import {
  planCognitiveRun,
  beginCognitiveTrace,
  finishCognitiveTrace,
  runPlannedInternalSteps,
  runStandaloneCognitiveStep,
  traceStepFromResult,
} from '../domain/cognitive-runtime.js';
import {
  coordinateOwnerInteractionStart,
  coordinateOwnerInteractionFinish,
} from '../domain/owner-interaction-coordinator.js';
import { assertCurrentJobActive, currentJobContext } from '../jobs/job-execution-context.js';
import { deliverViaPluginInstance } from '../plugins/manager.js';
import { preflightQqGroupSend, ingestQqGroupEnvelope } from '../domain/qq-group-service.js';
import { ingestPrivateTool,channelOffer } from './private-inbox.js';
import { ingestQqThirdPartyPrivateEvent } from '../domain/qq-friend-service.js';
import { evaluatePluginPermission } from '../plugins/permission-service.js';

interface PluginInstanceLite {
  id: string;
  instance_key: string;
  enabled: boolean;
  platform_binding: Record<string, unknown>;
}

async function getInstanceLite(tenantId: string, pluginInstanceId: string): Promise<PluginInstanceLite> {
  const { rows } = await query<PluginInstanceLite>(
    `SELECT id, instance_key, enabled, platform_binding
     FROM plugin_instances WHERE id=$1 AND tenant_id=$2`,
    [pluginInstanceId, tenantId],
  );
  if (!rows[0]) throw new AppError('PLUGIN_NOT_FOUND', '渠道插件实例不存在');
  return rows[0];
}

async function resolveQqPrivatePeer(tenantId: string, pluginInstanceId: string, userId: string, externalConversationId: string): Promise<string> {
  if (externalConversationId.startsWith('private:')) return externalConversationId.slice('private:'.length);
  // 历史/夹具会话可能使用非 private:<id> 形式；以该用户当前绑定的 QQ 身份为准，避免把会话键误当 QQ 号。
  const bound = await query<{ external_user_id: string }>(
    `SELECT external_user_id FROM channel_identity_bindings
     WHERE tenant_id=$1 AND plugin_instance_id=$2 AND user_id=$3
     ORDER BY created_at DESC LIMIT 1`,
    [tenantId, pluginInstanceId, userId],
  );
  return bound.rows[0]?.external_user_id ?? externalConversationId;
}

async function resolveChannelBinding(
  tenantId: string,
  pluginInstanceId: string,
  channel: string,
  instanceKey: string,
): Promise<{ bindingId: string; agentId: string; channelKey: string; pluginInstanceId: string }> {
  const candidates = [`${channel}:${instanceKey}`, channel];
  const { rows } = await query<{
    id: string;
    agent_id: string;
    channel_key: string;
    plugin_instance_id: string | null;
    enabled: boolean;
  }>(
    `SELECT id, agent_id, channel_key, plugin_instance_id, enabled
     FROM channel_agent_bindings
     WHERE tenant_id=$1 AND enabled=true
       AND (plugin_instance_id=$2 OR (plugin_instance_id IS NULL AND channel_key = ANY($3::text[])))
     ORDER BY (plugin_instance_id=$2) DESC NULLS LAST
     LIMIT 1`,
    [tenantId, pluginInstanceId, candidates],
  );
  const binding = rows[0];
  if (!binding) throw new AppError('CHANNEL_NOT_FOUND', '该渠道尚未绑定伙伴（channel_agent_bindings）');
  // 旧绑定没有 plugin_instance_id 时补全，确保投递路由明确到实例。
  if (!binding.plugin_instance_id) {
    await query(
      `UPDATE channel_agent_bindings SET plugin_instance_id=$3, updated_at=now() WHERE id=$1 AND tenant_id=$2 AND plugin_instance_id IS NULL`,
      [binding.id, tenantId, pluginInstanceId],
    );
  }
  return { bindingId: binding.id, agentId: binding.agent_id, channelKey: binding.channel_key, pluginInstanceId };
}

export interface IngestResult {
  accepted: boolean;
  duplicate: boolean;
  messageId: string;
  conversationId: string;
  enqueued?: boolean;
  thirdParty?: boolean;
  addressKind?: string;
  reasonCode?: string;
}

/** 宿主 RPC ingest 入口：只接受受信任 input_channel 信封，写入 canonical 会话并排队回复。 */
export async function ingestChannelEnvelope(
  tenantId: string,
  pluginInstanceId: string,
  manifest: { id: string; kind: string; provides?: Record<string, unknown> },
  rawParams: unknown,
): Promise<IngestResult> {
  if (manifest.kind !== 'input_channel') {
    throw new AppError('POLICY_DENIED', '只有 input_channel 插件可以提交渠道消息');
  }
  const env = channelInputEnvelopeSchema.parse(rawParams);
  const channel = String(manifest.provides?.channel ?? env.channel);
  if (env.channel !== channel) throw AppError.validation('信封 channel 与插件声明不一致');
  const inst = await getInstanceLite(tenantId, pluginInstanceId);
  if (!inst.enabled) throw new AppError('CHANNEL_NOT_FOUND', '渠道插件实例已停用');
  const binding = await resolveChannelBinding(tenantId, pluginInstanceId, channel, inst.instance_key);

  const isGroup = env.conversationType === 'group';
  const visibilityScope = isGroup ? 'group' : 'private';
  const groupId = isGroup ? env.externalConversationId : null;
  const threadId = env.externalThreadId || env.externalConversationId;
  const accountRef = env.accountKey ?? inst.instance_key;

  // Q2：QQ 群消息统一进入社交隔离流水线（先授权/去重/指向分类），不得直接 canonical 落库或排队旧 channel.reply。
  // 主人绑定群也只是已验证发言人，不代表群消息可以进入主人私域主对话。
  if (channel === 'qq' && isGroup) {
    const identityRow = await query<{ user_id: string }>(
      `SELECT user_id FROM channel_identity_bindings
       WHERE tenant_id=$1 AND plugin_instance_id=$2 AND external_user_id=$3`,
      [tenantId, pluginInstanceId, env.externalUserId],
    );
    const groupRes = await ingestQqGroupEnvelope(
      tenantId,
      pluginInstanceId,
      binding.agentId,
      {
        channel: 'qq',
        accountKey: accountRef,
        externalEventId: env.externalEventId,
        externalMessageId: env.externalMessageId,
        externalConversationId: env.externalConversationId,
        conversationType: 'group',
        externalUserId: env.externalUserId,
        externalThreadId: threadId,
        text: env.text,
        rawMeta: env.rawMeta,
        receivedAt: env.receivedAt,
      },
      { boundUserId: identityRow.rows[0]?.user_id ?? null, instanceKey: inst.instance_key },
    );
    return {
      accepted: groupRes.accepted,
      duplicate: groupRes.duplicate,
      messageId: groupRes.eventId,
      conversationId: '',
      enqueued: groupRes.enqueued,
      thirdParty: groupRes.thirdParty,
      addressKind: groupRes.addressKind,
      reasonCode: groupRes.reason ?? undefined,
    } satisfies IngestResult;
  }

  // QQ 私聊（FIX-058 / FIX-065）：主人与第三方严格区分。第三方仅进入隔离社交事件区，
  // 不写 canonical messages/observations/memory；主人私聊保留既有 canonical 路径但先过统一权限门。
  if (channel === 'qq' && !isGroup) {
    const peerRes = await query<{ user_id: string; role: string }>(
      `SELECT b.user_id, u.role FROM channel_identity_bindings b
       JOIN users u ON u.id=b.user_id AND u.tenant_id=b.tenant_id
       WHERE b.tenant_id=$1 AND b.plugin_instance_id=$2 AND b.external_user_id=$3 LIMIT 1`,
      [tenantId, pluginInstanceId, env.externalUserId],
    );
    const peer = peerRes.rows[0];
    if (!peer || peer.role !== 'owner') {
      try {
        const isolated = await ingestQqThirdPartyPrivateEvent(tenantId, pluginInstanceId, binding.agentId, {
          externalEventId: env.externalEventId,
          externalMessageId: env.externalMessageId,
          externalConversationId: env.externalConversationId,
          externalUserId: env.externalUserId,
          text: env.text,
          accountRef,
          rawMeta: env.rawMeta ?? {},
          receivedAt: env.receivedAt,
        });
        return {
          accepted: isolated.accepted,
          duplicate: isolated.duplicate,
          messageId: isolated.eventId,
          conversationId: '',
          enqueued: isolated.enqueued,
          thirdParty: true,
          reasonCode: isolated.reasonCode,
        } satisfies IngestResult;
      } catch (err) {
        // 未绑定用户仍沿用既有 CHANNEL_USER_UNBOUND（details 带真实原因码）；已绑定非主人直接返回 POLICY_DENIED。
        if (!peer && err instanceof AppError && err.code === 'POLICY_DENIED') {
          throw new AppError('CHANNEL_USER_UNBOUND', '外部渠道用户尚未绑定本地用户，消息已拒绝', { details: err.details });
        }
        throw err;
      }
    }
    const ownerReceiveGate = await evaluatePluginPermission({
      tenantId, pluginInstanceId, agentId: binding.agentId, capabilityKey: 'qq.private.receive',
      subjectType: 'friend', subjectRef: env.externalUserId,
      context: { mode: 'interactive', isOwner: true, userId: peer.user_id, agentId: binding.agentId },
    });
    if (!ownerReceiveGate.allowed) {
      await writeAudit(getPool(), {
        tenantId, actorType: 'system', actorId: 'channel:qq', action: 'qq.private.owner_ingest.denied',
        targetType: 'channel_identity', targetId: env.externalUserId.slice(0, 120), outcome: 'denied',
        reasonCode: ownerReceiveGate.reasonCode ?? 'PERMISSION_DENIED',
        metadata: { pluginInstanceId, capabilityKey: 'qq.private.receive' },
      }).catch(() => undefined);
      throw new AppError(ownerReceiveGate.requiresApproval ? 'APPROVAL_REQUIRED' : 'POLICY_DENIED', ownerReceiveGate.reason ?? 'QQ 私聊接收未获授权', {
        details: { reasonCode: ownerReceiveGate.reasonCode, capabilityKey: 'qq.private.receive' },
      });
    }

  }

  const mediaCheck = await Promise.all(
    env.media.map(async (m) => {
      const r = await query(
        `SELECT id FROM media_objects WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND deleted_at IS NULL`,
        [m.mediaId, tenantId, binding.agentId],
      );
      if (!r.rows[0]) throw new AppError('MEDIA_NOT_FOUND', `渠道附件 ${m.mediaId} 不存在或不属于当前伙伴`);
      return m;
    }),
  );

  const identity = await query<{ user_id: string }>(
    `SELECT user_id FROM channel_identity_bindings
     WHERE tenant_id=$1 AND plugin_instance_id=$2 AND external_user_id=$3`,
    [tenantId, pluginInstanceId, env.externalUserId],
  );
  if (!identity.rows[0]) {
    // H2：群聊里的第三方发言人只进入独立的外部参与者/事件隔离区，
    // 绝不借用任何绑定用户的 canonical 会话、记忆或私聊上下文。
    if (isGroup) {
      return ingestThirdPartyGroupEvent(tenantId, pluginInstanceId, binding.agentId, channel, accountRef, env);
    }
    await writeAudit(getPool(), {
      tenantId,
      actorType: 'system',
      actorId: `channel:${channel}`,
      action: 'channel.ingest.rejected',
      targetType: 'channel_identity',
      targetId: env.externalUserId.slice(0, 120),
      outcome: 'denied',
      reasonCode: 'CHANNEL_USER_UNBOUND',
      metadata: { channel, pluginInstanceId, group: false },
    }).catch(() => undefined);
    throw new AppError('CHANNEL_USER_UNBOUND', '外部渠道用户尚未绑定本地用户，消息已拒绝');
  }
  const userId = identity.rows[0].user_id;
  const origin:{key?:string}={};
  if(!isGroup){
    const handled=await ingestPrivateTool({tenantId,userId,agentId:binding.agentId},pluginInstanceId,env,origin);
    if(handled)return handled;
  }

  const result = await withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `${tenantId}:channel:${pluginInstanceId}:${env.externalMessageId}`,
    ]);
    const prior = await client.query<{ id: string; conversation_id: string }>(
      `SELECT id, conversation_id FROM messages
       WHERE tenant_id=$1 AND source_channel=$2 AND external_message_id=$3
         AND COALESCE(source_plugin_instance_id, '00000000-0000-0000-0000-000000000000'::uuid)=$4
         AND COALESCE(external_account_ref, '')=$5
         AND COALESCE(external_thread_id, '')=$6
         AND COALESCE(external_event_type, 'message')='message'
       LIMIT 1`,
      [tenantId, channel, env.externalMessageId, pluginInstanceId, accountRef, threadId],
    );
    if (prior.rows[0]) {
      // 重复投递：仅补写外部投递映射，不重复建消息/入队。
      return {
        accepted: false,
        duplicate: true,
        messageId: prior.rows[0].id,
        conversationId: prior.rows[0].conversation_id,
      } satisfies IngestResult;
    }

    const conv = await ensureCanonicalConversationInTx(client, tenantId, binding.agentId, userId, `${channel} 渠道会话`);
    const conversationId = String((conv as Record<string, unknown>).id);
    const messageId = newId();

    await client.query(
      `INSERT INTO external_conversation_refs(
         id, tenant_id, agent_id, user_id, plugin_instance_id, external_conversation_id, conversation_id, last_seen_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,now())
       ON CONFLICT (tenant_id, plugin_instance_id, external_conversation_id)
       DO UPDATE SET conversation_id=EXCLUDED.conversation_id, last_seen_at=now(), updated_at=now()`,
      [newId(), tenantId, binding.agentId, userId, pluginInstanceId, env.externalConversationId, conversationId],
    );

    const text = env.text.trim();
    await client.query(
      `INSERT INTO messages(
         id, tenant_id, conversation_id, role, content, meta,
         visibility_scope, owner_user_id, group_id, audience_user_ids, external_thread_id,
         source_channel, source_plugin_instance_id, external_message_id,
         external_account_ref, external_event_type
       ) VALUES ($1,$2,$3,'user',$4,$5::jsonb,$6,$7,$8,$9::jsonb,$10,$11,$12,$13,$14,'message')`,
      [
        messageId,
        tenantId,
        conversationId,
        text,
        JSON.stringify({
          channel,
          accountKey: accountRef,
          externalEventId: env.externalEventId,
          externalConversationId: env.externalConversationId,
          conversationType: env.conversationType,
          externalUserId: env.externalUserId,
          externalThreadId: threadId,
          untrusted: true,
          media: mediaCheck,
        }),
        visibilityScope,
        userId,
        groupId,
        JSON.stringify([userId]),
        threadId,
        channel,
        pluginInstanceId,
        env.externalMessageId,
        accountRef,
      ],
    );

    const textObservationId = newId();
    await client.query(
      `INSERT INTO observations(
         id, tenant_id, agent_id, user_id, session_id, modality, observation_type, content,
         provenance_type, source_ref, provenance_source, provenance_processing, epistemic_status,
         visibility_scope, group_id, privacy_scope, sensitivity, owner_user_id, observed_at
       ) VALUES ($1,$2,$3,$4,$5,'text','channel_message',$6::jsonb,'direct_observation',$7,
                 'user_input',$8::jsonb,'asserted',$9,$10,'agent_local','personal',$4,now())`,
      [
        textObservationId,
        tenantId,
        binding.agentId,
        userId,
        conversationId,
        JSON.stringify({ text, channel, externalConversationId: env.externalConversationId, untrusted: true, sourceChannel: channel }),
        `channel:${channel}:${env.externalMessageId}`,
        JSON.stringify(['parsed']),
        visibilityScope,
        groupId,
      ],
    );
    await appendObservationCreatedEvent(client, {
      tenantId,
      agentId: binding.agentId,
      userId,
      sessionId: conversationId,
      observationId: textObservationId,
      source: `channel:${channel}`,
    });
    for (const m of mediaCheck) {
      const mediaObservationId = newId();
      await client.query(
        `INSERT INTO observations(
           id, tenant_id, agent_id, user_id, session_id, modality, observation_type, content,
           provenance_type, source_ref, provenance_source, provenance_processing, epistemic_status,
           visibility_scope, group_id, privacy_scope, sensitivity, owner_user_id, observed_at
         ) VALUES ($1,$2,$3,$4,$5,$6,'channel_media',$7::jsonb,'direct_observation',$8,
                   'user_input',$9::jsonb,'asserted',$10,$11,'agent_local','personal',$4,now())`,
        [
          mediaObservationId,
          tenantId,
          binding.agentId,
          userId,
          conversationId,
          m.kind === 'audio' ? 'audio' : 'image',
          JSON.stringify({ mediaId: m.mediaId, mimeType: m.mimeType, filename: m.filename ?? null, untrusted: true, channel }),
          `channel:${channel}:${env.externalMessageId}:${m.mediaId}`,
          JSON.stringify(['parsed']),
          visibilityScope,
          groupId,
        ],
      );
      await appendObservationCreatedEvent(client, {
        tenantId,
        agentId: binding.agentId,
        userId,
        sessionId: conversationId,
        observationId: mediaObservationId,
        source: `channel:${channel}:media`,
      });
    }

    await client.query(`UPDATE conversations SET updated_at=now() WHERE id=$1`, [conversationId]);
    await appendEvent(client, {
      tenantId,
      agentId: binding.agentId,
      userId,
      sessionId: conversationId,
      correlationId: null,
      eventType: 'channel.message_ingested',
      aggregateType: 'message',
      aggregateId: messageId,
      aggregateVersion: 1,
      idempotencyKey: `channel-ingest:${pluginInstanceId}:${accountRef}:${threadId}:${env.externalMessageId}`,
      payload: {
        channel,
        externalConversationId: env.externalConversationId,
        conversationType: env.conversationType,
        visibilityScope,
      },
    });
    const job = await enqueueJob(client, {
      tenantId,
      jobType: 'channel.reply',
      priority: 10,
      idempotencyKey: `channel-reply:${messageId}`,
      payload: {
        tenantId,
        messageId,
        conversationId,
        agentId: binding.agentId,
        userId,
        pluginInstanceId,
        channel,
        externalConversationId: env.externalConversationId,
        conversationType: env.conversationType,
        visibilityScope,
        correlationId: null,
        privateSource:origin.key,
      },
      aggregateId: messageId,
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'system',
      actorId: `channel:${channel}`,
      action: 'channel.message_ingested',
      targetType: 'message',
      targetId: messageId,
      outcome: 'success',
      metadata: { channel, visibilityScope, group: isGroup, pluginInstanceId },
    });
    return {
      accepted: true,
      duplicate: false,
      messageId,
      conversationId,
      enqueued: job === true,
    } satisfies IngestResult;
  });
  return result;
}

/**
 * H2：未绑定本地用户的群聊第三方发言人。
 * 仅记录外部参与者快照、原始消息段和隔离入站事件；不创建/复用 canonical 会话，
 * 不读取用户关系/记忆/私聊历史，也不自动排入回复（回复需策略显式批准并走单独队列）。
 */
async function ingestThirdPartyGroupEvent(
  tenantId: string,
  pluginInstanceId: string,
  agentId: string,
  channel: string,
  accountRef: string,
  env: ReturnType<typeof channelInputEnvelopeSchema.parse>,
): Promise<IngestResult> {
  const rawMeta = env.rawMeta ?? {};
  const displayName = typeof rawMeta.senderName === 'string' ? rawMeta.senderName.slice(0, 120) : null;
  const dedupeKey = `${channel}:${accountRef}:${env.externalConversationId}:${env.externalEventId}`;
  const dedupeHash = createHash('sha256').update(dedupeKey).digest('hex');
  const eventId = newId();
  const accepted = await withTransaction(async (client) => {
    await client.query(
      `INSERT INTO external_participants(
         id, tenant_id, agent_id, plugin_instance_id, platform, account_ref,
         external_user_id, display_name
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
       ON CONFLICT (tenant_id, agent_id, platform, account_ref, external_user_id)
       DO UPDATE SET display_name=COALESCE(EXCLUDED.display_name, external_participants.display_name),
                     plugin_instance_id=EXCLUDED.plugin_instance_id,
                     updated_at=now()`,
      [
        newId(), tenantId, agentId, pluginInstanceId, channel, accountRef,
        env.externalUserId, displayName,
      ],
    );
    const inserted = await client.query<{ id: string }>(
      `INSERT INTO social_inbound_events(
         id, tenant_id, agent_id, plugin_instance_id, platform, account_ref, dedupe_key,
         external_event_id, external_message_id, conversation_ref, actor_ref, audience,
         event_type, occurred_at, segments, source_version, correlation_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb,'group_message',$13,$14::jsonb,'v1',$15)
       ON CONFLICT DO NOTHING RETURNING id`,
      [
        eventId, tenantId, agentId, pluginInstanceId, channel, accountRef, dedupeHash,
        env.externalEventId, env.externalMessageId,
        `group:${env.externalConversationId}`, env.externalUserId,
        JSON.stringify({ kind: 'group', groupId: env.externalConversationId }),
        env.receivedAt ?? new Date().toISOString(),
        JSON.stringify([{ kind: 'text', text: env.text }]),
        null,
      ],
    );
    return inserted.rows[0]?.id ?? '';
  });
  await writeAudit(getPool(), {
    tenantId,
    actorType: 'system',
    actorId: `channel:${channel}`,
    action: 'channel.group_third_party_isolated',
    targetType: 'social_inbound_event',
    targetId: accepted || 'duplicate',
    outcome: accepted ? 'success' : 'denied',
    reasonCode: accepted ? null : 'DUPLICATE_SOCIAL_EVENT',
    metadata: { channel, pluginInstanceId, groupId: env.externalConversationId, isolated: true },
  }).catch(() => undefined);
  return {
    accepted: Boolean(accepted),
    duplicate: !accepted,
    messageId: accepted,
    conversationId: '',
    enqueued: false,
    thirdParty: true,
  };
}

/** 回复/投递策略：绑定+用户绑定+渠道启用+插件受信任才放行；返回 allow_with_constraints 或 deny。 */
export async function evaluateChannelDeliveryPolicy(
  tenantId: string,
  input: { pluginInstanceId: string; agentId: string; userId: string; externalConversationId: string },
): Promise<{ decision: 'allow_with_constraints' | 'deny'; reasons: string[]; constraints?: Record<string, unknown> }> {
  const reasons: string[] = [];
  const inst = await query(
    `SELECT i.id, i.enabled, i.platform_binding, pi.trust_level, pi.manifest
     FROM plugin_instances i
     JOIN plugin_installations pi ON pi.id=i.installation_id AND pi.tenant_id=i.tenant_id
     WHERE i.id=$1 AND i.tenant_id=$2`,
    [input.pluginInstanceId, tenantId],
  );
  const row = inst.rows[0] as Record<string, unknown> | undefined;
  if (!row) reasons.push('渠道插件实例不存在');
  else {
    if (row.enabled !== true) reasons.push('渠道插件实例已停用');
    if (row.trust_level !== 'first_party') reasons.push('只有受信任的第一方渠道插件可收发消息');
    const manifest = (row.manifest ?? {}) as Record<string, unknown>;
    if (manifest.kind !== 'input_channel') reasons.push('插件类型不是 input_channel');
  }
  const binding = await query(
    `SELECT id FROM channel_agent_bindings
     WHERE tenant_id=$1 AND plugin_instance_id=$2 AND agent_id=$3 AND enabled=true`,
    [tenantId, input.pluginInstanceId, input.agentId],
  );
  if (!binding.rows[0]) reasons.push('渠道未绑定当前伙伴或绑定已停用');
  // QQ12：发送前复审群授权/模式；群未授权/关闭/旁听不得外发。
  const manifestForChannel = (row?.manifest ?? {}) as Record<string, unknown>;
  const isQqChannel = String((manifestForChannel.provides as Record<string, unknown> | undefined)?.channel ?? '') === 'qq';
  if (isQqChannel && input.externalConversationId.startsWith('group:')) {
    const pre = await preflightQqGroupSend(tenantId, input.pluginInstanceId, input.externalConversationId);
    if (!pre.allowed) reasons.push(`群发送预检未通过：${pre.reason ?? 'denied'}`);
    const groupGate = await evaluatePluginPermission({
      tenantId, pluginInstanceId: input.pluginInstanceId, agentId: input.agentId,
      capabilityKey: 'qq.group.reply', subjectType: 'group', subjectRef: input.externalConversationId,
      context: { mode: 'interactive', isOwner: false, agentId: input.agentId, replyToInbound: true },
    });
    if (!groupGate.allowed) reasons.push(`群权限未通过：${groupGate.reasonCode ?? 'denied'}`);
  }
  if (isQqChannel && !input.externalConversationId.startsWith('group:')) {
    const peer = await resolveQqPrivatePeer(tenantId, input.pluginInstanceId, input.userId, input.externalConversationId);
    const roleRow = await query<{ role: string }>(`SELECT role FROM users WHERE tenant_id=$1 AND id=$2`, [tenantId, input.userId]);
    const isOwnerUser = roleRow.rows[0]?.role === 'owner';
    const gate = await evaluatePluginPermission({
      tenantId, pluginInstanceId: input.pluginInstanceId, agentId: input.agentId,
      capabilityKey: 'qq.private.reply', subjectType: 'friend', subjectRef: peer,
      context: { mode: 'interactive', isOwner: isOwnerUser, userId: input.userId, agentId: input.agentId, replyToInbound: true },
    });
    if (!gate.allowed) reasons.push(`私聊权限未通过：${gate.reasonCode ?? 'denied'}`);
  }
  const identity = await query(
    `SELECT id FROM channel_identity_bindings
     WHERE tenant_id=$1 AND plugin_instance_id=$2 AND user_id=$3`,
    [tenantId, input.pluginInstanceId, input.userId],
  );
  if (!identity.rows[0]) reasons.push('当前用户未绑定该渠道身份');
  if (reasons.length > 0) return { decision: 'deny', reasons };
  return {
    decision: 'allow_with_constraints',
    reasons: ['渠道绑定与身份校验通过'],
    constraints: {
      channelOnly: true,
      externalConversationId: input.externalConversationId,
      noCrossChannelLeak: true,
    },
  };
}


/** 当前渠道回复 Job 的取消信号（非 Worker 直接调用时为空）。 */
function currentReplySignal(): AbortSignal | undefined {
  return currentJobContext()?.signal;
}
/** channel.reply worker 主体：构建上下文、调用 llm.chat、落库助手消息并入队投递。 */
export async function handleChannelReplyJob(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tenantId = String(payload.tenantId ?? '');
  const messageId = String(payload.messageId ?? '');
  const conversationId = String(payload.conversationId ?? '');
  const agentId = String(payload.agentId ?? '');
  const userId = String(payload.userId ?? '');
  const pluginInstanceId = String(payload.pluginInstanceId ?? '');
  const channel = String(payload.channel ?? '');
  const externalConversationId = String(payload.externalConversationId ?? '');
  const conversationType = String(payload.conversationType ?? 'private');
  const visibilityScope = String(payload.visibilityScope ?? (conversationType === 'group' ? 'group' : 'private'));
  const correlationId = isUuid(payload.correlationId) ? String(payload.correlationId) : null;
  if (!tenantId || !messageId || !conversationId || !agentId || !userId || !pluginInstanceId) {
    throw AppError.validation('channel.reply 任务载荷不完整');
  }
  // 主人 QQ 私聊回复在模型调用与外部投递前统一校验权限（全局禁止/逐好友局部拒绝/停用即时生效）。
  if (channel === 'qq' && conversationType !== 'group') {
    const peer = await resolveQqPrivatePeer(tenantId, pluginInstanceId, userId, externalConversationId);
    const roleRes = await query<{ role: string }>(`SELECT role FROM users WHERE tenant_id=$1 AND id=$2`, [tenantId, userId]);
    const isOwnerUser = roleRes.rows[0]?.role === 'owner';
    const gate = await evaluatePluginPermission({
      tenantId, pluginInstanceId, agentId, capabilityKey: 'qq.private.reply',
      subjectType: 'friend', subjectRef: peer,
      context: { mode: 'interactive', isOwner: isOwnerUser, userId, agentId, replyToInbound: true },
    });
    if (!gate.allowed) {
      await writeAudit(getPool(), {
        tenantId, actorType: 'system', actorId: 'channel:reply', action: 'qq.private.reply.denied',
        targetType: 'message', targetId: messageId, outcome: 'denied', reasonCode: gate.reasonCode ?? 'PERMISSION_DENIED',
        metadata: { pluginInstanceId, capabilityKey: 'qq.private.reply' },
      }).catch(() => undefined);
      return { assistantMessageId: null, delivered: false, dropped: true, decision: gate.requiresApproval ? 'approval_required' : 'denied', reasonCode: gate.reasonCode };
    }
  }

  const lockClient = await getPool().connect();
  try {
    await lockClient.query(`SELECT pg_advisory_lock(hashtextextended($1, 0))`, [
      `${tenantId}:conversation:${conversationId}`,
    ]);
    const inbound = await query<{
      id: string;
      content: string;
      visibility_scope: string;
      group_id: string | null;
    }>(
      `SELECT id, content, visibility_scope, group_id FROM messages
       WHERE id=$1 AND tenant_id=$2 AND conversation_id=$3 AND role='user' AND deleted_at IS NULL`,
      [messageId, tenantId, conversationId],
    );
    if (!inbound.rows[0]) throw new AppError('NOT_FOUND', '渠道入站消息不存在');
    const existingReply = await query<{ id: string }>(
      `SELECT id FROM messages WHERE tenant_id=$1 AND conversation_id=$2 AND reply_to_message_id=$3
       AND role='assistant' AND deleted_at IS NULL LIMIT 1`,
      [tenantId, conversationId, messageId],
    );

    let assistantMessageId = existingReply.rows[0]?.id ?? '';
    if (!assistantMessageId) {
      const visibility =
        inbound.rows[0].visibility_scope === 'group' && inbound.rows[0].group_id
          ? ({ scope: 'group', groupId: inbound.rows[0].group_id } as const)
          : null;
      const isGroupChannel = visibility?.scope === 'group' || conversationType === 'group';
      // M15.5：私聊渠道消息与 Web 共用持久化连续对话协调；群聊仍走各自隔离流水线，不混合来源/可见域。
      const turn = conversationType === 'group'
        ? null
        : await registerConversationTurn({
            tenantId,
            conversationId,
            scopeKey: `channel:${pluginInstanceId}:${externalConversationId}`,
            messageId,
          });
      if (turn?.role === 'merged') {
        return { assistantMessageId: null, delivered: false, decision: 'merged', suppressed: true, turnId: turn.turnId };
      }
      // 单条输入保持原契约 triggerMessageId: messageId；窗口合并时使用 turn 最后一条输入作为触发。
      const triggerMessageId = turn?.triggerMessageId ?? messageId;
      const turnText = turn?.mergedContent?.trim() || inbound.rows[0].content;
      const cognitiveRun = await planCognitiveRun({
        tenantId, taskType: 'conversation', source: 'channel', text: turnText,
      });
      const decision = cognitiveRun.decision;
      const plan = cognitiveRun.plan;
      if (!isGroupChannel) {
        await coordinateOwnerInteractionStart({
          tenantId, agentId, userId, conversationId,
        }).catch(() => undefined);
      }
      const finishOwner = async (outcome: 'completed' | 'cancelled' | 'failed') => {
        if (!isGroupChannel) {
          await coordinateOwnerInteractionFinish({
            tenantId, agentId, userId, conversationId, outcome, userText: turnText,
          }).catch(() => undefined);
        }
      };
      const traceSession = await beginCognitiveTrace({
        tenantId, agentId, userId, conversationId,
        turnId: turn?.turnId ?? null, triggerMessageId, run: cognitiveRun,
      });
      let terminalFinalized = false;
      try {
        // M15.5.2 FIX-011：QQ 私聊确定性工具路由（仅私有可见域；群聊不匹配）。零模型、真实执行、结果回注 tool 消息。
        const qqToolMatch = !isGroupChannel && visibility?.scope !== 'group'
          ? matchDeterministicSubjectToolIntent(turnText, 'qq', 'private')
          : null;
        if (qqToolMatch) {
          const inv = await invokeSubjectToolForConversation({
            tenantId, agentId, userId, conversationId,
            triggerMessageId, channel: 'qq', visibilityScope: 'private',
            toolName: qqToolMatch.toolName, args: qqToolMatch.args,
            source: 'deterministic', correlationId: correlationId ?? null,
          });
          const zeroUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimated: true };
          const saved = await recordAssistantMessage({
            tenantId, agentId, userId, conversationId,
            replyToMessageId: triggerMessageId,
            content: inv.result.userMessage,
            contextPackageId: null,
            provider: 'local-rule', capabilityKey: 'subject.tool', model: 'local-rule',
            usage: zeroUsage, finishReason: 'stop', correlationId: correlationId ?? undefined,
            skipMemoryExtract: true,
            extraMeta: {
              ...(turn ? { turnId: turn.turnId, turnGeneration: turn.generation } : {}),
              cognitiveTier: 'L0', taskPurpose: 'tool', technicalOnly: true, skipDiary: true,
              toolActivity: {
                toolName: qqToolMatch.toolName, status: inv.result.status, errorCode: inv.result.errorCode,
                plugin: inv.result.plugin, pluginInvocationId: inv.result.pluginInvocationId,
                actionRequestId: inv.result.actionRequestId, toolMessageId: inv.toolMessageId,
                channel: 'qq', source: 'deterministic',
              },
            },
          });
          assistantMessageId = saved.id;
          if (turn) await completeConversationTurn({ tenantId, turnId: turn.turnId, status: 'completed', assistantMessageId }).catch(() => undefined);
          await finishCognitiveTrace({ tenantId, session: traceSession, run: cognitiveRun, status: 'completed', finalTier: 'L0', resultMessageId: assistantMessageId });
          await finishOwner('completed');
        } else if (decision.tier === 'L0' && decision.reasonCode === 'local_routine_rule') {
          let routineText = '这个涉及到私人进度，不方便在群里展开，晚点私下告诉你。';
          if (!isGroupChannel) {
            const active = await query<{ title: string; state: string; step: string | null }>(
              `SELECT title, state, step FROM growth_activities
                WHERE tenant_id=$1 AND agent_id=$2 AND user_id=$3 AND state IN ('active','paused','watching')
                ORDER BY updated_at DESC LIMIT 3`,
              [tenantId, agentId, userId],
            ).catch(() => ({ rows: [] as Array<{ title: string; state: string; step: string | null }> }));
            const stateLabel: Record<string, string> = { active: '进行中', paused: '已暂停', watching: '进行中' };
            routineText = active.rows.length
              ? `当前进度：${active.rows.map((r) => `「${r.title}」（${stateLabel[r.state] ?? '进行中'}${r.step ? ` · ${r.step}` : ''}）`).join('；')}。`
              : '目前没有正在进行的活动。';
          }
          const zeroUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimated: true };
          const saved = await recordAssistantMessage({
            tenantId, agentId, userId, conversationId,
            replyToMessageId: triggerMessageId,
            content: routineText,
            contextPackageId: null,
            provider: 'local-rule', capabilityKey: 'local.routine', model: 'local-rule',
            usage: zeroUsage, finishReason: 'stop', correlationId: correlationId ?? undefined,
            skipMemoryExtract: true,
            extraMeta: {
              ...(turn ? { turnId: turn.turnId, turnGeneration: turn.generation } : {}),
              cognitiveTier: decision.tier, taskPurpose: decision.purpose, traceId: decision.traceId, taskId: decision.taskId,
              reasonCode: decision.reasonCode, cognitiveMode: plan.mode,
            },
          });
          assistantMessageId = saved.id;
          if (turn) await completeConversationTurn({ tenantId, turnId: turn.turnId, status: 'completed', assistantMessageId }).catch(() => undefined);
          await finishCognitiveTrace({ tenantId, session: traceSession, run: cognitiveRun, status: 'completed', finalTier: 'L0', resultMessageId: assistantMessageId });
          await finishOwner('completed');
        } else if (plan.mode === 'l1_standalone') {
          // L1：最小专业上下文直接完成，不加载人格/关系/私人记忆。
          const l1 = await runStandaloneCognitiveStep({
            tenantId, agentId, userId, conversationId, triggerMessageId, visibility,
            run: cognitiveRun, session: traceSession, inputText: turnText, source: 'channel',
            signal: currentReplySignal(),
          });
          assertCurrentJobActive();
          if (l1.cancelled || currentReplySignal()?.aborted) {
            if (turn) await completeConversationTurn({ tenantId, turnId: turn.turnId, status: 'cancelled', reason: 'cancelled' }).catch(() => undefined);
            await finishCognitiveTrace({ tenantId, session: traceSession, run: cognitiveRun, status: 'cancelled', finalTier: 'L1' });
            await finishOwner('cancelled');
            terminalFinalized = true;
            throw new AppError('EXPIRED', '渠道回复任务已取消');
          }
          if (!l1.ok || !l1.text?.trim()) {
            throw new AppError((l1.errorCode ?? 'PROVIDER_UNAVAILABLE') as never, '专业任务模型调用失败');
          }
          if (l1.contextPackageId) {
            await attachDecisionToContextPackage(tenantId, l1.contextPackageId, decision, { mode: plan.mode });
          }
          const l1Usage = l1.usage ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0, estimated: true };
          const normalizedL1 = normalizeAssistantOutput(l1.text);
          const saved = await recordAssistantMessage({
            tenantId, agentId, userId, conversationId,
            replyToMessageId: triggerMessageId,
            content: normalizedL1.content,
            rawContent: l1.text,
            contextPackageId: l1.contextPackageId ?? null,
            provider: l1.meta?.connectionKey ?? 'unknown',
            connectionId: l1.meta?.connectionId,
            capabilityKey: 'llm.chat',
            model: l1.meta?.model ?? 'unknown',
            usage: l1Usage,
            finishReason: l1.finishReason ?? 'stop',
            correlationId: correlationId ?? undefined,
            skipMemoryExtract: true,
            extraMeta: {
              ...(turn ? { turnId: turn.turnId, turnGeneration: turn.generation, mergedInputIds: turn.inputMessageIds } : {}),
              cognitiveTier: 'L1', taskPurpose: decision.purpose, traceId: decision.traceId, taskId: decision.taskId,
              reasonCode: decision.reasonCode, cognitiveMode: plan.mode,
            },
          });
          assistantMessageId = saved.id;
          if (turn) await completeConversationTurn({ tenantId, turnId: turn.turnId, status: 'completed', assistantMessageId }).catch(() => undefined);
          await finishCognitiveTrace({ tenantId, session: traceSession, run: cognitiveRun, status: 'completed', finalTier: 'L1', resultMessageId: assistantMessageId });
          await finishOwner('completed');
        } else {
          const context =
            visibility?.scope === 'group'
              ? await buildUnifiedConversationContext({
                  tenantId, agentId, userId, conversationId, triggerMessageId, visibility,
                  cognitiveTier: decision.tier, traceId: decision.traceId,
                })
              : await buildConversationContext({
                  tenantId, agentId, userId, conversationId, triggerMessageId, visibility,
                  cognitiveTier: decision.tier, traceId: decision.traceId,
                });
          await attachDecisionToContextPackage(tenantId, context.contextPackageId, decision, {
            mode: plan.mode, degradedReason: plan.degradedReason ?? null,
          });
          let finalMessages = context.messages;
          let consultFailed = false;
          let consultErrorCode: string | undefined;
          if (plan.mode === 'l2_with_l1' || plan.mode === 'l3_then_l2') {
            const internal = await runPlannedInternalSteps({
              tenantId, agentId, userId, conversationId, triggerMessageId, visibility,
              currentContext: context, run: cognitiveRun, session: traceSession,
              inputText: turnText, source: 'channel', signal: currentReplySignal(),
            });
            assertCurrentJobActive();
            if (internal.cancelled) {
              if (turn) await completeConversationTurn({ tenantId, turnId: turn.turnId, status: 'cancelled', reason: 'cancelled' }).catch(() => undefined);
              await finishCognitiveTrace({ tenantId, session: traceSession, run: cognitiveRun, status: 'cancelled', finalTier: 'L2' });
              await finishOwner('cancelled');
              terminalFinalized = true;
              throw new AppError('EXPIRED', '渠道回复任务已取消');
            }
            finalMessages = internal.messages;
            consultFailed = internal.consultFailed;
            consultErrorCode = internal.errorCode;
          }
          const remainingMs = traceSession.deadlineAt - Date.now();
          if (remainingMs <= 250) {
            if (turn) await completeConversationTurn({ tenantId, turnId: turn.turnId, status: 'failed', reason: 'TURN_DEADLINE' }).catch(() => undefined);
            await finishCognitiveTrace({ tenantId, session: traceSession, run: cognitiveRun, status: 'budget_stopped', finalTier: 'L2' });
            await finishOwner('failed');
            throw new AppError('PROVIDER_TIMEOUT', '渠道回复超过认知时间预算');
          }
          if (!isGroupChannel) {
            try {
              const toolPrompt = await buildSubjectToolPrompt(tenantId, 'qq', 'private');
              if (toolPrompt) {
                // 保持既有首个 system 提示（人格/认知整合指令）位置不变，避免改变上游模型对主提示的识别。
                const toolMsg = { role: 'system', content: toolPrompt } as (typeof finalMessages)[number];
                const insertAt = finalMessages[0]?.role === 'system' ? 1 : 0;
                finalMessages = [...finalMessages.slice(0, insertAt), toolMsg, ...finalMessages.slice(insertAt)];
              }
            } catch { /* 工具目录读取失败不阻断普通渠道回复 */ }
          }
          const offered=!isGroupChannel&&conversationType==='private'&&visibilityScope==='private'
            ?await channelOffer({tenantId,agentId,userId},payload.privateSource,pluginInstanceId,externalConversationId):undefined;
          const result = await completeChat(
            tenantId,
            {
              userId, agentId, taskType: 'conversation', source: 'channel', correlationId,
              signal: currentReplySignal(),
              priorityClass: isGroupChannel ? 'background' : 'foreground',
              cognitiveTier: decision.tier, taskPurpose: decision.purpose, traceId: decision.traceId, taskId: decision.taskId, reasonCode: decision.reasonCode,
            },
            {
              messages: finalMessages, tools:offered?.tools, taskType: 'conversation',
              timeoutMs: Math.min(plan.policy.maxDurationMs, remainingMs),
              maxOutputTokens: plan.policy.maxOutputTokens,
            },
          );
          assertCurrentJobActive();
          // R08：实际模型请求已返回后才记录召回统计。
          if (context.selectedMemoryRefs.length > 0) {
            await recordMemoryRecall(tenantId, context.selectedMemoryRefs, { userId, agentId }).catch(() => undefined);
          }
          // M15.5.2 FIX-011：QQ 私聊模型提案走主体工具链（仅白名单内只读工具可执行；其余明确拒绝并记 tool 消息）。
          const mcpProposal=offered?.tools&&result.toolCalls?.length?await offered.propose(triggerMessageId,result.toolCalls):undefined;
          let deliveredText = mcpProposal??result.text;
          const toolNotes: string[] = [];
          if (!isGroupChannel && visibility?.scope !== 'group') {
            const qqProposals = mcpProposal?[]:parseActionProposals(result.text);
            if (qqProposals.length > 0) {
              deliveredText = result.text
                .replace(/```action-proposal[\s\S]*?```/gi, '')
                .replace(/<action_proposal>[\s\S]*?<\/action_proposal>/gi, '')
                .trim();
              for (const p of qqProposals.slice(0, 3)) {
                const inv = await invokeSubjectToolForConversation({
                  tenantId, agentId, userId, conversationId,
                  triggerMessageId, channel: 'qq', visibilityScope: 'private',
                  toolName: p.toolName, args: p.arguments,
                  source: 'model_action_proposal', correlationId: correlationId ?? null,
                });
                toolNotes.push(inv.result.userMessage);
              }
            }
          }
          const normalized = normalizeAssistantOutput(deliveredText);
          if (!normalized.content.trim() && toolNotes.length === 0) {
            if (turn) await completeConversationTurn({ tenantId, turnId: turn.turnId, status: 'failed', reason: 'EMPTY_OUTPUT' }).catch(() => undefined);
            await finishCognitiveTrace({ tenantId, session: traceSession, run: cognitiveRun, status: 'failed', finalTier: 'L2' });
            await finishOwner('failed');
            await writeAudit(getPool(), {
              tenantId, actorType: 'system', actorId: 'channel.reply',
              action: 'channel.reply.suppressed', targetType: 'conversation', targetId: conversationId,
              outcome: 'denied', reasonCode: 'EMPTY_OUTPUT', correlationId,
              metadata: { messageId, channel, rawLength: normalized.raw.length },
            }).catch(() => undefined);
            return { assistantMessageId: null, delivered: false, decision: 'silent', reason: 'EMPTY_OUTPUT', suppressed: true };
          }
          const saved = await recordAssistantMessage({
            tenantId, agentId, userId, conversationId,
            replyToMessageId: triggerMessageId,
            content: [normalized.content, ...toolNotes].filter(Boolean).join('\n\n'),
            rawContent: mcpProposal?'已请求确认':result.text,
            skipMemoryExtract:!!mcpProposal,
            contextPackageId: context.contextPackageId,
            provider: result.meta.connectionKey,
            connectionId: result.meta.connectionId,
            capabilityKey: 'llm.chat',
            model: result.model,
            usage: result.usage,
            finishReason: result.finishReason,
            correlationId: correlationId ?? undefined,
            extraMeta: {
              ...(turn ? { turnId: turn.turnId, turnGeneration: turn.generation, mergedInputIds: turn.inputMessageIds } : {}),
              cognitiveTier: decision.tier, taskPurpose: decision.purpose, traceId: decision.traceId, taskId: decision.taskId,
              reasonCode: decision.reasonCode, cognitiveMode: plan.mode,
              ...(mcpProposal?{skipDiary:true,technicalOnly:true}:{}),
              ...(plan.degraded ? { degradedReason: plan.degradedReason ?? null } : {}),
            },
          });
          assistantMessageId = saved.id;
          if (turn) await completeConversationTurn({ tenantId, turnId: turn.turnId, status: 'completed', assistantMessageId }).catch(() => undefined);
          const finalStep = plan.steps[plan.steps.length - 1];
          if (finalStep) {
            traceSession.steps.push(traceStepFromResult({
              index: plan.steps.length - 1, step: finalStep, status: 'succeeded',
              durationMs: Date.now() - traceSession.startedAt, text: normalized.content,
              usage: result.usage, meta: result.meta,
              reasonCode: consultFailed ? `CONSULT_DEGRADED:${consultErrorCode ?? 'SPECIALIST_FAILED'}` : undefined,
            }));
          }
          await finishCognitiveTrace({
            tenantId, session: traceSession, run: cognitiveRun,
            status: consultFailed || plan.degraded ? 'degraded' : 'completed',
            finalTier: 'L2', resultMessageId: assistantMessageId,
          });
          await finishOwner('completed');
        }
      } catch (err) {
        if (err instanceof AppError && err.code === 'EXPIRED') {
          if (terminalFinalized) throw err;
          if (turn) await completeConversationTurn({ tenantId, turnId: turn.turnId, status: 'cancelled', reason: 'cancelled' }).catch(() => undefined);
          await finishCognitiveTrace({ tenantId, session: traceSession, run: cognitiveRun, status: 'cancelled', finalTier: decision.tier === 'L1' ? 'L1' : 'L2' });
          await finishOwner('cancelled');
          throw err;
        }
        if (err instanceof Error && err.name === 'AbortError') {
          if (turn) await completeConversationTurn({ tenantId, turnId: turn.turnId, status: 'cancelled', reason: 'cancelled' }).catch(() => undefined);
          await finishCognitiveTrace({ tenantId, session: traceSession, run: cognitiveRun, status: 'cancelled', finalTier: decision.tier === 'L1' ? 'L1' : 'L2' });
          await finishOwner('cancelled');
          throw err;
        }
        if (turn) await completeConversationTurn({ tenantId, turnId: turn.turnId, status: 'failed', reason: err instanceof AppError ? err.code : 'PROVIDER_UNAVAILABLE' }).catch(() => undefined);
        await finishCognitiveTrace({ tenantId, session: traceSession, run: cognitiveRun, status: 'failed', finalTier: decision.tier === 'L1' ? 'L1' : 'L2' });
        await finishOwner('failed');
        throw err;
      }
    }
    if (!assistantMessageId) throw new AppError('INTERNAL_ERROR', '渠道助手回复未能落库');
    // 助手回复与触发消息保持相同可见域与外部线程，群聊回复只回该群。
    await query(
      `UPDATE messages SET
         visibility_scope=$3,
         owner_user_id=COALESCE(owner_user_id,$4),
         group_id=$5,
         external_thread_id=$6,
         source_channel=$7,
         source_plugin_instance_id=$8,
         meta = meta || $9::jsonb
       WHERE id=$1 AND tenant_id=$2`,
      [
        assistantMessageId,
        tenantId,
        visibilityScope,
        userId,
        visibilityScope === 'group' ? externalConversationId : null,
        externalConversationId,
        channel,
        pluginInstanceId,
        JSON.stringify({ externalConversationId, channel, conversationType }),
      ],
    );
    const pol = await evaluateChannelDeliveryPolicy(tenantId, {
      pluginInstanceId,
      agentId,
      userId,
      externalConversationId,
    });
    await writeAudit(getPool(), {
      tenantId,
      actorType: 'system',
      actorId: 'channel.policy',
      action: 'channel.delivery.policy',
      targetType: 'message',
      targetId: assistantMessageId,
      outcome: pol.decision === 'allow_with_constraints' ? 'success' : 'denied',
      reasonCode: pol.decision === 'deny' ? 'CHANNEL_POLICY_DENIED' : null,
      correlationId,
      metadata: { decision: pol.decision, reasons: pol.reasons, channel },
    }).catch(() => undefined);
    if (pol.decision === 'deny') {
      await query(`UPDATE messages SET meta = meta || $3::jsonb WHERE id=$1 AND tenant_id=$2`, [
        assistantMessageId,
        tenantId,
        JSON.stringify({ delivery: 'denied', reasons: pol.reasons }),
      ]);
      return { assistantMessageId, delivered: false, decision: 'deny', reasons: pol.reasons };
    }
    const job = await withTransaction((client) =>
      enqueueJob(client, {
        tenantId,
        jobType: 'channel.deliver',
        priority: 5,
        idempotencyKey: `channel-delivery-job:${assistantMessageId}`,
        payload: {
          tenantId,
          pluginInstanceId,
          messageId: assistantMessageId,
          channel,
          userId,
          agentId,
          externalConversationId,
          conversationType,
          correlationId,
          policy: pol.decision,
          constraints: pol.constraints ?? {},
        },
        aggregateId: assistantMessageId,
      }),
    );
    return { assistantMessageId, decision: pol.decision, enqueued: job === true };
  } finally {
    await lockClient.query(`SELECT pg_advisory_unlock(hashtextextended($1, 0))`, [
      `${tenantId}:conversation:${conversationId}`,
    ]).catch(() => undefined);
    lockClient.release();
  }
}

/** channel.deliver worker：幂等投递，未知外部结果不盲重试。 */
export async function handleChannelDeliverJob(payload: Record<string, unknown>): Promise<Record<string, unknown>> {
  const tenantId = String(payload.tenantId ?? '');
  const pluginInstanceId = String(payload.pluginInstanceId ?? '');
  const messageId = String(payload.messageId ?? '');
  const externalConversationId = String(payload.externalConversationId ?? '');
  const conversationType = payload.conversationType === 'group' ? 'group' : 'private';
  const correlationId = isUuid(payload.correlationId) ? String(payload.correlationId) : null;
  if (!tenantId || !pluginInstanceId || !messageId || !externalConversationId) {
    throw AppError.validation('channel.deliver 任务载荷不完整');
  }
  const msg = await query<{ content: string; role: string }>(
    `SELECT content, role FROM messages WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`,
    [messageId, tenantId],
  );
  if (!msg.rows[0]) throw new AppError('NOT_FOUND', '待投递消息不存在');
  const canonicalText = normalizeAssistantOutput(msg.rows[0].content).content;
  if (!canonicalText.trim()) {
    await query(
      `UPDATE messages SET meta = meta || $3::jsonb WHERE id=$1 AND tenant_id=$2`,
      [messageId, tenantId, JSON.stringify({ delivery: 'suppressed', reason: 'EMPTY_OUTPUT' })],
    ).catch(() => undefined);
    await writeAudit(getPool(), {
      tenantId,
      actorType: 'system',
      actorId: 'channel.deliver',
      action: 'channel.deliver',
      targetType: 'message',
      targetId: messageId,
      outcome: 'denied',
      reasonCode: 'EMPTY_OUTPUT',
      correlationId,
      metadata: { pluginInstanceId, externalConversationId, suppressed: true },
    }).catch(() => undefined);
    return { messageId, status: 'suppressed', delivered: false, suppressed: true, reason: 'EMPTY_OUTPUT' };
  }
  const idempotencyKey = `channel-deliver:${messageId}`;
  // QQ12 + F040：入队后实际外发前再次实时校验权限/停用/撤权/账号代际，避免入队后被撤权的消息继续发出。
  const msgMetaRes = await query<{ agent_id: string; user_id: string }>(
    `SELECT a.id AS agent_id, COALESCE(c.user_id, $3::uuid) AS user_id
     FROM messages m
     JOIN conversations c ON c.id=m.conversation_id AND c.tenant_id=m.tenant_id
     JOIN agents a ON a.id=c.agent_id AND a.tenant_id=c.tenant_id
     WHERE m.id=$1 AND m.tenant_id=$2
     LIMIT 1`,
    [messageId, tenantId, isUuid(payload.userId) ? payload.userId : null],
  ).catch(() => ({ rows: [] as Array<{ agent_id: string; user_id: string }> }));
  const instChannelRes = await query<{ channel: string | null }>(
    `SELECT p.manifest->'provides'->>'channel' AS channel
     FROM plugin_instances i
     JOIN plugin_installations p ON p.id=i.installation_id AND p.tenant_id=i.tenant_id
     WHERE i.tenant_id=$1 AND i.id=$2 LIMIT 1`,
    [tenantId, pluginInstanceId],
  ).catch(() => ({ rows: [] as Array<{ channel: string | null }> }));
  const effectiveChannel = String(payload.channel || instChannelRes.rows[0]?.channel || '');
  const metaAgentId = msgMetaRes.rows[0]?.agent_id ?? (isUuid(payload.agentId) ? String(payload.agentId) : '');
  const metaUserId = msgMetaRes.rows[0]?.user_id ?? (isUuid(payload.userId) ? String(payload.userId) : '');

  if (conversationType === 'group' && effectiveChannel === 'qq') {
    const preflight = await preflightQqGroupSend(tenantId, pluginInstanceId, externalConversationId, {
      connectionId: typeof payload.connectionId === 'string' ? payload.connectionId : null,
    });
    if (!preflight.allowed) {
      throw new AppError('POLICY_DENIED', `群发送预检未通过：${preflight.reason ?? 'denied'}`);
    }
    const groupGate = await evaluatePluginPermission({
      tenantId, pluginInstanceId, agentId: metaAgentId || undefined,
      capabilityKey: 'qq.group.reply', subjectType: 'group', subjectRef: externalConversationId,
      context: { mode: 'interactive', isOwner: false, agentId: metaAgentId || undefined, replyToInbound: true },
    });
    if (!groupGate.allowed) {
      throw new AppError('POLICY_DENIED', `群发送前实时权限复检未通过：${groupGate.reasonCode ?? 'REVOKED_BEFORE_SEND'}`, {
        details: { reasonCode: groupGate.reasonCode ?? 'REVOKED_BEFORE_SEND', revokedBeforeSend: true },
      });
    }
  } else if (conversationType === 'private' && effectiveChannel === 'qq') {
    const peer = metaUserId
      ? await resolveQqPrivatePeer(tenantId, pluginInstanceId, metaUserId, externalConversationId)
      : externalConversationId.replace(/^private:/, '');
    const roleRow = metaUserId
      ? await query<{ role: string }>(`SELECT role FROM users WHERE tenant_id=$1 AND id=$2`, [tenantId, metaUserId]).catch(() => ({ rows: [] as Array<{ role: string }> }))
      : { rows: [] as Array<{ role: string }> };
    const isOwnerUser = roleRow.rows[0]?.role === 'owner';
    const privateGate = await evaluatePluginPermission({
      tenantId, pluginInstanceId, agentId: metaAgentId || undefined,
      capabilityKey: 'qq.private.reply', subjectType: 'friend', subjectRef: peer,
      context: { mode: 'interactive', isOwner: isOwnerUser, userId: metaUserId || undefined, agentId: metaAgentId || undefined, replyToInbound: true },
    });
    if (!privateGate.allowed) {
      await query(
        `UPDATE messages SET meta = meta || $3::jsonb WHERE id=$1 AND tenant_id=$2`,
        [messageId, tenantId, JSON.stringify({ delivery: 'denied', reason: privateGate.reasonCode ?? 'REVOKED_BEFORE_SEND' })],
      ).catch(() => undefined);
      await writeAudit(getPool(), {
        tenantId, actorType: 'system', actorId: 'channel.deliver', action: 'channel.deliver.revoked_before_send',
        targetType: 'message', targetId: messageId, outcome: 'denied',
        reasonCode: privateGate.reasonCode ?? 'REVOKED_BEFORE_SEND', correlationId,
        metadata: { pluginInstanceId, externalConversationId, revokedBeforeSend: true },
      }).catch(() => undefined);
      throw new AppError('POLICY_DENIED', `私聊发送前实时权限复检未通过：${privateGate.reasonCode ?? 'REVOKED_BEFORE_SEND'}`, {
        details: { reasonCode: privateGate.reasonCode ?? 'REVOKED_BEFORE_SEND', revokedBeforeSend: true },
      });
    }
  }

  assertCurrentJobActive();
  const receipt = await withTransaction(async (client) => {
    const receiptId = newId();
    // R02：用稳定幂等唯一键原子领取执行权；只有真正插入成功的 Worker 才能外发。
    const claimed = await client.query<{ id: string }>(
      `INSERT INTO channel_delivery_receipts(
         id, tenant_id, plugin_instance_id, message_id, external_conversation_id, idempotency_key, status, attempts
       ) VALUES ($1,$2,$3,$4,$5,$6,'pending',1)
       ON CONFLICT (tenant_id, plugin_instance_id, message_id) DO NOTHING
       RETURNING id`,
      [receiptId, tenantId, pluginInstanceId, messageId, externalConversationId, idempotencyKey],
    );
    if (claimed.rows[0]) {
      return { skip: false as const, receiptId: claimed.rows[0].id };
    }
    const prior = await client.query<{ id: string; status: string; error_code: string | null }>(
      `SELECT id, status, error_code FROM channel_delivery_receipts
       WHERE tenant_id=$1 AND plugin_instance_id=$2 AND message_id=$3 FOR UPDATE`,
      [tenantId, pluginInstanceId, messageId],
    );
    const row = prior.rows[0];
    if (!row) throw new AppError('INTERNAL_ERROR', '渠道投递回执并发冲突');
    if (row.status === 'sent') return { skip: true as const, status: 'sent' as const };
    if (row.status === 'unknown' || row.error_code === 'unknown_external_outcome') {
      return { skip: true as const, status: 'unknown' as const };
    }
    if (row.status === 'pending') {
      return { skip: true as const, status: 'in_progress' as const };
    }
    await client.query(
      `UPDATE channel_delivery_receipts SET status='pending', attempts=attempts+1, error_code=NULL, updated_at=now()
       WHERE id=$1 AND tenant_id=$2`,
      [row.id, tenantId],
    );
    return { skip: false as const, receiptId: row.id };
  });

  if (receipt.skip) {
    if (receipt.status === 'unknown') {
      throw new AppError('UNKNOWN_EXTERNAL_OUTCOME', '外部投递结果未知，需人工对账，禁止自动重试');
    }
    if (receipt.status === 'in_progress') {
      return { messageId, status: 'in_progress', idempotentReplay: true };
    }
    return { messageId, status: 'sent', idempotentReplay: true };
  }

  let result: ChannelDeliveryResult;
  try {
    assertCurrentJobActive();
    const raw = await deliverViaPluginInstance(tenantId, pluginInstanceId, {
      externalConversationId,
      conversationType,
      text: canonicalText,
      idempotencyKey,
      messageId,
    });
    const parsed = channelDeliveryResultSchema.safeParse(raw);
    if (!parsed.success) {
      result = { ok: false, errorCode: 'INVALID_DELIVERY_RESULT', retryable: false };
    } else {
      result = parsed.data;
    }
    if (result.ok && !result.externalMessageId?.trim()) {
      result = { ok: false, errorCode: 'unknown_external_outcome', unknownOutcome: true, retryable: false };
    }
  } catch (err) {
    const code = err instanceof AppError ? err.code : 'DELIVERY_FAILED';
    const timeoutLike = code === 'PROVIDER_TIMEOUT' || /timeout|超时/i.test(err instanceof Error ? err.message : '');
    result = timeoutLike
      ? { ok: false, errorCode: 'unknown_external_outcome', unknownOutcome: true, retryable: false }
      : { ok: false, errorCode: code, retryable: err instanceof AppError ? err.retryable : true };
  }

  if (result.ok) {
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE channel_delivery_receipts SET status='sent', external_message_id=$3, error_code=NULL, updated_at=now()
         WHERE id=$1 AND tenant_id=$2`,
        [receipt.receiptId, tenantId, result.externalMessageId ?? null],
      );
      await client.query(`UPDATE messages SET meta = meta || $3::jsonb WHERE id=$1 AND tenant_id=$2`, [
        messageId,
        tenantId,
        JSON.stringify({ delivery: 'sent', externalMessageId: result.externalMessageId ?? null }),
      ]);
      await appendEvent(client, {
        tenantId,
        correlationId,
        eventType: 'channel.delivered',
        aggregateType: 'message',
        aggregateId: messageId,
        aggregateVersion: 1,
        idempotencyKey: `channel-delivered:${messageId}`,
        payload: { pluginInstanceId, externalConversationId, externalMessageId: result.externalMessageId ?? null },
      });
      await writeAudit(client, {
        tenantId,
        actorType: 'system',
        actorId: 'channel.deliver',
        action: 'channel.deliver',
        targetType: 'message',
        targetId: messageId,
        outcome: 'success',
        correlationId,
        metadata: { pluginInstanceId, externalConversationId, externalMessageId: result.externalMessageId ?? null },
      });
    });
    return { messageId, status: 'sent', externalMessageId: result.externalMessageId ?? null };
  }

  if (result.unknownOutcome || result.errorCode === 'unknown_external_outcome') {
    await query(
      `UPDATE channel_delivery_receipts SET status='unknown', error_code='unknown_external_outcome', updated_at=now()
       WHERE id=$1 AND tenant_id=$2`,
      [receipt.receiptId, tenantId],
    );
    await writeAudit(getPool(), {
      tenantId,
      actorType: 'system',
      actorId: 'channel.deliver',
      action: 'channel.deliver',
      targetType: 'message',
      targetId: messageId,
      outcome: 'failure',
      reasonCode: 'unknown_external_outcome',
      correlationId,
      metadata: { pluginInstanceId, externalConversationId },
    }).catch(() => undefined);
    throw new AppError('UNKNOWN_EXTERNAL_OUTCOME', '渠道投递结果未知，已标记待对账，不自动重试');
  }

  await query(
    `UPDATE channel_delivery_receipts SET status='failed', error_code=$3, updated_at=now() WHERE id=$1 AND tenant_id=$2`,
    [receipt.receiptId, tenantId, result.errorCode ?? 'DELIVERY_FAILED'],
  );
  await writeAudit(getPool(), {
    tenantId,
    actorType: 'system',
    actorId: 'channel.deliver',
    action: 'channel.deliver',
    targetType: 'message',
    targetId: messageId,
    outcome: 'failure',
    reasonCode: result.errorCode ?? 'DELIVERY_FAILED',
    correlationId,
    metadata: { pluginInstanceId, externalConversationId, retryable: result.retryable === true },
  }).catch(() => undefined);
  if (result.retryable) {
    throw new AppError('PROVIDER_UNAVAILABLE', `渠道投递暂时失败：${result.errorCode ?? 'DELIVERY_FAILED'}`, {
      retryable: true,
    });
  }
  throw new AppError('UNKNOWN_EXTERNAL_OUTCOME', `渠道投递永久失败：${result.errorCode ?? 'DELIVERY_FAILED'}`);
}
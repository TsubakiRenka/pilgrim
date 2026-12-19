import type { FastifyInstance, FastifyRequest } from 'fastify';
import {
  upsertChannelAgentBindingSchema,
  upsertChannelIdentityBindingSchema,
  testChannelSendSchema,
  channelDeliveryResultSchema,
} from '@companion/contracts';
import { parse } from './validate.js';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import { query } from '../db/pool.js';
import { newId, isUuid } from '../lib/ids.js';
import { writeAudit } from '../lib/audit.js';
import { getPool } from '../db/pool.js';
import { deliverViaPluginInstance } from '../plugins/manager.js';
import { evaluateChannelDeliveryPolicy } from '../channels/channel-service.js';

function requireOwner(req: FastifyRequest): void {
  if (req.auth?.role !== 'owner') throw AppError.forbidden('仅所有者可管理渠道绑定与投递');
}

export default async function channelRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  app.get('/channels/overview', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const [bindings, identities, refs, receipts, instances] = await Promise.all([
      query(
        `SELECT b.id, b.channel_key, b.agent_id, b.plugin_instance_id, b.enabled, b.updated_at,
                a.display_name AS agent_name, i.display_name AS instance_name, i.instance_key
         FROM channel_agent_bindings b
         LEFT JOIN agents a ON a.id=b.agent_id AND a.tenant_id=b.tenant_id
         LEFT JOIN plugin_instances i ON i.id=b.plugin_instance_id AND i.tenant_id=b.tenant_id
         WHERE b.tenant_id=$1 ORDER BY b.channel_key`,
        [auth.tenantId],
      ),
      query(
        `SELECT ci.id, ci.plugin_instance_id, ci.external_user_id, ci.user_id, ci.created_at, u.display_name AS user_name
         FROM channel_identity_bindings ci
         LEFT JOIN users u ON u.id=ci.user_id AND u.tenant_id=ci.tenant_id
         WHERE ci.tenant_id=$1 ORDER BY ci.created_at DESC LIMIT 200`,
        [auth.tenantId],
      ),
      query(
        `SELECT r.id, r.plugin_instance_id, r.external_conversation_id, r.conversation_id, r.last_seen_at, r.agent_id, r.user_id
         FROM external_conversation_refs r WHERE r.tenant_id=$1 ORDER BY r.last_seen_at DESC NULLS LAST LIMIT 100`,
        [auth.tenantId],
      ),
      query(
        `SELECT id, plugin_instance_id, message_id, external_conversation_id, external_message_id, status, error_code, attempts, created_at, updated_at
         FROM channel_delivery_receipts WHERE tenant_id=$1 ORDER BY created_at DESC LIMIT 100`,
        [auth.tenantId],
      ),
      query(
        `SELECT i.id, i.instance_key, i.display_name, i.enabled, i.health, i.platform_binding, pi.manifest, pi.trust_level
         FROM plugin_instances i JOIN plugin_installations pi ON pi.id=i.installation_id AND pi.tenant_id=i.tenant_id
         WHERE i.tenant_id=$1 ORDER BY i.created_at`,
        [auth.tenantId],
      ),
    ]);
    return {
      instances: instances.rows.filter((r) => {
        const m = (r.manifest ?? {}) as Record<string, unknown>;
        return m.kind === 'input_channel';
      }),
      bindings: bindings.rows,
      identities: identities.rows,
      references: refs.rows,
      receipts: receipts.rows,
    };
  });

  app.put('/channels/bindings', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const body = parse(upsertChannelAgentBindingSchema, req.body ?? {});
    const inst = await query<{ id: string; instance_key: string; manifest: Record<string, unknown>; trust_level: string }>(
      `SELECT i.id, i.instance_key, pi.manifest, pi.trust_level
       FROM plugin_instances i JOIN plugin_installations pi ON pi.id=i.installation_id AND pi.tenant_id=i.tenant_id
       WHERE i.id=$1 AND i.tenant_id=$2`,
      [body.pluginInstanceId, auth.tenantId],
    );
    const row = inst.rows[0];
    if (!row) throw new AppError('PLUGIN_NOT_FOUND', '渠道插件实例不存在');
    if (row.trust_level !== 'first_party' || row.manifest?.kind !== 'input_channel') {
      throw AppError.validation('只有受信任的第一方 input_channel 插件可绑定渠道');
    }
    const agent = await query(`SELECT id FROM agents WHERE id=$1 AND tenant_id=$2 AND deleted_at IS NULL`, [
      body.agentId,
      auth.tenantId,
    ]);
    if (!agent.rows[0]) throw new AppError('AGENT_NOT_FOUND', '伙伴不存在');
    const channel = String(row.manifest?.provides && (row.manifest.provides as Record<string, unknown>).channel ? (row.manifest.provides as Record<string, unknown>).channel : 'channel');
    const channelKey = body.channelKey ?? `${channel}:${row.instance_key}`;
    const existing = await query<{ id: string }>(
      `SELECT id FROM channel_agent_bindings WHERE tenant_id=$1 AND channel_key=$2`,
      [auth.tenantId, channelKey],
    );
    await query(`UPDATE channel_agent_bindings SET enabled=false, updated_at=now() WHERE tenant_id=$1 AND plugin_instance_id=$2 AND channel_key<>$3`, [
      auth.tenantId,
      body.pluginInstanceId,
      channelKey,
    ]).catch(() => undefined);
    let id: string;
    if (existing.rows[0]) {
      id = existing.rows[0].id;
      await query(
        `UPDATE channel_agent_bindings SET agent_id=$3, plugin_instance_id=$4, enabled=$5, updated_at=now()
         WHERE id=$1 AND tenant_id=$2`,
        [id, auth.tenantId, body.agentId, body.pluginInstanceId, body.enabled],
      );
    } else {
      id = newId();
      await query(
        `INSERT INTO channel_agent_bindings(id, tenant_id, channel_key, agent_id, plugin_instance_id, enabled)
         VALUES ($1,$2,$3,$4,$5,$6)`,
        [id, auth.tenantId, channelKey, body.agentId, body.pluginInstanceId, body.enabled],
      );
    }
    await writeAudit(getPool(), {
      tenantId: auth.tenantId,
      actorType: 'user',
      actorId: auth.userId,
      action: 'channel.binding.upsert',
      targetType: 'channel_agent_binding',
      targetId: id,
      outcome: 'success',
      correlationId: req.correlationId ?? null,
      metadata: { channelKey, pluginInstanceId: body.pluginInstanceId, agentId: body.agentId, enabled: body.enabled },
    });
    return { id, channelKey, agentId: body.agentId, pluginInstanceId: body.pluginInstanceId, enabled: body.enabled };
  });

  app.post('/channels/identities', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const body = parse(upsertChannelIdentityBindingSchema, req.body ?? {});
    const targetUserId = body.userId ?? auth.userId;
    const inst = await query(
      `SELECT i.id FROM plugin_instances i JOIN plugin_installations pi ON pi.id=i.installation_id AND pi.tenant_id=i.tenant_id
       WHERE i.id=$1 AND i.tenant_id=$2 AND pi.trust_level='first_party' AND pi.manifest->>'kind'='input_channel'`,
      [body.pluginInstanceId, auth.tenantId],
    );
    if (!inst.rows[0]) throw new AppError('PLUGIN_NOT_FOUND', '受信任渠道插件实例不存在');
    const user = await query(`SELECT id FROM users WHERE id=$1 AND tenant_id=$2`, [targetUserId, auth.tenantId]);
    if (!user.rows[0]) throw new AppError('NOT_FOUND', '本地用户不存在');
    const { rows } = await query<{ id: string }>(
      `INSERT INTO channel_identity_bindings(id, tenant_id, plugin_instance_id, external_user_id, user_id)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (tenant_id, plugin_instance_id, external_user_id)
       DO UPDATE SET user_id=EXCLUDED.user_id
       RETURNING id`,
      [newId(), auth.tenantId, body.pluginInstanceId, body.externalUserId, targetUserId],
    );
    await writeAudit(getPool(), {
      tenantId: auth.tenantId,
      actorType: 'user',
      actorId: auth.userId,
      action: 'channel.identity.bind',
      targetType: 'channel_identity_binding',
      targetId: rows[0]!.id,
      outcome: 'success',
      correlationId: req.correlationId ?? null,
      metadata: { pluginInstanceId: body.pluginInstanceId, userId: targetUserId },
    });
    return { id: rows[0]!.id, pluginInstanceId: body.pluginInstanceId, externalUserId: body.externalUserId, userId: targetUserId };
  });

  app.delete('/channels/identities/:id', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const { id } = req.params as { id: string };
    if (!isUuid(id)) throw AppError.validation('身份绑定 ID 非法');
    const del = await query(`DELETE FROM channel_identity_bindings WHERE id=$1 AND tenant_id=$2`, [id, auth.tenantId]);
    if ((del.rowCount ?? 0) === 0) throw AppError.notFound('身份绑定不存在');
    return { deleted: true };
  });

  app.post('/channels/test-send', async (req) => {
    const auth = req.auth!;
    requireOwner(req);
    const body = parse(testChannelSendSchema, req.body ?? {});
    const binding = await query<{ agent_id: string }>(
      `SELECT agent_id FROM channel_agent_bindings
       WHERE tenant_id=$1 AND plugin_instance_id=$2 AND enabled=true LIMIT 1`,
      [auth.tenantId, body.pluginInstanceId],
    );
    if (!binding.rows[0]) throw new AppError('CHANNEL_NOT_FOUND', '渠道尚未绑定伙伴');
    const policy = await evaluateChannelDeliveryPolicy(auth.tenantId, {
      pluginInstanceId: body.pluginInstanceId,
      agentId: binding.rows[0].agent_id,
      userId: auth.userId,
      externalConversationId: body.externalConversationId,
    });
    if (policy.decision === 'deny') {
      throw new AppError('POLICY_DENIED', `测试发送被策略拒绝：${policy.reasons.join('；')}`);
    }
    const raw = await deliverViaPluginInstance(auth.tenantId, body.pluginInstanceId, {
      externalConversationId: body.externalConversationId,
      conversationType: body.conversationType,
      text: body.text,
      idempotencyKey: `channel-test:${newId()}`,
      test: true,
    });
    const parsed = channelDeliveryResultSchema.safeParse(raw);
    const result = parsed.success ? parsed.data : { ok: false, errorCode: 'INVALID_DELIVERY_RESULT', retryable: false };
    await writeAudit(getPool(), {
      tenantId: auth.tenantId,
      actorType: 'user',
      actorId: auth.userId,
      action: 'channel.test_send',
      targetType: 'plugin_instance',
      targetId: body.pluginInstanceId,
      outcome: result.ok ? 'success' : 'failure',
      reasonCode: result.ok ? null : result.errorCode ?? 'DELIVERY_FAILED',
      correlationId: req.correlationId ?? null,
      metadata: { externalConversationId: body.externalConversationId, conversationType: body.conversationType },
    });
    return result;
  });
}
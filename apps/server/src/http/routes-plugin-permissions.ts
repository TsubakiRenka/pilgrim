import type { FastifyInstance } from 'fastify';
import { requireAuth, requireCsrf } from '../auth/middleware.js';
import { AppError } from '../lib/errors.js';
import { query, getPool } from '../db/pool.js';
import { randomUUID } from 'node:crypto';
import { writeAudit } from '../lib/audit.js';
import {
  getInstanceCapabilities,
  listPluginCapabilityCatalog,
  type PermissionSubjectType,
} from '../plugins/permission-service.js';
import { getAutonomyPolicy } from '../settings/cognitive-policy-service.js';
import { listQqGroupSettings } from '../domain/qq-group-service.js';
import {
  createQqPrivateInitiateDraft,
  listQqFriends,
  syncQqFriends,
  upsertQqFriendPermission,
} from '../domain/qq-friend-service.js';

function asRecord(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function requireOwner(req: { auth?: { role?: string } }, message: string): void {
  if (req.auth?.role !== 'owner') throw AppError.forbidden(message);
}

function parseExpectedVersion(body: Record<string, unknown>): number | undefined {
  const raw = body.expectedVersion;
  if (raw === undefined || raw === null) return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) throw AppError.validation('expectedVersion 必须为非负整数');
  return n;
}

const SUBJECT_ALIASES: Record<string, 'global' | 'account' | 'group' | 'contact' | 'object'> = {
  global: 'global', account: 'account', group: 'group', contact: 'contact', object: 'object',
  friend: 'contact', owner: 'contact', qq_friend: 'contact', qq_group: 'group',
};

async function resolveInstancePluginId(tenantId: string, instanceId: string): Promise<string> {
  const res = await query<{ plugin_id: string }>(
    `SELECT p.plugin_id FROM plugin_instances i JOIN plugin_installations p ON p.id=i.installation_id AND p.tenant_id=i.tenant_id
     WHERE i.tenant_id=$1 AND i.id=$2 AND p.deleted_at IS NULL`,
    [tenantId, instanceId],
  );
  if (!res.rows[0]) throw new AppError('PLUGIN_NOT_FOUND', '插件实例不存在');
  return res.rows[0].plugin_id;
}

export default async function pluginPermissionRoutes(app: FastifyInstance): Promise<void> {
  app.addHook('preHandler', requireAuth);
  app.addHook('preHandler', requireCsrf);

  /** 能力目录：内置能力 + 当前租户已安装插件在 manifest 中声明的能力（含真实实现/验证状态）。 */
  app.get('/plugins/capabilities/catalog', async (req) => {
    const a = req.auth!;
    return listPluginCapabilityCatalog(a.tenantId);
  });

  /**
   * 有效权限查询：区分用户配置、实际有效权限、平台实现能力、真实验证状态；
   * 返回运行状态、策略运行时与明确拒绝原因。支持 ?subjectType=&subjectRef=&groupId=。
   */
  app.get('/plugins/instances/:id/capabilities', async (req) => {
    requireOwner(req, '仅所有者可查询插件能力与有效权限');
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const q = asRecord(req.query);
    const subjectType = typeof q.subjectType === 'string' ? q.subjectType as PermissionSubjectType : undefined;
    const subjectRef = typeof q.subjectRef === 'string' ? q.subjectRef : (typeof q.friendId === 'string' ? q.friendId : undefined);
    const groupId = typeof q.groupId === 'string' ? q.groupId : undefined;
    const result = await getInstanceCapabilities(a.tenantId, id, { subjectType, subjectRef, groupId });
    const policy = await getAutonomyPolicy(a.tenantId).catch(() => null);
    return {
      ...result,
      effectivePermissions: result.capabilities,
      runtime: {
        pluginEnabled: result.enabled,
        approved: result.installApproved,
        accountStatus: result.accountStatus,
        actionPolicyMode: policy?.actionPolicyMode ?? 'confirm_each_write',
        lowRiskCapabilities: policy?.lowRiskCapabilities ?? [],
        sleepMode: policy?.sleepMode ?? false,
        quietHoursEnabled: policy?.quietHoursEnabled ?? false,
        quietHoursStart: policy?.quietHoursStart ?? null,
        quietHoursEnd: policy?.quietHoursEnd ?? null,
        quietHoursTimeZone: policy?.quietHoursTimeZone ?? null,
      },
    };
  });

  app.get('/plugins/instances/:id/permissions', async (req) => {
    requireOwner(req, '仅所有者可查询插件有效权限');
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const q = asRecord(req.query);
    const subjectType = typeof q.subjectType === 'string' ? q.subjectType as PermissionSubjectType : undefined;
    const subjectRef = typeof q.subjectRef === 'string' ? q.subjectRef : undefined;
    const groupId = typeof q.groupId === 'string' ? q.groupId : undefined;
    return getInstanceCapabilities(a.tenantId, id, { subjectType, subjectRef, groupId });
  });

  /**
   * 精确策略读取（owner）：返回指定 subject/action 的 mode/config/version。
   * 无策略行时明确返回 version=0、mode=null、inherited=true，前端不得把“无行”误判为 deny 或 allow。
   */
  app.get('/plugins/instances/:id/policy', async (req) => {
    requireOwner(req, '仅所有者可读取插件策略配置');
    const a = req.auth!;
    const { id } = req.params as { id: string };
    await resolveInstancePluginId(a.tenantId, id);
    const q = asRecord(req.query);
    const action = String(q.action ?? q.capabilityKey ?? '').trim();
    if (!action || action.length > 160) throw AppError.validation('缺少 action/capabilityKey');
    const rawSubjectType = String(q.subjectType ?? 'global').trim();
    const subjectType = SUBJECT_ALIASES[rawSubjectType];
    if (!subjectType) throw AppError.validation('subjectType 仅支持 global/account/group/contact/object（friend 映射 contact）');
    let subjectRef = typeof q.subjectRef === 'string' ? q.subjectRef.trim() : (typeof q.groupId === 'string' ? q.groupId.trim() : '');
    if (subjectType === 'global') subjectRef = subjectRef || '*';
    if (subjectType !== 'global' && !subjectRef) throw AppError.validation('对象级策略必须指定 subjectRef');
    if (subjectType === 'group' && !subjectRef.startsWith('group:')) subjectRef = `group:${subjectRef}`;
    const cur = await query<{ id: string; mode: string; config: Record<string, unknown>; version: number; updated_at: string | Date }>(
      `SELECT id, mode, config, version, updated_at FROM plugin_social_policies
       WHERE tenant_id=$1 AND plugin_instance_id=$2 AND subject_type=$3 AND subject_ref=$4 AND action=$5`,
      [a.tenantId, id, subjectType, subjectRef, action],
    );
    const row = cur.rows[0];
    return {
      pluginInstanceId: id,
      subjectType,
      subjectRef,
      action,
      exists: Boolean(row),
      inherited: !row,
      id: row?.id ?? null,
      mode: row ? String(row.mode) : null,
      config: row && row.config && typeof row.config === 'object' ? row.config : {},
      version: row ? Number(row.version) : 0,
      updatedAt: row?.updated_at ? new Date(String(row.updated_at)).toISOString() : null,
      note: row ? '已读取当前精确策略；expectedVersion 请使用此 version' : '尚无显式策略行；更新时 expectedVersion 传 0 或省略',
    };
  });

  /** 当前实例全部显式策略行（owner），用于配置回显与版本核对；不包含密钥/凭据。 */
  app.get('/plugins/instances/:id/policies', async (req) => {
    requireOwner(req, '仅所有者可读取插件策略列表');
    const a = req.auth!;
    const { id } = req.params as { id: string };
    await resolveInstancePluginId(a.tenantId, id);
    const rows = await query<{ id: string; subject_type: string; subject_ref: string; action: string; mode: string; config: Record<string, unknown>; version: number; updated_at: string | Date }>(
      `SELECT id, subject_type, subject_ref, action, mode, config, version, updated_at
       FROM plugin_social_policies WHERE tenant_id=$1 AND plugin_instance_id=$2
       ORDER BY updated_at DESC, id`,
      [a.tenantId, id],
    );
    return {
      pluginInstanceId: id,
      items: rows.rows.map((r) => ({
        id: r.id, subjectType: r.subject_type, subjectRef: r.subject_ref, action: r.action,
        mode: r.mode, config: r.config ?? {}, version: Number(r.version),
        updatedAt: r.updated_at ? new Date(String(r.updated_at)).toISOString() : null,
      })),
    };
  });

  /** 写入对象级/全局权限策略（owner）。未实现能力不可开启；版本冲突返回 409 VERSION_CONFLICT。 */
  app.put('/plugins/instances/:id/permissions', async (req) => {
    requireOwner(req, '仅所有者可配置插件权限');
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const body = asRecord(req.body);
    const action = String(body.capabilityKey ?? body.action ?? '').trim();
    if (!action || action.length > 160) throw AppError.validation('缺少 capabilityKey/action');
    const rawSubjectType = String(body.subjectType ?? 'global').trim();
    const subjectType = SUBJECT_ALIASES[rawSubjectType];
    if (!subjectType) throw AppError.validation('subjectType 仅支持 global/account/group/contact/object（friend 映射 contact）');
    let subjectRef = typeof body.subjectRef === 'string' ? body.subjectRef.trim() : '';
    if (subjectType === 'global') subjectRef = subjectRef || '*';
    if (subjectType !== 'global' && !subjectRef) throw AppError.validation('对象级权限必须指定 subjectRef');
    const mode = String(body.mode ?? 'deny');
    if (!['deny', 'draft', 'confirm', 'allow_simulated', 'allow'].includes(mode)) {
      throw AppError.validation('mode 仅支持 deny/draft/confirm/allow_simulated/allow');
    }
    if (action.startsWith('qq.qzone.') && mode !== 'deny' && mode !== (action.startsWith('qq.qzone.read') ? 'allow' : 'confirm')) {
      throw AppError.validation('空间只读权限只能选允许或拒绝，写入只能选逐次确认或拒绝');
    }
    const expectedVersion = parseExpectedVersion(body);
    const providedConfig = body.config === undefined
      ? undefined
      : (body.config && typeof body.config === 'object' && !Array.isArray(body.config) ? body.config as Record<string, unknown> : null);
    if (providedConfig === null) throw AppError.validation('config 必须为对象；未提供时保留已有配置字段');
    const config = providedConfig ?? {};
    for (const [key, max] of [['maxPerHour', 1000], ['maxPerDay', 10000], ['cooldownSeconds', 86400]] as const) {
      if (config[key] === undefined || config[key] === null) continue;
      const v = Number(config[key]);
      if (!Number.isInteger(v) || v < 0 || v > max) throw AppError.validation(`${key} 必须为 0..${max} 的整数`);
    }
    if (action === '*') {
      if (subjectType !== 'global' || mode !== 'deny') throw AppError.validation('通配 * 仅允许配置为 global deny');
    } else {
      // 能力必须真实存在于该实例的能力目录/清单声明中。
      const perms = await getInstanceCapabilities(a.tenantId, id, { subjectType: subjectType === 'contact' ? 'friend' : subjectType as PermissionSubjectType, subjectRef: subjectType === 'global' ? undefined : subjectRef });
      const def = perms.capabilities.find((c) => c.key === action);
      if (!def) throw AppError.validation(`能力 ${action} 未在插件能力目录/清单中声明`);
      if (!def.platformSupported && mode !== 'deny') {
        throw new AppError('POLICY_DENIED', `${def.title} 尚未实现或平台不支持（${def.verificationNote}），不得通过配置开关伪装为可用`, {
          details: { reasonCode: 'CAPABILITY_UNSUPPORTED', capabilityKey: action, implementationStatus: def.implementationStatus, verificationStatus: def.verificationStatus },
        });
      }
    }
    const cur = await query<{ id: string; version: number; config: Record<string, unknown> }>(
      `SELECT id, version, config FROM plugin_social_policies
       WHERE tenant_id=$1 AND plugin_instance_id=$2 AND subject_type=$3 AND subject_ref=$4 AND action=$5`,
      [a.tenantId, id, subjectType, subjectRef, action],
    );
    const row = cur.rows[0];
    // 未显式提供 config 时保留已有配置字段（避免只改 mode 时清空频率/冷却/预算等设置）。
    const effectiveConfig = providedConfig === undefined
      ? (row && row.config && typeof row.config === 'object' ? row.config : {})
      : providedConfig;
    if (row && expectedVersion !== undefined && Number(row.version) !== expectedVersion) {
      throw AppError.conflict('VERSION_CONFLICT', '权限策略已更新，请刷新后重试', {
        currentVersion: Number(row.version), expectedVersion,
      });
    }
    if (!row && expectedVersion !== undefined && expectedVersion !== 0) {
      throw AppError.conflict('VERSION_CONFLICT', '权限策略尚不存在，请刷新后重试', { currentVersion: 0, expectedVersion });
    }
    const res = await query<{ id: string; version: number; mode: string; updated_at: string | Date }>(
      `INSERT INTO plugin_social_policies(
         id, tenant_id, plugin_instance_id, subject_type, subject_ref, action, mode, config, version, updated_by_user_id
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,1,$9)
       ON CONFLICT (tenant_id, plugin_instance_id, subject_type, subject_ref, action)
       DO UPDATE SET mode=EXCLUDED.mode, config=EXCLUDED.config, version=plugin_social_policies.version+1,
         updated_by_user_id=EXCLUDED.updated_by_user_id, updated_at=now()
       WHERE $10::int IS NULL OR plugin_social_policies.version=$10
       RETURNING id, version, mode, updated_at`,
      [randomUUID(), a.tenantId, id, subjectType, subjectRef, action, mode, JSON.stringify(effectiveConfig), a.userId, expectedVersion ?? null],
    );
    if (!res.rows[0]) throw AppError.conflict('VERSION_CONFLICT', '权限策略版本冲突');
    // 审计（仅记录配置变更，不含敏感内容）
    await writeAudit(getPool(), {
      tenantId: a.tenantId, actorType: 'user', actorId: a.userId, action: 'plugin.permission.update',
      targetType: 'plugin_social_policy', targetId: res.rows[0].id, outcome: 'success',
      correlationId: req.correlationId ?? null,
      metadata: {
        pluginInstanceId: id, subjectType, subjectRef, action, mode, version: Number(res.rows[0].version), expectedVersion: expectedVersion ?? null,
      },
    }).catch(() => undefined);
    return {
      id: res.rows[0].id, pluginInstanceId: id, subjectType, subjectRef, action,
      mode: res.rows[0].mode, config: effectiveConfig, version: Number(res.rows[0].version),
      updatedAt: new Date(String(res.rows[0].updated_at)).toISOString(),
      note: '配置已保存；实际有效权限需结合平台实现状态、账号状态、全局禁止与运行策略查询 capabilities 接口',
    };
  });

  /** 对象列表（好友/群/拉黑）：含逐对象配置与有效权限摘要，供前端对象级管理页使用。 */
  app.get('/plugins/instances/:id/permission-objects', async (req) => {
    requireOwner(req, '仅所有者可查看插件权限对象与拉黑名单');
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const q = asRecord(req.query);
    const type = String(q.type ?? 'all');
    const pluginId = await resolveInstancePluginId(a.tenantId, id);
    if (!['all', 'friends', 'groups', 'blocks'].includes(type)) throw AppError.validation('type 仅支持 all/friends/groups/blocks');
    const out: Record<string, unknown> = { type, pluginId };
    if ((type === 'all' || type === 'friends') && pluginId === 'qq-onebot') {
      const friends = await listQqFriends(a.tenantId, id);
      const friendViews = [];
      for (const f of friends) {
        const caps = await getInstanceCapabilities(a.tenantId, id, { subjectType: f.relationship === 'owner' ? 'owner' : 'friend', subjectRef: f.externalUserId });
        friendViews.push({
          externalUserId: f.externalUserId, displayName: f.displayName, relationship: f.relationship,
          isFriend: f.isFriend, version: f.version, syncedAt: f.syncedAt,
          permissions: {
            receivePrivate: f.receivePrivate, replyPrivate: f.replyPrivate, initiatePrivate: f.initiatePrivate,
            readQzone: f.readQzone, commentQzone: f.commentQzone, replyQzoneComment: f.replyQzoneComment,
          },
          effective: caps.capabilities
            .filter((c) => c.key.startsWith('qq.private.') || c.key.startsWith('qq.qzone.'))
            .map((c) => ({ key: c.key, allowed: c.effectiveAllowed, requiresApproval: c.requiresApproval, reasonCode: c.reasonCode, source: c.effectiveSource, implementationStatus: c.implementationStatus, verificationStatus: c.verificationStatus })),
        });
      }
      out.friends = friendViews;
    }
    if ((type === 'all' || type === 'groups') && pluginId === 'qq-onebot') {
      const groups = await listQqGroupSettings(a.tenantId, id);
      const groupViews = [];
      for (const g of groups) {
        const caps = await getInstanceCapabilities(a.tenantId, id, { subjectType: 'group', groupId: g.groupId, subjectRef: `group:${g.groupId}` });
        groupViews.push({
          ...g,
          effective: caps.capabilities
            .filter((c) => c.key.startsWith('qq.group.'))
            .map((c) => ({ key: c.key, allowed: c.effectiveAllowed, requiresApproval: c.requiresApproval, reasonCode: c.reasonCode, source: c.effectiveSource, implementationStatus: c.implementationStatus, verificationStatus: c.verificationStatus })),
        });
      }
      out.groups = groupViews;
    }
    if ((type === 'all' || type === 'blocks') && pluginId === 'qq-onebot') {
      const blocks = await query(`SELECT id, external_user_id, reason, created_at FROM social_user_blocks WHERE tenant_id=$1 AND plugin_instance_id=$2 AND platform='qq' ORDER BY created_at DESC`, [a.tenantId, id]);
      out.blocks = blocks.rows;
    }
    return out;
  });

  // ---------------- QQ 逐好友权限与目录同步（FIX-058） ----------------
  app.post('/plugins/instances/:id/qq/friends/sync', async (req) => {
    requireOwner(req, '仅所有者可同步 QQ 好友列表');
    const a = req.auth!;
    const { id } = req.params as { id: string };
    return syncQqFriends(a.tenantId, id, { userId: a.userId, correlationId: req.correlationId ?? null });
  });

  app.get('/plugins/instances/:id/qq/friends', async (req) => {
    requireOwner(req, '仅所有者可查看 QQ 好友权限');
    const a = req.auth!;
    const { id } = req.params as { id: string };
    const pluginId = await resolveInstancePluginId(a.tenantId, id);
    if (pluginId !== 'qq-onebot') throw AppError.validation('该实例不是 QQ 渠道插件');
    return { items: await listQqFriends(a.tenantId, id) };
  });

  app.put('/plugins/instances/:id/qq/friends/:externalUserId', async (req) => {
    requireOwner(req, '仅所有者可配置 QQ 逐好友权限');
    const a = req.auth!;
    const { id, externalUserId } = req.params as { id: string; externalUserId: string };
    const body = asRecord(req.body);
    const flag = (key: string): boolean | null | undefined => {
      if (body[key] === undefined) return undefined;
      if (body[key] === null) return null;
      if (typeof body[key] !== 'boolean') throw AppError.validation(`${key} 必须为布尔值或 null（恢复继承）`);
      return body[key] as boolean;
    };
    const expectedVersion = parseExpectedVersion(body);
    return upsertQqFriendPermission(a.tenantId, id, externalUserId, {
      displayName: typeof body.displayName === 'string' ? body.displayName.slice(0, 120) : undefined,
      receivePrivate: flag('receivePrivate'),
      replyPrivate: flag('replyPrivate'),
      initiatePrivate: flag('initiatePrivate'),
      readQzone: flag('readQzone'),
      commentQzone: flag('commentQzone'),
      replyQzoneComment: flag('replyQzoneComment'),
      expectedVersion,
    }, { userId: a.userId, correlationId: req.correlationId ?? null });
  });

  app.post('/plugins/instances/:id/qq/friends/:externalUserId/initiate', async (req) => {
    requireOwner(req, '仅所有者可发起受控 QQ 主动私聊草稿');
    const a = req.auth!;
    const agentId = a.agentId;
    if (!agentId) throw new AppError('PARTNER_REQUIRED', '请先创建并选择一个伙伴');
    const { id, externalUserId } = req.params as { id: string; externalUserId: string };
    const body = asRecord(req.body);
    return createQqPrivateInitiateDraft(a.tenantId, agentId, a.userId, id, externalUserId, {
      content: String(body.content ?? ''),
      reason: typeof body.reason === 'string' ? body.reason : undefined,
      correlationId: req.correlationId ?? null,
    });
  });
}
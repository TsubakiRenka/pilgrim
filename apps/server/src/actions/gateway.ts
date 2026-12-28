import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import { hashArguments, sha256Hex } from '../lib/crypto.js';
import { camelRows, camelRow } from '../lib/mapper.js';
import { AppError } from '../lib/errors.js';
import { appendEvent } from '../events/outbox.js';
import { writeAudit } from '../lib/audit.js';
import { evaluatePolicy, getTool, type PolicyResult } from '../policy/engine.js';
import { assertScopeConsent } from '../privacy/consent-service.js';
import { enqueueJob } from '../jobs/queue.js';
import { actionProposalSchema } from '@pilgrim/contracts';

const ACTION_COLUMNS = `id, tenant_id, agent_id, user_id, goal_id, tool_name, arguments, args_hash,
  impact_level, rationale, evidence_refs, policy_decision_id, idempotency_key,
  confirmed_by_user_id, confirmed_at, state, expires_at, version, created_at, updated_at`;

const DECISION_COLUMNS = `id, decision, policy_version, reasons, constraints,
  required_confirmations, decided_at, expires_at`;

const RESULT_COLUMNS = `id, status, external_receipt_ref, output_summary, error_code,
  retryable, started_at, completed_at, created_at`;

export interface Actor {
  userId: string;
  correlationId?: string;
  /** 审计主体类型（自动规划提案记为 agent_runtime）。 */
  actorType?: 'user' | 'agent_runtime';
  /** 执行幂等键（请求头 Idempotency-Key，FIX-02）。 */
  idempotencyKey?: string | null;
}

interface ActionRow {
  id: string;
  tenant_id: string;
  agent_id: string;
  user_id: string;
  goal_id: string | null;
  tool_name: string;
  arguments: Record<string, unknown>;
  args_hash: string;
  impact_level: string;
  rationale: string;
  evidence_refs: string[];
  policy_decision_id: string | null;
  idempotency_key: string;
  confirmed_by_user_id: string | null;
  confirmed_at: Date | null;
  state: string;
  expires_at: Date | null;
  version: number;
  created_at: Date;
  updated_at: Date;
}

interface DecisionRow {
  id: string;
  decision: 'allow' | 'deny' | 'require_confirmation' | 'allow_with_constraints';
  policy_version: string;
  reasons: unknown;
  constraints: unknown;
  required_confirmations: unknown;
  decided_at: Date;
  expires_at: Date | null;
  user_id?: string | null;
  action_request_id?: string | null;
}

type TxClient = Parameters<Parameters<typeof withTransaction>[0]>[0];

async function insertDecision(
  client: TxClient,
  params: { tenantId: string; agentId: string; userId: string; actionRequestId: string; result: PolicyResult },
): Promise<string> {
  const id = newId();
  const ttl = params.result.requiredConfirmations[0]?.ttlSeconds ?? 600;
  const expiresAt =
    params.result.decision === 'deny'
      ? null
      : new Date(Date.now() + (params.result.decision === 'require_confirmation' ? ttl : 900) * 1000);
  await client.query(
    `INSERT INTO policy_decisions(
       id, tenant_id, agent_id, user_id, action_request_id, decision, policy_version,
       reasons, constraints, required_confirmations, expires_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [
      id,
      params.tenantId,
      params.agentId,
      params.userId,
      params.actionRequestId,
      params.result.decision,
      params.result.policyVersion,
      JSON.stringify(params.result.reasons),
      JSON.stringify(params.result.constraints),
      JSON.stringify(params.result.requiredConfirmations),
      expiresAt,
    ],
  );
  return id;
}

type DenyOutcome = { kind: 'denied'; message: string };

/**
 * A1：策略拒绝必须在事务内“落库后正常返回”，由调用方在事务外抛 POLICY_DENIED。
 * 不能在事务内直接 throw，否则 withTransaction 会回滚 denied 状态、审计与事件。
 */
async function persistDeny(
  client: TxClient,
  opts: {
    tenantId: string;
    agentId: string;
    userId: string;
    actionId: string;
    expectedVersion: number;
    decisionId?: string | null;
    auditAction: 'action.confirm' | 'action.execute';
    message: string;
    correlationId?: string | null;
  },
): Promise<DenyOutcome> {
  const upd = await client.query(
    `UPDATE action_requests
        SET state='denied', expires_at=NULL, version=version+1, updated_at=now()
      WHERE id=$1 AND tenant_id=$2 AND state IN ('proposed','authorized') AND version=$3`,
    [opts.actionId, opts.tenantId, opts.expectedVersion],
  );
  if ((upd.rowCount ?? 0) === 0) {
    throw AppError.conflict('VERSION_CONFLICT', '动作版本冲突，请刷新');
  }
  await appendEvent(client, {
    tenantId: opts.tenantId,
    agentId: opts.agentId,
    userId: opts.userId,
    correlationId: opts.correlationId ?? null,
    eventType: 'action.denied',
    aggregateType: 'action_request',
    aggregateId: opts.actionId,
    aggregateVersion: opts.expectedVersion + 1,
    idempotencyKey: `action-denied:${opts.actionId}:${opts.expectedVersion}`,
    payload: { decisionId: opts.decisionId ?? null, reason: opts.message },
  });
  await writeAudit(client, {
    tenantId: opts.tenantId,
    actorType: 'user',
    actorId: opts.userId,
    action: opts.auditAction,
    targetType: 'action_request',
    targetId: opts.actionId,
    decisionId: opts.decisionId ?? undefined,
    outcome: 'denied',
    reasonCode: 'POLICY_DENIED',
    correlationId: opts.correlationId ?? null,
  });
  return { kind: 'denied', message: opts.message };
}

/** 根据策略决策得出初始动作状态（FIX-03）：deny 直接进入 denied 终态，绝不进入可确认状态。 */
export function stateForDecision(decision: PolicyResult['decision']): 'authorized' | 'proposed' | 'denied' {
  if (decision === 'deny') return 'denied';
  if (decision === 'require_confirmation') return 'proposed';
  return 'authorized';
}

/**
 * 从模型文本解析 ActionProposal（FIX-21）：仅接受 ```action-proposal 围栏或
 * <action_proposal> 标签中的严格 JSON；schema 只允许 toolName/arguments/rationale/evidenceRefs，
 * 模型自报的 impactLevel 一律忽略（真实 impact 由服务端工具注册表决定）。
 */
export function parseActionProposals(text: string): {
  toolName: string;
  arguments: Record<string, unknown>;
  rationale: string;
  evidenceRefs: string[];
}[] {
  const raws: string[] = [];
  const fence = /```action-proposal\s*\n([\s\S]*?)```/gi;
  let m: RegExpExecArray | null;
  while ((m = fence.exec(text)) !== null) raws.push(m[1]!);
  const tag = /<action_proposal>([\s\S]*?)<\/action_proposal>/gi;
  while ((m = tag.exec(text)) !== null) raws.push(m[1]!);

  const out: {
    toolName: string;
    arguments: Record<string, unknown>;
    rationale: string;
    evidenceRefs: string[];
  }[] = [];
  for (const raw of raws.slice(0, 3)) {
    let json: unknown;
    try {
      json = JSON.parse(raw.trim());
    } catch {
      continue;
    }
    const parsed = actionProposalSchema.safeParse(json);
    if (!parsed.success) continue;
    out.push({
      toolName: parsed.data.toolName,
      arguments: parsed.data.arguments,
      rationale: parsed.data.rationale,
      evidenceRefs: parsed.data.evidenceRefs,
    });
  }
  return out;
}

/** 提案核心（可在调用方事务内复用，不改变 Policy/幂等/确认语义）。 */
export async function proposeActionInTx(
  client: TxClient,
  tenantId: string,
  agentId: string,
  actor: Actor,
  input: {
    toolName: string;
    arguments: Record<string, unknown>;
    rationale?: string;
    evidenceRefs?: string[];
    goalId?: string;
    /** 可选幂等键：同键重试返回既有 ActionRequest，不重复评估/落库。 */
    idempotencyKey?: string;
  },
  now?: Date,
) {
  const tool = getTool(input.toolName);
  if (!tool) {
    throw new AppError('POLICY_DENIED', `未知或未授权工具：${input.toolName.slice(0, 80)}`);
  }
  const parsed = tool.parameters.safeParse(input.arguments);
  if (!parsed.success) throw AppError.validation('工具参数不合法', parsed.error.issues);

  const argsHash = hashArguments(parsed.data as Record<string, unknown>);
  const idempotencyKey = (input.idempotencyKey?.trim() || `action:${newId()}`).slice(0, 200);

  // M6：同幂等键直接返回既有请求（Job 重试不重复建 Action）。
  if (input.idempotencyKey) {
    const existed = await client.query(
      `SELECT ${ACTION_COLUMNS} FROM action_requests WHERE tenant_id=$1 AND idempotency_key=$2 LIMIT 1`,
      [tenantId, idempotencyKey],
    );
    if (existed.rows[0]) {
      let policy: PolicyResult = {
        decision: 'deny',
        policyVersion: 'unknown',
        reasons: [],
        constraints: {},
        requiredConfirmations: [],
      };
      const decisions = await client.query(
        `SELECT ${DECISION_COLUMNS} FROM policy_decisions WHERE tenant_id=$1 AND id=$2 LIMIT 1`,
        [tenantId, existed.rows[0].policy_decision_id],
      );
      const d = decisions.rows[0] as Record<string, unknown> | undefined;
      if (d) {
        policy = {
          decision: d.decision as PolicyResult['decision'],
          policyVersion: String(d.policy_version),
          reasons: (d.reasons ?? []) as PolicyResult['reasons'],
          constraints: (d.constraints ?? []) as PolicyResult['constraints'],
          requiredConfirmations: (d.required_confirmations ?? []) as PolicyResult['requiredConfirmations'],
        };
      }
      return {
        request: camelRow(existed.rows[0] as Record<string, unknown>),
        policy,
        duplicate: true,
      };
    }
  }
  // M5.6：关联目标必须属于当前租户/Agent，且是该用户的 Goal 或 Agent 级 Goal。
  let goalId: string | null = null;
  if (input.goalId) {
    const g = await client.query(
      `SELECT id FROM goals
       WHERE id=$1 AND tenant_id=$2 AND agent_id=$3 AND deleted_at IS NULL
         AND (user_id=$4 OR user_id IS NULL)`,
      [input.goalId, tenantId, agentId, actor.userId],
    );
    if (!g.rows[0]) throw AppError.validation('关联目标不存在或无权访问');
    goalId = input.goalId;
  }
  const actionId = newId();
  const policy = evaluatePolicy({ toolName: input.toolName, arguments: parsed.data });
  const decisionId = await insertDecision(client, {
    tenantId,
    agentId,
    userId: actor.userId,
    actionRequestId: actionId,
    result: policy,
  });

  const state = stateForDecision(policy.decision);
  const ttl = policy.requiredConfirmations[0]?.ttlSeconds ?? 600;
  const anchor = now ?? new Date();
  const expiresAt =
    state === 'denied' ? null : new Date(anchor.getTime() + (state === 'proposed' ? ttl : 900) * 1000);

  const { rows } = await client.query(
    `INSERT INTO action_requests(
       id, tenant_id, agent_id, user_id, goal_id, tool_name, arguments, args_hash,
       impact_level, rationale, evidence_refs, policy_decision_id,
       idempotency_key, state, expires_at
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
     RETURNING ${ACTION_COLUMNS}`,
    [
      actionId,
      tenantId,
      agentId,
      actor.userId,
      goalId,
      input.toolName,
      JSON.stringify(parsed.data),
      argsHash,
      tool.impactLevel,
      input.rationale ?? '',
      JSON.stringify(input.evidenceRefs ?? []),
      decisionId,
      idempotencyKey,
      state,
      expiresAt,
    ],
  );

  await appendEvent(client, {
    tenantId,
    agentId,
    userId: actor.userId,
    correlationId: actor.correlationId ?? null,
    eventType: 'action.requested',
    aggregateType: 'action_request',
    aggregateId: actionId,
    aggregateVersion: 1,
    idempotencyKey: `action-requested:${actionId}`,
    payload: { toolName: input.toolName, decision: policy.decision, state },
  });
  if (state === 'denied') {
    await appendEvent(client, {
      tenantId,
      agentId,
      userId: actor.userId,
      correlationId: actor.correlationId ?? null,
      eventType: 'action.denied',
      aggregateType: 'action_request',
      aggregateId: actionId,
      aggregateVersion: 1,
      idempotencyKey: `action-denied:${actionId}`,
      payload: { toolName: input.toolName, reasonCode: policy.reasons[0]?.code ?? 'POLICY_DENIED' },
    });
  }
  await writeAudit(client, {
    tenantId,
    actorType: actor.actorType ?? 'user',
    actorId: actor.userId,
    action: 'action.propose',
    targetType: 'action_request',
    targetId: actionId,
    decisionId,
    outcome: state === 'denied' ? 'denied' : 'success',
    reasonCode: policy.reasons[0]?.code,
    correlationId: actor.correlationId ?? null,
    metadata: { toolName: input.toolName, impact: tool.impactLevel, decision: policy.decision },
  });

  return { request: camelRow(rows[0] as Record<string, unknown>), policy, duplicate: false };
}

/** 提案：校验工具/参数 → 评估策略 → 落 ActionRequest 与 PolicyDecision（文档 10.4 / FIX-03）。 */
export async function proposeAction(
  tenantId: string,
  agentId: string,
  actor: Actor,
  input: {
    toolName: string;
    arguments: Record<string, unknown>;
    rationale?: string;
    evidenceRefs?: string[];
    goalId?: string;
    /** 可选幂等键：同键重试返回既有 ActionRequest，不重复评估/落库。 */
    idempotencyKey?: string;
  },
) {
  return withTransaction((client) => proposeActionInTx(client, tenantId, agentId, actor, input));
}

async function decorateActions(tenantId: string, actions: Record<string, unknown>[]) {
  const ids = actions.map((a) => String(a.id));
  if (ids.length === 0) return [];
  const decisionIds = actions.map((a) => a.policyDecisionId).filter((x): x is string => typeof x === 'string');
  const [decisions, results] = await Promise.all([
    decisionIds.length
      ? query(
          `SELECT ${DECISION_COLUMNS} FROM policy_decisions
           WHERE tenant_id=$1 AND id = ANY($2::uuid[])`,
          [tenantId, decisionIds],
        )
      : Promise.resolve({ rows: [] as Record<string, unknown>[] }),
    query(
      `SELECT ${RESULT_COLUMNS}, action_request_id FROM action_results
       WHERE tenant_id=$1 AND action_request_id = ANY($2::uuid[])
       ORDER BY created_at ASC`,
      [tenantId, ids],
    ),
  ]);
  const decisionMap = new Map(
    camelRows(decisions.rows).map((d) => [String(d.id), d]),
  );
  const resultMap = new Map<string, Record<string, unknown>[]>();
  for (const r of camelRows(results.rows)) {
    const key = String(r.actionRequestId);
    const list = resultMap.get(key) ?? [];
    const { actionRequestId: _omit, ...rest } = r as Record<string, unknown>;
    list.push(rest);
    resultMap.set(key, list);
  }
  return actions.map((a) => {
    const results = resultMap.get(String(a.id)) ?? [];
    return {
      ...a,
      decision: a.policyDecisionId ? decisionMap.get(String(a.policyDecisionId)) ?? null : null,
      results,
      latestResult: results.length ? results[results.length - 1] : null,
    };
  });
}

export async function getAction(tenantId: string, userId: string, actionId: string) {
  const { rows } = await query(
    `SELECT * FROM action_requests WHERE id=$1 AND tenant_id=$2 AND user_id=$3`,
    [actionId, tenantId, userId],
  );
  if (!rows[0]) throw AppError.notFound('动作不存在');
  const action = camelRow(rows[0]);
  let decision: Record<string, unknown> | null = null;
  if (action.policyDecisionId) {
    const d = await query(
      `SELECT ${DECISION_COLUMNS} FROM policy_decisions WHERE id=$1 AND tenant_id=$2`,
      [action.policyDecisionId, tenantId],
    );
    decision = d.rows[0] ? camelRow(d.rows[0]) : null;
  }
  const results = await query(
    `SELECT ${RESULT_COLUMNS} FROM action_results
     WHERE action_request_id=$1 AND tenant_id=$2 ORDER BY created_at`,
    [actionId, tenantId],
  );
  const camelResults = camelRows(results.rows);
  return {
    request: action,
    decision,
    results: camelResults,
    latestResult: camelResults.length ? camelResults[camelResults.length - 1] : null,
  };
}

export async function listActions(tenantId: string, userId: string, stateFilter?: string) {
  const params: unknown[] = [tenantId, userId];
  let where = '';
  if (stateFilter) {
    where = 'AND state=$3';
    params.push(stateFilter);
  }
  const { rows } = await query(
    `SELECT ${ACTION_COLUMNS} FROM action_requests
     WHERE tenant_id=$1 AND user_id=$2 ${where}
     ORDER BY created_at DESC LIMIT 200`,
    params,
  );
  return decorateActions(tenantId, camelRows(rows));
}

/** Phase 6：供 Chat 轮询最近的 expression.play 成功结果（仅当前用户）。 */
export async function listRecentExpressionEffects(
  tenantId: string,
  userId: string,
  agentId: string,
  since?: string | null,
  limit = 3,
) {
  const safeLimit = Math.max(1, Math.min(20, Math.trunc(limit || 3)));
  const params: unknown[] = [tenantId, userId, agentId];
  let where = '';
  if (since && !Number.isNaN(Date.parse(since))) {
    params.push(new Date(since));
    where = 'AND r.created_at > $4';
  }
  const { rows } = await query(
    `SELECT r.id, r.action_request_id, r.status, r.output_summary, r.created_at
     FROM action_results r
     JOIN action_requests a ON a.id = r.action_request_id AND a.tenant_id = r.tenant_id
     WHERE r.tenant_id=$1 AND a.user_id=$2 AND a.agent_id=$3 AND a.tool_name='expression.play' AND r.status='succeeded'
       ${where}
     ORDER BY r.created_at DESC LIMIT ${safeLimit}`,
    params,
  );
  return camelRows(rows).reverse();
}

/** 用户确认（FIX-03）：只允许 proposed + require_confirmation 决策，且必须绑定当前参数哈希/版本/有效期。 */
export async function confirmAction(
  tenantId: string,
  userId: string,
  actionId: string,
  argsHash: string,
  expectedVersion: number,
  correlationId?: string,
) {
  const result = await withTransaction(async (client): Promise<
    { kind: 'ok'; request: Record<string, unknown> } | DenyOutcome
  > => {
    const cur = await client.query<ActionRow>(
      `SELECT * FROM action_requests WHERE id=$1 AND tenant_id=$2 AND user_id=$3 FOR UPDATE`,
      [actionId, tenantId, userId],
    );
    const action = cur.rows[0];
    if (!action) throw AppError.notFound('动作不存在');
    if (action.version !== expectedVersion) {
      throw AppError.conflict('VERSION_CONFLICT', '动作版本冲突，请刷新');
    }
    if (action.state === 'denied') {
      throw new AppError('POLICY_DENIED', '该动作已被策略拒绝，不能确认');
    }
    if (action.state !== 'proposed') {
      throw AppError.conflict('VERSION_CONFLICT', `当前状态 ${action.state} 不可确认`);
    }
    if (action.args_hash !== argsHash) {
      throw new AppError('POLICY_DENIED', '参数已变化，原确认无效，请重新确认');
    }
    if (action.expires_at && new Date(action.expires_at).getTime() < Date.now()) {
      throw new AppError('EXPIRED', '确认已过期，请重新发起');
    }

    const decRes = action.policy_decision_id
      ? await client.query<DecisionRow>(
          `SELECT * FROM policy_decisions WHERE id=$1 AND tenant_id=$2 FOR SHARE`,
          [action.policy_decision_id, tenantId],
        )
      : { rows: [] as DecisionRow[] };
    const decision = decRes.rows[0];
    if (!decision) throw new AppError('POLICY_DENIED', '缺少策略决策，不能确认');
    if (decision.decision === 'deny') {
      return persistDeny(client, {
        tenantId,
        agentId: action.agent_id,
        userId,
        actionId,
        expectedVersion,
        decisionId: decision.id,
        auditAction: 'action.confirm',
        message: '策略决策为拒绝，不能确认',
        correlationId,
      });
    }
    if (decision.decision !== 'require_confirmation') {
      throw new AppError('POLICY_DENIED', `当前决策为 ${decision.decision}，无需人工确认`);
    }
    if (decision.expires_at && new Date(decision.expires_at).getTime() < Date.now()) {
      throw new AppError('EXPIRED', '策略决策已过期，请重新评估后再确认');
    }
    if (decision.user_id && decision.user_id !== userId) {
      throw new AppError('FORBIDDEN', '该决策不属于当前用户');
    }

    // 执行时策略复核：即使确认，策略引擎（当前版本）给出 deny 仍拒绝。
    const fresh = evaluatePolicy({
      toolName: action.tool_name,
      arguments: action.arguments,
      hasUserConfirmation: true,
    });
    if (fresh.decision === 'deny') {
      return persistDeny(client, {
        tenantId,
        agentId: action.agent_id,
        userId,
        actionId,
        expectedVersion,
        decisionId: decision.id,
        auditAction: 'action.confirm',
        message: `策略已拒绝：${fresh.reasons[0]?.message ?? '高风险操作'}`,
        correlationId,
      });
    }

    const { rows } = await client.query(
      `UPDATE action_requests
       SET confirmed_by_user_id=$4, confirmed_at=now(), state='authorized',
           version=version+1, updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND version=$3 AND state='proposed'
       RETURNING ${ACTION_COLUMNS}`,
      [actionId, tenantId, expectedVersion, userId],
    );
    if ((rows.length ?? 0) === 0) throw AppError.conflict('VERSION_CONFLICT', '动作版本冲突，请刷新');

    await appendEvent(client, {
      tenantId,
      agentId: action.agent_id,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'action.confirmed',
      aggregateType: 'action_request',
      aggregateId: actionId,
      aggregateVersion: expectedVersion + 1,
      idempotencyKey: `action-confirmed:${actionId}:${expectedVersion}`,
      payload: { argsHash, decisionId: decision.id },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'action.confirm',
      targetType: 'action_request',
      targetId: actionId,
      decisionId: decision.id,
      outcome: 'success',
      correlationId: correlationId ?? null,
    });
    return { kind: 'ok' as const, request: camelRow(rows[0] as Record<string, unknown>) };
  });
  if (result.kind === 'denied') throw new AppError('POLICY_DENIED', result.message);
  return result.request;
}

/**
 * 重新评估动作策略（POST /actions/:id/authorize）：仅 proposed 可重评；
 * 生成新的 PolicyDecision 并按决策更新状态（deny → denied，allow → authorized）。
 */
export async function authorizeAction(
  tenantId: string,
  agentId: string,
  actor: Actor,
  actionId: string,
) {
  return withTransaction(async (client) => {
    const cur = await client.query<ActionRow>(
      `SELECT * FROM action_requests WHERE id=$1 AND tenant_id=$2 AND user_id=$3 FOR UPDATE`,
      [actionId, tenantId, actor.userId],
    );
    const action = cur.rows[0];
    if (!action) throw AppError.notFound('动作不存在');
    if (action.agent_id !== agentId) throw new AppError('FORBIDDEN', '动作不属于当前 Agent');
    if (action.state !== 'proposed') {
      throw AppError.conflict('VERSION_CONFLICT', `当前状态 ${action.state} 不可重新评估`);
    }
    const fresh = evaluatePolicy({ toolName: action.tool_name, arguments: action.arguments });
    const decisionId = await insertDecision(client, {
      tenantId,
      agentId,
      userId: actor.userId,
      actionRequestId: actionId,
      result: fresh,
    });
    const nextState = stateForDecision(fresh.decision);
    const ttl = fresh.requiredConfirmations[0]?.ttlSeconds ?? 600;
    const expiresAt =
      nextState === 'denied' ? null : new Date(Date.now() + (nextState === 'proposed' ? ttl : 900) * 1000);
    const upd = await client.query(
      `UPDATE action_requests
       SET policy_decision_id=$4, state=$5, expires_at=$6, version=version+1, updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND version=$3 AND state='proposed'
       RETURNING ${ACTION_COLUMNS}`,
      [actionId, tenantId, action.version, decisionId, nextState, expiresAt],
    );
    if ((upd.rowCount ?? 0) === 0) throw AppError.conflict('VERSION_CONFLICT', '动作版本冲突');
    await appendEvent(client, {
      tenantId,
      agentId,
      userId: actor.userId,
      correlationId: actor.correlationId ?? null,
      eventType: nextState === 'denied' ? 'action.denied' : 'action.authorized',
      aggregateType: 'action_request',
      aggregateId: actionId,
      aggregateVersion: action.version + 1,
      payload: { decision: fresh.decision, decisionId, state: nextState },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'action.authorize',
      targetType: 'action_request',
      targetId: actionId,
      decisionId,
      outcome: nextState === 'denied' ? 'denied' : 'success',
      reasonCode: fresh.reasons[0]?.code,
      correlationId: actor.correlationId ?? null,
    });
    return { request: camelRow(upd.rows[0] as Record<string, unknown>), policy: fresh };
  });
}

/** 取消（用户主动）：仅 proposed / authorized 可取消，写事件与审计（FIX-18）。 */
export async function cancelAction(
  tenantId: string,
  userId: string,
  actionId: string,
  correlationId?: string,
) {
  return withTransaction(async (client) => {
    const cur = await client.query<ActionRow>(
      `SELECT * FROM action_requests WHERE id=$1 AND tenant_id=$2 AND user_id=$3 FOR UPDATE`,
      [actionId, tenantId, userId],
    );
    const action = cur.rows[0];
    if (!action) throw AppError.notFound('动作不存在');
    if (!['proposed', 'authorized'].includes(action.state)) {
      throw AppError.conflict('VERSION_CONFLICT', `当前状态 ${action.state} 不可取消`);
    }
    const upd = await client.query(
      `UPDATE action_requests SET state='cancelled', version=version+1, updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND version=$3 AND state IN ('proposed','authorized')
       RETURNING ${ACTION_COLUMNS}`,
      [actionId, tenantId, action.version],
    );
    if ((upd.rowCount ?? 0) === 0) throw AppError.conflict('VERSION_CONFLICT', '动作版本冲突');
    await appendEvent(client, {
      tenantId,
      agentId: action.agent_id,
      userId,
      correlationId: correlationId ?? null,
      eventType: 'action.cancelled',
      aggregateType: 'action_request',
      aggregateId: actionId,
      aggregateVersion: action.version + 1,
      idempotencyKey: `action-cancelled:${actionId}:${action.version}`,
      payload: { fromState: action.state, reason: 'user_cancelled' },
    });
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'action.cancel',
      targetType: 'action_request',
      targetId: actionId,
      outcome: 'success',
      correlationId: correlationId ?? null,
      metadata: { fromState: action.state },
    });
    return camelRow(upd.rows[0] as Record<string, unknown>);
  });
}

interface IdemRow {
  idempotency_key: string;
  request_hash: string;
  action_request_id: string;
  response: Record<string, unknown> | null;
}

/**
 * 执行动作（FIX-02/03/15/18）：
 * - 幂等键：Idempotency-Key 同键同请求返回原结果，同键不同请求 409 IDEMPOTENCY_CONFLICT；
 * - 原子领取：UPDATE ... WHERE state='authorized' 检查 rowCount，并发只有一个成功；
 * - 执行前复核策略/同意/确认绑定/有效期；
 * - 终态写回带 `WHERE state='executing' AND version=...` 围栏；结果未知不自动重试；
 * - 工具调用在数据库事务之外。
 */
export async function executeAction(
  tenantId: string,
  agentId: string,
  actor: Actor,
  actionId: string,
) {
  const pre = await query<{ tool_name: string }>(
    `SELECT tool_name FROM action_requests WHERE id=$1 AND tenant_id=$2 AND user_id=$3`,
    [actionId, tenantId, actor.userId],
  );
  if (!pre.rows[0]) throw AppError.notFound('动作不存在');
  const tool = getTool(pre.rows[0].tool_name);
  if (!tool) throw new AppError('POLICY_DENIED', '工具已下线或不在白名单');

  const idemKey = actor.idempotencyKey?.trim() || null;
  const requestHash = sha256Hex(`${actionId}:${agentId}:${actor.userId}:execute`);

  const insertIdem = async (client: TxClient): Promise<boolean> => {
    const ins = await client.query(
      `INSERT INTO action_idempotency_keys(tenant_id, user_id, idempotency_key, request_hash, action_request_id)
       VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (tenant_id, user_id, idempotency_key) DO NOTHING
       RETURNING idempotency_key`,
      [tenantId, actor.userId, idemKey, requestHash, actionId],
    );
    return (ins.rowCount ?? 0) > 0;
  };

  // A1/A3：所有状态校验、策略复核、consent 复核与幂等键领取都在同一持锁事务内完成。
  const claim = await withTransaction(async (client) => {
    const cur = await client.query<ActionRow>(
      `SELECT * FROM action_requests WHERE id=$1 AND tenant_id=$2 AND user_id=$3 FOR UPDATE`,
      [actionId, tenantId, actor.userId],
    );
    const action = cur.rows[0];
    if (!action) throw AppError.notFound('动作不存在');
    if (action.agent_id !== agentId) throw new AppError('FORBIDDEN', '动作不属于当前 Agent');

    // A7：成功、失败与只读超时都是已落库的终态；同一主体/动作/请求哈希（同键）重放时
    // 优先返回已保存的结果，绝不再次调用工具。结果未知仍走下方人工对账分支。
    if (['succeeded', 'failed', 'timed_out'].includes(action.state)) {
      const prior = await client.query<Record<string, unknown>>(
        `SELECT ${RESULT_COLUMNS} FROM action_results
         WHERE action_request_id=$1 AND tenant_id=$2 ORDER BY created_at DESC LIMIT 1`,
        [actionId, tenantId],
      );
      const savedPayload = {
        idempotentReplay: true,
        result: prior.rows[0] ? camelRow(prior.rows[0]) : null,
        request: camelRow({ ...action }),
      };
      if (idemKey) {
        const existing = await client.query<IdemRow>(
          `SELECT * FROM action_idempotency_keys
           WHERE tenant_id=$1 AND user_id=$2 AND idempotency_key=$3 FOR UPDATE`,
          [tenantId, actor.userId, idemKey],
        );
        if (existing.rows[0]) {
          if (existing.rows[0].request_hash !== requestHash || existing.rows[0].action_request_id !== actionId) {
            throw AppError.conflict('IDEMPOTENCY_CONFLICT', '同一 Idempotency-Key 被用于不同的请求');
          }
          const stored = existing.rows[0].response;
          const payload = stored ? { ...stored, idempotentReplay: true } : savedPayload;
          if (!stored) {
            await client.query(
              `UPDATE action_idempotency_keys SET response=$4
               WHERE tenant_id=$1 AND user_id=$2 AND idempotency_key=$3`,
              [tenantId, actor.userId, idemKey, JSON.stringify(savedPayload)],
            );
          }
          return { kind: 'replay' as const, payload };
        }
        // 该终态动作首次遇到此执行键：补记幂等行并保存同一终态响应（不重新执行工具）。
        await insertIdem(client);
        await client.query(
          `UPDATE action_idempotency_keys SET response=$4
           WHERE tenant_id=$1 AND user_id=$2 AND idempotency_key=$3`,
          [tenantId, actor.userId, idemKey, JSON.stringify(savedPayload)],
        );
      }
      return { kind: 'replay' as const, payload: savedPayload };
    }
    if (action.state === 'unknown_external_outcome') {
      throw new AppError('EXPIRED', '该动作结果未知，需人工对账，不能自动重试');
    }
    if (action.state !== 'authorized') {
      throw new AppError('POLICY_DENIED', `动作尚未授权或确认（当前状态：${action.state}）`);
    }
    if (action.expires_at && new Date(action.expires_at).getTime() < Date.now()) {
      throw new AppError('EXPIRED', '授权已过期');
    }

    // 执行时策略复核（当前策略版本 + 是否已确认）。
    const fresh = evaluatePolicy({
      toolName: action.tool_name,
      arguments: action.arguments,
      hasUserConfirmation: !!action.confirmed_at,
    });
    if (fresh.decision === 'deny') {
      return persistDeny(client, {
        tenantId,
        agentId,
        userId: actor.userId,
        actionId,
        expectedVersion: action.version,
        decisionId: action.policy_decision_id,
        auditAction: 'action.execute',
        message: `策略拒绝执行：${fresh.reasons[0]?.message ?? '高风险操作'}`,
        correlationId: actor.correlationId,
      });
    }
    if (fresh.decision === 'require_confirmation') {
      const confirmedByOwner =
        !!action.confirmed_at && action.confirmed_by_user_id === actor.userId && action.args_hash === hashArguments(action.arguments);
      if (!confirmedByOwner) {
        throw new AppError('POLICY_DENIED', '该动作需要用户确认后才能执行');
      }
    }

    // A3：consent 在持有行锁的 claim 事务内复核，避免预检后被撤销的 TOCTOU。
    if (tool.requiredConsentScope) {
      await assertScopeConsent(tenantId, actor.userId, tool.requiredConsentScope, {}, client);
    }

    // S6：公开草稿执行前复核（版本、内容摘要、有效期、审批绑定）；不一致直接失效并拒绝执行。
    if (action.tool_name === 'social.publish') {
      const args = (action.arguments ?? {}) as Record<string, unknown>;
      const draftId = typeof args.draftId === 'string' ? args.draftId : '';
      const draftVersion = Number(args.version);
      const contentHash = typeof args.contentHash === 'string' ? args.contentHash : '';
      const draftRes = await client.query<Record<string, unknown>>(
        `SELECT * FROM social_drafts WHERE tenant_id=$1 AND user_id=$2 AND id=$3 FOR UPDATE`,
        [tenantId, actor.userId, draftId],
      );
      const draft = draftRes.rows[0];
      let reason: string | null = null;
      if (!draft) reason = '草稿不存在';
      else if (Number(draft.version) !== draftVersion) reason = '草稿版本已变化，旧审批失效';
      else if (String(draft.content_hash ?? '') !== contentHash) reason = '草稿内容摘要已变化，旧审批失效';
      else if (draft.expires_at && new Date(String(draft.expires_at)).getTime() < Date.now()) reason = '草稿已过期';
      else if (draft.approval_action_id && String(draft.approval_action_id) !== actionId) reason = '审批动作与草稿当前绑定不一致';
      else if (!['pending_confirmation', 'approved'].includes(String(draft.state ?? ''))) reason = `草稿当前状态 ${String(draft.state ?? '')} 不可外发`;
      if (!reason && draft) {
        // FIX-057 / FIX-058：复用统一权限门与审批快照/全局暂停复核，避免执行器各自实现导致漏检。
        const { verifyDraftForDispatch } = await import('../domain/social-service.js');
        const verdict = await verifyDraftForDispatch(tenantId, actor.userId, draftId, draftVersion, contentHash);
        if (!verdict.ok) reason = `统一复核未通过（${verdict.reason}）`;
      }
      if (reason) {
        if (draft) {
          await client.query(
            `UPDATE social_drafts
             SET state = CASE WHEN expires_at IS NOT NULL AND expires_at < now() THEN 'expired' ELSE 'invalid' END,
                 approval_snapshot = approval_snapshot || $4::jsonb, updated_at=now()
             WHERE tenant_id=$1 AND user_id=$2 AND id=$3`,
            [tenantId, actor.userId, draftId, JSON.stringify({ dispatchBlockedAt: new Date().toISOString(), dispatchBlockedReason: reason })],
          );
        }
        return persistDeny(client, {
          tenantId,
          agentId,
          userId: actor.userId,
          actionId,
          expectedVersion: action.version,
          decisionId: action.policy_decision_id,
          auditAction: 'action.execute',
          message: `公开草稿执行前复核失败：${reason}`,
          correlationId: actor.correlationId,
        });
      }
    }

    if (idemKey) {
      const inserted = await insertIdem(client);
      if (!inserted) {
        const again = await client.query<IdemRow>(
          `SELECT * FROM action_idempotency_keys
           WHERE tenant_id=$1 AND user_id=$2 AND idempotency_key=$3 FOR UPDATE`,
          [tenantId, actor.userId, idemKey],
        );
        const row = again.rows[0]!;
        if (row.request_hash !== requestHash) {
          throw AppError.conflict('IDEMPOTENCY_CONFLICT', '同一 Idempotency-Key 被用于不同的请求');
        }
        if (row.response) {
          return {
            kind: 'replay' as const,
            payload: { ...row.response, idempotentReplay: true },
          };
        }
        const act = await client.query<{ state: string }>(
          `SELECT state FROM action_requests WHERE id=$1 AND tenant_id=$2`,
          [row.action_request_id, tenantId],
        );
        if (act.rows[0]?.state === 'executing') {
          throw AppError.conflict('VERSION_CONFLICT', '同一 Idempotency-Key 的请求正在处理中');
        }
        // 崩溃/超时对账后遗留的悬空幂等行：删除后当前请求重新 claim。
        await client.query(
          `DELETE FROM action_idempotency_keys
           WHERE tenant_id=$1 AND user_id=$2 AND idempotency_key=$3 AND response IS NULL`,
          [tenantId, actor.userId, idemKey],
        );
        if (!(await insertIdem(client))) {
          throw AppError.conflict('VERSION_CONFLICT', '同一 Idempotency-Key 的请求正在处理中');
        }
      }
    }

    const upd = await client.query<{ version: number }>(
      `UPDATE action_requests
       SET state='executing', executing_started_at=now(), executing_by=$4,
           version=version+1, updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND state='authorized' AND version=$3
       RETURNING version`,
      [actionId, tenantId, action.version, `worker:${process.pid}`],
    );
    if ((upd.rowCount ?? 1) === 0) {
      throw AppError.conflict('VERSION_CONFLICT', '动作已被其他请求领取执行');
    }
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'action.execute_started',
      targetType: 'action_request',
      targetId: actionId,
      outcome: 'success',
      correlationId: actor.correlationId ?? null,
    });
    return {
      kind: 'claimed' as const,
      action,
      executingVersion: upd.rows[0]!.version,
    };
  });

  if (claim.kind === 'replay') return claim.payload;
  if (claim.kind === 'denied') throw new AppError('POLICY_DENIED', claim.message);

  const { action, executingVersion } = claim;
  const startedAt = new Date();
  let status: 'succeeded' | 'failed' | 'timed_out' | 'unknown_external_outcome';
  let output: Record<string, unknown> = {};
  let errorCode: string | null = null;
  let retryable = false;

  try {
    const data = await tool!.execute(action.arguments, {
      tenantId,
      userId: actor.userId,
      agentId,
      correlationId: actor.correlationId ?? null,
      decisionId: action.policy_decision_id,
      actionRequestId: actionId,
    });
    status = 'succeeded';
    output = { summary: data };
  } catch (err) {
    const code = err instanceof AppError ? err.code : 'EXECUTION_ERROR';
    errorCode = code;
    retryable = err instanceof AppError ? err.retryable : false;
    const timedOut = code === 'PROVIDER_TIMEOUT' || code === 'UNKNOWN_EXTERNAL_OUTCOME';
    // 只读工具幂等，超时可安全重试；非幂等外部动作超时进入 unknown，禁止自动重试（GS-010）。
    status =
      timedOut && tool!.impactLevel !== 'read_only'
        ? 'unknown_external_outcome'
        : timedOut
          ? 'timed_out'
          : 'failed';
    output = { message: err instanceof Error ? err.message.slice(0, 500) : '执行失败' };
  }

  const resultId = newId();
  const finalize = await withTransaction(async (client) => {
    // 终态写回带围栏：仅当仍处于 executing 且版本未被对账任务改写。
    const upd = await client.query(
      `UPDATE action_requests
       SET state=$4, version=version+1, updated_at=now()
       WHERE id=$1 AND tenant_id=$2 AND state='executing' AND version=$3
       RETURNING ${ACTION_COLUMNS}`,
      [actionId, tenantId, executingVersion, status],
    );
    if ((upd.rowCount ?? 0) === 0) {
      await writeAudit(client, {
        tenantId,
        actorType: 'system',
        actorId: 'actions',
        action: 'action.execute_fenced',
        targetType: 'action_request',
        targetId: actionId,
        outcome: 'failure',
        reasonCode: 'EXECUTING_STATE_CHANGED',
        correlationId: actor.correlationId ?? null,
        metadata: { attemptedStatus: status, errorCode },
      });
      return {
        fenced: true as const,
        payload: {
          idempotentReplay: false,
          conflict: true,
          message: '动作执行期间状态已被对账任务变更，结果未覆盖，请刷新查看最新状态',
        },
      };
    }
    await client.query(
      `INSERT INTO action_results(
         id, tenant_id, action_request_id, status, output_summary, error_code,
         retryable, started_at, completed_at
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,now())`,
      [resultId, tenantId, actionId, status, JSON.stringify(output), errorCode, retryable, startedAt],
    );
    await appendEvent(client, {
      tenantId,
      agentId,
      userId: actor.userId,
      correlationId: actor.correlationId ?? null,
      eventType: status === 'succeeded' ? 'action.succeeded' : 'action.failed',
      aggregateType: 'action_request',
      aggregateId: actionId,
      aggregateVersion: executingVersion + 1,
      idempotencyKey: `action-result:${actionId}:${executingVersion}`,
      payload: { status, errorCode, resultId },
    });
    if (status === 'unknown_external_outcome') {
      await appendEvent(client, {
        tenantId,
        agentId,
        userId: actor.userId,
        correlationId: actor.correlationId ?? null,
        eventType: 'action.reconcile_required',
        aggregateType: 'action_request',
        aggregateId: actionId,
        aggregateVersion: executingVersion + 1,
        idempotencyKey: `action-reconcile-required:${actionId}:${executingVersion}`,
        payload: { status, errorCode, resultId },
      });
    }
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: actor.userId,
      action: 'action.execute',
      targetType: 'action_request',
      targetId: actionId,
      outcome: status === 'succeeded' ? 'success' : 'failure',
      reasonCode: errorCode,
      correlationId: actor.correlationId ?? null,
      metadata: { status },
    });
    // S6：动作结果回写草稿状态；模拟投递（delivered=false）只记为 approved，绝不写成 sent。
    if (action.tool_name === 'social.publish') {
      const args = (action.arguments ?? {}) as Record<string, unknown>;
      const draftId = typeof args.draftId === 'string' ? args.draftId : '';
      if (draftId) {
        const summary = (output as { summary?: Record<string, unknown> }).summary ?? {};
        const delivered = summary.delivered === true;
        const draftState =
          status === 'succeeded' ? (delivered ? 'sent' : 'approved') : status === 'unknown_external_outcome' ? 'unknown' : 'failed';
        await client.query(
          `UPDATE social_drafts
           SET state=$4, approval_snapshot = approval_snapshot || $5::jsonb, updated_at=now()
           WHERE tenant_id=$1 AND user_id=$2 AND id=$3`,
          [
            tenantId,
            actor.userId,
            draftId,
            draftState,
            JSON.stringify({
              executedAt: new Date().toISOString(),
              actionResultId: resultId,
              actionStatus: status,
              delivered,
              simulated: summary.simulated === true,
              externalMessageId: summary.externalMessageId ?? null,
            }),
          ],
        );
      }
    }
    const payload = {
      idempotentReplay: false,
      result: { id: resultId, status, outputSummary: output, errorCode, retryable },
      request: camelRow(upd.rows[0] as Record<string, unknown>),
    };
    if (idemKey) {
      await client.query(
        `UPDATE action_idempotency_keys SET response=$4
         WHERE tenant_id=$1 AND user_id=$2 AND idempotency_key=$3`,
        [tenantId, actor.userId, idemKey, JSON.stringify(payload)],
      );
    }
    // M5.6：进入反馈闭环（与终态同一事务入队；unknown_external_outcome 不反馈）。
    if (status !== 'unknown_external_outcome') {
      await enqueueJob(client, {
        tenantId,
        jobType: 'feedback.apply',
        idempotencyKey: `feedback:${actionId}`,
        payload: {
          actionId,
          goalId: action.goal_id ?? null,
          agentId: action.agent_id,
          userId: action.user_id,
          correlationId: actor.correlationId ?? null,
        },
        aggregateId: actionId,
        partitionKey: `action:${actionId}`,
      });
    }
    return { fenced: false as const, payload };
  });

  return finalize.payload;
}

/**
 * executing 超时对账（FIX-02）：避免动作永久停在 executing。
 * - 只读工具（幂等）：回到 authorized 并延长有效期，记录一次 timed_out 结果；
 * - 非只读工具：进入 unknown_external_outcome，禁止自动重试，等待人工对账。
 */
export async function reconcileStaleExecutingActions(
  tenantId: string,
  timeoutSeconds: number,
): Promise<number> {
  return withTransaction(async (client) => {
    const stale = await client.query<ActionRow>(
      `SELECT * FROM action_requests
       WHERE tenant_id=$1 AND state='executing'
         AND COALESCE(executing_started_at, updated_at) < now() - make_interval(secs => $2)
       FOR UPDATE SKIP LOCKED`,
      [tenantId, Math.max(30, timeoutSeconds)],
    );
    let count = 0;
    for (const action of stale.rows) {
      const tool = getTool(action.tool_name);
      const readOnly = tool?.impactLevel === 'read_only';
      const nextState = readOnly ? 'authorized' : 'unknown_external_outcome';
      const upd = await client.query(
        `UPDATE action_requests
         SET state=$3, version=version+1, updated_at=now(),
             executing_started_at=NULL, executing_by=NULL,
             expires_at = CASE WHEN $3='authorized'
               THEN GREATEST(COALESCE(expires_at, now()), now() + interval '5 minutes')
               ELSE expires_at END
         WHERE id=$1 AND tenant_id=$2 AND state='executing'
         RETURNING version`,
        [action.id, tenantId, nextState],
      );
      if ((upd.rowCount ?? 0) === 0) continue;
      // A3：对账后清理该动作遗留的悬空幂等行（response IS NULL），允许只读工具同键重试；
      // 非只读已进入 unknown_external_outcome，重试会命中状态检查返回 EXPIRED，不会重复执行。
      await client.query(
        `DELETE FROM action_idempotency_keys
         WHERE tenant_id=$1 AND action_request_id=$2 AND response IS NULL`,
        [tenantId, action.id],
      );
      await client.query(
        `INSERT INTO action_results(
           id, tenant_id, action_request_id, status, output_summary, error_code,
           retryable, started_at, completed_at
         ) VALUES ($1,$2,$3,'timed_out',$4,'EXECUTING_TIMEOUT',true,$5,now())`,
        [
          newId(),
          tenantId,
          action.id,
          JSON.stringify({ message: `执行超时对账：${nextState}`, reconciled: true }),
          action.updated_at,
        ],
      );
      await appendEvent(client, {
        tenantId,
        agentId: action.agent_id,
        userId: action.user_id,
        eventType: readOnly ? 'action.reauthorized' : 'action.failed',
        aggregateType: 'action_request',
        aggregateId: action.id,
        aggregateVersion: action.version + 1,
        idempotencyKey: readOnly
          ? `action-reauthorized:${action.id}:${action.version}`
          : `action-reconcile:${action.id}:${action.version}`,
        payload: readOnly
          ? { reauthorized: true, newState: nextState, reason: 'executing_timeout' }
          : { reconciled: true, newState: nextState, reason: 'executing_timeout' },
      });
      if (!readOnly) {
        await appendEvent(client, {
          tenantId,
          agentId: action.agent_id,
          userId: action.user_id,
          eventType: 'action.reconcile_required',
          aggregateType: 'action_request',
          aggregateId: action.id,
          aggregateVersion: action.version + 1,
          idempotencyKey: `action-reconcile-required:${action.id}:${action.version}`,
          payload: { reconciled: true, status: 'unknown_external_outcome', reason: 'executing_timeout' },
        });
      }
      await writeAudit(client, {
        tenantId,
        actorType: 'system',
        actorId: 'scheduler',
        action: 'action.reconcile',
        targetType: 'action_request',
        targetId: action.id,
        outcome: 'failure',
        reasonCode: 'EXECUTING_TIMEOUT',
        metadata: { nextState },
      });
      count++;
    }
    return count;
  });
}
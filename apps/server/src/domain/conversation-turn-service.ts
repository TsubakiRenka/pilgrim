import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';

/**
 * M15.5 持久化连续对话协调器。
 * - 数据库为跨进程真实来源；收集窗口内同一会话/scope 新输入并入同一个 turn。
 * - 已开始的 turn 不被输入到达悄悄改写；取消/停止是显式状态迁移，生成流必须周期性检查当前世代。
 * - 窗口仅合并表达时机，不改变来源/可见域/身份，上下文仍由 canonical 消息与会话构建器决定。
 */
export interface TurnRegistration {
  turnId: string;
  generation: number;
  role: 'owner' | 'merged' | 'completed';
  inputMessageIds: string[];
  triggerMessageId: string;
  mergedContent: string;
  assistantMessageId: string | null;
  status: string;
}

interface TurnRow {
  id: string;
  generation: number;
  status: string;
  input_message_ids: unknown;
  owner_message_id: string | null;
  owner_token: string | null;
  assistant_message_id: string | null;
  reason: string | null;
  due_at: string;
  max_due_at: string;
  lease_until: string | null;
  merged_content: string;
}

function toIds(v: unknown): string[] {
  return Array.isArray(v) ? v.map(String) : [];
}
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
export function turnWindowConfig(overrides: { windowMs?: number; maxWaitMs?: number } = {}): { windowMs: number; maxWaitMs: number } {
  const envWindow = process.env.M155_TURN_WINDOW_MS;
  const envMax = process.env.M155_TURN_MAX_WAIT_MS;
  const fallbackWindow = process.env.NODE_ENV === 'test' ? 0 : 800;
  const windowMs = Math.max(0, Number(overrides.windowMs ?? (envWindow !== undefined ? Number(envWindow) : fallbackWindow)));
  const maxWaitMs = Math.max(windowMs, Number(overrides.maxWaitMs ?? (envMax !== undefined ? Number(envMax) : 2500)));
  return { windowMs: Number.isFinite(windowMs) ? windowMs : 800, maxWaitMs: Number.isFinite(maxWaitMs) ? maxWaitMs : 2500 };
}

async function setMessageTurn(tenantId: string, messageId: string, turnId: string, generation: number): Promise<void> {
  await query(`UPDATE messages SET turn_id=$3, turn_generation=$4 WHERE id=$1 AND tenant_id=$2`, [messageId, tenantId, turnId, generation]);
}

export async function registerConversationTurn(input: {
  tenantId: string;
  conversationId: string;
  scopeKey: string;
  messageId: string;
  windowMs?: number;
  maxWaitMs?: number;
}): Promise<TurnRegistration> {
  const { tenantId, conversationId, scopeKey, messageId } = input;
  const { windowMs, maxWaitMs } = turnWindowConfig(input);
  const ownerToken = newId();
  const leaseSeconds = 120;

  const txResult = await withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `${tenantId}:turn:${conversationId}:${scopeKey}`,
    ]);
    const msg = await client.query<{ turn_id: string | null; content: string }>(
      `SELECT turn_id, content FROM messages WHERE id=$1 AND tenant_id=$2 AND conversation_id=$3 FOR UPDATE`,
      [messageId, tenantId, conversationId],
    );
    if (!msg.rows[0]) throw new Error('TURN_MESSAGE_NOT_FOUND');

    const existingTurnId = msg.rows[0].turn_id;
    if (existingTurnId) {
      const tr = await client.query<TurnRow>(`SELECT * FROM conversation_turns WHERE id=$1 AND tenant_id=$2 FOR UPDATE`, [existingTurnId, tenantId]);
      const row = tr.rows[0];
      if (row) {
        const staleRunning = row.status === 'running' && row.lease_until !== null && new Date(row.lease_until).getTime() < Date.now();
        if (row.status === 'completed') {
          return { kind: 'completed' as const, row };
        }
        if (row.status === 'collecting' && row.owner_message_id === messageId) {
          return { kind: 'owner' as const, row, token: row.owner_token ?? ownerToken, already: true };
        }
        if (row.status === 'cancelled') {
          // 明确取消的代次不可复活；旧请求重试只回放取消终态，不再调用模型或触发新动作。
          return { kind: 'cancelled' as const, row };
        }
        if (staleRunning || ['failed', 'interrupted'].includes(row.status)) {
          // 同一消息的重试/恢复：显式重新占用该 turn（不覆盖历史取消记录，更新 reason 为新运行）。
          const taken = await client.query<TurnRow>(
            `UPDATE conversation_turns
                SET status=$2, owner_message_id=$3, owner_token=$4, lease_until=now()+($5 * interval '1 second'),
                    reason=NULL, updated_at=now(), completed_at=NULL
              WHERE id=$1 RETURNING *`,
            [row.id, 'running', messageId, ownerToken, leaseSeconds],
          );
          return { kind: 'owner' as const, row: taken.rows[0]!, token: ownerToken, retry: true };
        }
        if (row.status === 'running' && row.owner_message_id === messageId) {
          return { kind: 'wait_owner' as const, row };
        }
        return { kind: 'merged' as const, row };
      }
    }

    const collecting = await client.query<TurnRow>(
      `SELECT * FROM conversation_turns
        WHERE tenant_id=$1 AND conversation_id=$2 AND scope_key=$3 AND status='collecting'
        ORDER BY generation DESC LIMIT 1 FOR UPDATE`,
      [tenantId, conversationId, scopeKey],
    );
    const open = collecting.rows[0];
    if (open) {
      const ids = toIds(open.input_message_ids);
      if (!ids.includes(messageId)) ids.push(messageId);
      const due = new Date(Math.min(new Date(open.max_due_at).getTime(), Date.now() + windowMs));
      const updated = await client.query<TurnRow>(
        `UPDATE conversation_turns
            SET input_message_ids=$2::jsonb,
                due_at=LEAST(max_due_at, $3::timestamptz),
                updated_at=now()
          WHERE id=$1 RETURNING *`,
        [open.id, JSON.stringify(ids), due.toISOString()],
      );
      await client.query(`UPDATE messages SET turn_id=$3, turn_generation=$4 WHERE id=$1 AND tenant_id=$2`, [messageId, tenantId, open.id, open.generation]);
      return { kind: 'merged' as const, row: updated.rows[0]! };
    }

    const maxGen = await client.query<{ max: number | null }>(
      `SELECT MAX(generation)::int AS max FROM conversation_turns WHERE tenant_id=$1 AND conversation_id=$2`,
      [tenantId, conversationId],
    );
    const generation = (maxGen.rows[0]?.max ?? 0) + 1;
    const turnId = newId();
    const status = windowMs > 0 ? 'collecting' : 'running';
    const leaseUntil = new Date(Date.now() + leaseSeconds * 1000).toISOString();
    const maxDue = new Date(Date.now() + maxWaitMs).toISOString();
    const due = new Date(Date.now() + windowMs).toISOString();
    const inserted = await client.query<TurnRow>(
      `INSERT INTO conversation_turns(
         id, tenant_id, conversation_id, scope_key, generation, status, input_message_ids,
         owner_message_id, owner_token, merged_content, due_at, max_due_at, lease_until
       ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13) RETURNING *`,
      [turnId, tenantId, conversationId, scopeKey, generation, status, JSON.stringify([messageId]), messageId, ownerToken,
        msg.rows[0].content, due, maxDue, status === 'running' ? leaseUntil : null],
    );
    await client.query(`UPDATE messages SET turn_id=$3, turn_generation=$4 WHERE id=$1 AND tenant_id=$2`, [messageId, tenantId, turnId, generation]);
    return { kind: 'owner' as const, row: inserted.rows[0]!, token: ownerToken };
  });

  const tr = txResult.row;
  const ids = toIds(tr.input_message_ids);
  if (txResult.kind === 'completed') {
    return { turnId: tr.id, generation: tr.generation, role: 'completed', inputMessageIds: ids, triggerMessageId: ids[ids.length - 1] ?? messageId, mergedContent: tr.merged_content, assistantMessageId: tr.assistant_message_id, status: tr.status };
  }
  if (txResult.kind === 'merged' || txResult.kind === 'cancelled') {
    return { turnId: tr.id, generation: tr.generation, role: 'merged', inputMessageIds: ids, triggerMessageId: ids[ids.length - 1] ?? messageId, mergedContent: '', assistantMessageId: null, status: tr.status };
  }
  if (windowMs <= 0) {
    // 零窗口直接进入运行态；仍需读取完整输入列表。
    const claimed = await claimTurnReady(tr.id, tenantId, ownerToken, true);
    if (!claimed) {
      const row = await getTurn(tr.id, tenantId);
      return { turnId: tr.id, generation: tr.generation, role: 'merged', inputMessageIds: toIds(row?.input_message_ids), triggerMessageId: messageId, mergedContent: '', assistantMessageId: row?.assistant_message_id ?? null, status: row?.status ?? 'cancelled' };
    }
    return ownerResult(claimed, messageId);
  }
  const ready = await waitForTurnReady(tr.id, tenantId, windowMs, maxWaitMs);
  if (!ready) {
    // 极端情况下期间被取消；返回取消态由调用方处理。
    const row = await getTurn(tr.id, tenantId);
    return { turnId: tr.id, generation: tr.generation, role: 'merged', inputMessageIds: toIds(row?.input_message_ids), triggerMessageId: messageId, mergedContent: '', assistantMessageId: row?.assistant_message_id ?? null, status: row?.status ?? 'cancelled' };
  }
  return ownerResult(ready, messageId);
}

function ownerResult(row: TurnRow, fallbackMessageId: string): TurnRegistration {
  const ids = toIds(row.input_message_ids);
  return {
    turnId: row.id,
    generation: row.generation,
    role: 'owner',
    inputMessageIds: ids,
    triggerMessageId: ids[ids.length - 1] ?? fallbackMessageId,
    mergedContent: row.merged_content,
    assistantMessageId: null,
    status: row.status,
  };
}

async function getTurn(turnId: string, tenantId: string): Promise<TurnRow | null> {
  const r = await query<TurnRow>(`SELECT * FROM conversation_turns WHERE id=$1 AND tenant_id=$2`, [turnId, tenantId]);
  return r.rows[0] ?? null;
}

async function waitForTurnReady(turnId: string, tenantId: string, windowMs: number, maxWaitMs: number): Promise<TurnRow | null> {
  const deadline = Date.now() + maxWaitMs + 5000;
  while (Date.now() < deadline) {
    const row = await getTurn(turnId, tenantId);
    if (!row) return null;
    if (row.status === 'collecting') {
      const now = Date.now();
      const scheduled = new Date(row.due_at).getTime();
      const maxDue = new Date(row.max_due_at).getTime();
      if (now >= scheduled || now >= maxDue) {
        const claimed = await claimTurnReady(turnId, tenantId, newId(), false);
        if (claimed) return claimed;
      } else {
        await sleep(Math.min(50, Math.max(10, scheduled - now)));
        continue;
      }
    } else if (row.status === 'running') {
      return row;
    } else {
      return row;
    }
    await sleep(25);
  }
  return null;
}

async function claimTurnReady(turnId: string, tenantId: string, ownerToken: string, force: boolean): Promise<TurnRow | null> {
  return withTransaction(async (client) => {
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [`${tenantId}:turn-claim:${turnId}`]);
    const cur = await client.query<TurnRow>(`SELECT * FROM conversation_turns WHERE id=$1 AND tenant_id=$2 FOR UPDATE`, [turnId, tenantId]);
    const row = cur.rows[0];
    if (!row) return null;
    if (!force && row.status !== 'collecting') return row.status === 'running' ? row : null;
    const msgs = await client.query<{ id: string; content: string }>(
      `SELECT id, content FROM messages WHERE tenant_id=$1 AND turn_id=$2 AND deleted_at IS NULL ORDER BY created_at ASC, id ASC`,
      [tenantId, turnId],
    );
    const merged = msgs.rows.map((m) => m.content).join('\n');
    const ids = msgs.rows.map((m) => m.id);
    if (ids.length > 0 && ids.join('\u0000') !== toIds(row.input_message_ids).join('\u0000')) {
      await client.query(
        `UPDATE conversation_turns SET input_message_ids=$2::jsonb, owner_message_id=$3 WHERE id=$1`,
        [turnId, JSON.stringify(ids), ids[ids.length - 1]],
      );
      await setMessageTurn(tenantId, ids[ids.length - 1]!, turnId, row.generation);
    }
    const updated = await client.query<TurnRow>(
      `UPDATE conversation_turns
          SET status='running', owner_token=$2, lease_until=now()+(120 * interval '1 second'),
              merged_content=$3, input_message_ids=$4::jsonb, owner_message_id=$5, updated_at=now()
        WHERE id=$1 AND status=$6 RETURNING *`,
      [turnId, ownerToken, merged, JSON.stringify(ids.length ? ids : toIds(row.input_message_ids)), ids[ids.length - 1] ?? row.owner_message_id, force ? 'running' : 'collecting'],
    );
    return updated.rows[0] ?? null;
  });
}

export async function waitForTurnTerminal(
  turnId: string,
  tenantId: string,
  timeoutMs = 120_000,
): Promise<{ status: string; assistantMessageId: string | null; reason: string | null; inputMessageIds: string[] }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const row = await getTurn(turnId, tenantId);
    if (!row) return { status: 'missing', assistantMessageId: null, reason: 'TURN_NOT_FOUND', inputMessageIds: [] };
    if (['completed', 'cancelled', 'failed', 'interrupted'].includes(row.status)) {
      return { status: row.status, assistantMessageId: row.assistant_message_id, reason: row.reason, inputMessageIds: toIds(row.input_message_ids) };
    }
    await sleep(80);
  }
  return { status: 'timeout', assistantMessageId: null, reason: 'TURN_WAIT_TIMEOUT', inputMessageIds: [] };
}

export async function isConversationTurnActive(turnId: string, tenantId: string): Promise<boolean> {
  const r = await query<{ status: string }>(`SELECT status FROM conversation_turns WHERE id=$1 AND tenant_id=$2`, [turnId, tenantId]);
  return r.rows[0]?.status === 'running';
}

export async function completeConversationTurn(input: {
  tenantId: string;
  turnId: string;
  status: 'completed' | 'cancelled' | 'failed';
  assistantMessageId?: string | null;
  reason?: string | null;
}): Promise<boolean> {
  const r = await query(
    `UPDATE conversation_turns
        SET status=$3, assistant_message_id=$4, reason=$5, completed_at=now(), updated_at=now()
      WHERE id=$1 AND tenant_id=$2 AND status='running'`,
    [input.turnId, input.tenantId, input.status, input.assistantMessageId ?? null, input.reason ?? null],
  );
  return (r.rowCount ?? 0) > 0;
}

export async function cancelConversationTurns(
  tenantId: string,
  conversationId: string,
  reason = 'user_stopped',
): Promise<{ turnIds: string[]; assistantMessageIds: string[] }> {
  const r = await query<{ id: string; assistant_message_id: string | null }>(
    `UPDATE conversation_turns
        SET status='cancelled', reason=$3, completed_at=now(), updated_at=now()
      WHERE tenant_id=$1 AND conversation_id=$2 AND status IN ('collecting','running')
      RETURNING id, assistant_message_id`,
    [tenantId, conversationId, reason],
  );
  return {
    turnIds: r.rows.map((x) => x.id),
    assistantMessageIds: r.rows.map((x) => x.assistant_message_id).filter((x): x is string => Boolean(x)),
  };
}

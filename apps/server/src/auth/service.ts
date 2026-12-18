import { query, withTransaction } from '../db/pool.js';
import { newId } from '../lib/ids.js';
import {
  hashPassword,
  verifyPassword,
  randomToken,
  sha256Hex,
} from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { writeAudit } from '../lib/audit.js';
import { getConfig } from '../config.js';
import { seedConnectionCenterForTenant } from '../connections/legacy-migration.js';

export interface AuthUser {
  id: string;
  username: string;
  role: string;
}
export interface AgentBrief {
  id: string;
  name: string;
  avatarUrl?: string | null;
  tagline?: string | null;
}
export interface AuthResult {
  token: string;
  csrfToken: string;
  user: AuthUser;
  tenantId: string;
  agent: AgentBrief | null;
}
export interface AuthPrincipal {
  sessionId: string;
  userId: string;
  tenantId: string;
  role: string;
  username: string;
  agentId: string | null;
  csrfToken: string;
}

interface ClientMeta {
  userAgent?: string;
  ip?: string;
  correlationId?: string;
}

/** FIX-24：用户不存在时也执行一次等价 scrypt 校验，消除时序枚举。 */
const DUMMY_PASSWORD_HASH = hashPassword(randomToken(16));

export async function isInitialized(): Promise<boolean> {
  const { rows } = await query(`SELECT 1 FROM users LIMIT 1`);
  return rows.length > 0;
}

async function createSession(
  client: Parameters<Parameters<typeof withTransaction>[0]>[0],
  params: { tenantId: string; userId: string; userAgent?: string; ip?: string },
): Promise<{ token: string; csrfToken: string; expiresAt: Date }> {
  const id = newId();
  const token = randomToken(32);
  const csrfToken = randomToken(24);
  const ttlHours = getConfig().SESSION_TTL_HOURS;
  const expiresAt = new Date(Date.now() + ttlHours * 3600_000);
  await client.query(
    `INSERT INTO sessions(id, tenant_id, user_id, token_hash, csrf_token, expires_at, user_agent, ip)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      id,
      params.tenantId,
      params.userId,
      sha256Hex(token),
      csrfToken,
      expiresAt,
      params.userAgent ?? null,
      params.ip ?? null,
    ],
  );
  return { token, csrfToken, expiresAt };
}

/** 当前用户默认伙伴：优先 user_agent_preferences.active_agent_id，失效时回退最早创建的可用伙伴。 */
export async function resolveDefaultAgentForUser(
  tenantId: string,
  userId: string,
): Promise<AgentBrief | null> {
  const pref = await query<{ id: string; name: string; avatar_url: string | null; tagline: string | null }>(
    `SELECT a.id, a.name, a.avatar_url, a.tagline
     FROM user_agent_preferences p
     JOIN agents a ON a.id = p.active_agent_id
     WHERE p.tenant_id=$1 AND p.user_id=$2
       AND a.tenant_id=$1 AND a.archived_at IS NULL AND a.deleted_at IS NULL
     LIMIT 1`,
    [tenantId, userId],
  );
  if (pref.rows[0]) {
    const a = pref.rows[0];
    return { id: a.id, name: a.name, avatarUrl: a.avatar_url, tagline: a.tagline };
  }
  const { rows } = await query<{ id: string; name: string; avatar_url: string | null; tagline: string | null }>(
    `SELECT id, name, avatar_url, tagline FROM agents
     WHERE tenant_id=$1 AND archived_at IS NULL AND deleted_at IS NULL
     ORDER BY created_at ASC LIMIT 1`,
    [tenantId],
  );
  const a = rows[0];
  return a ? { id: a.id, name: a.name, avatarUrl: a.avatar_url, tagline: a.tagline } : null;
}

/** 首次初始化：只创建 tenant/owner 会话与模型默认配置；伙伴由用户后续单独创建（D-01）。 */
export async function setup(
  params: { username: string; password: string } & ClientMeta,
): Promise<AuthResult> {
  return withTransaction(async (client) => {
    // FIX-23：事务级 advisory lock 串行化首次初始化，并发 setup 只成功一个。
    await client.query(`SELECT pg_advisory_xact_lock(hashtext('companion-setup'))`);
    const existing = await client.query(`SELECT 1 FROM users LIMIT 1`);
    if ((existing.rowCount ?? 0) > 0) {
      throw AppError.forbidden('系统已初始化，不能重复创建管理员');
    }

    const tenantId = newId();
    const userId = newId();

    await client.query(`INSERT INTO tenants(id, name) VALUES ($1,$2)`, [
      tenantId,
      `${params.username} 的空间`,
    ]);
    await client.query(
      `INSERT INTO users(id, tenant_id, username, password_hash, role)
       VALUES ($1,$2,$3,$4,'owner')`,
      [userId, tenantId, params.username, hashPassword(params.password)],
    );
    // 默认内置离线 Provider；伙伴与身份快照由用户创建第一个伙伴时生成。
    await client.query(
      `INSERT INTO provider_configs(id, tenant_id, provider_id, display_name, kind, enabled, config)
       VALUES ($1,$2,'fake','内置演示模型（离线）','fake',true,'{}')
       ON CONFLICT (tenant_id, provider_id) DO NOTHING`,
      [newId(), tenantId],
    );
    // 连接中心：为新租户初始化 fake 连接与默认 llm.chat / embedding 路由（幂等）。
    await seedConnectionCenterForTenant(client, tenantId);

    const { token, csrfToken } = await createSession(client, {
      tenantId,
      userId,
      userAgent: params.userAgent,
      ip: params.ip,
    });

    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'auth.setup',
      targetType: 'tenant',
      targetId: tenantId,
      outcome: 'success',
      correlationId: params.correlationId ?? null,
    });

    return {
      token,
      csrfToken,
      user: { id: userId, username: params.username, role: 'owner' },
      tenantId,
      agent: null,
    };
  });
}

/** 校验用户名密码并创建会话；错误不区分用户是否存在。 */
export async function login(
  params: { username: string; password: string } & ClientMeta,
): Promise<AuthResult> {
  const { rows } = await query<{
    id: string;
    tenant_id: string;
    username: string;
    password_hash: string;
    role: string;
    disabled_at: Date | null;
  }>(
    `SELECT id, tenant_id, username, password_hash, role, disabled_at
     FROM users WHERE lower(username)=lower($1) LIMIT 1`,
    [params.username],
  );
  const row = rows[0];
  // FIX-24：用户不存在/禁用时也执行固定成本 scrypt 校验，避免时序侧信道。
  const passwordOk = verifyPassword(params.password, row?.password_hash ?? DUMMY_PASSWORD_HASH);
  const valid = !!row && !row.disabled_at && passwordOk;
  if (!valid || !row) {
    throw new AppError('UNAUTHENTICATED', '用户名或密码错误');
  }

  const agent = await resolveDefaultAgentForUser(row.tenant_id, row.id);

  return withTransaction(async (client) => {
    const { token, csrfToken } = await createSession(client, {
      tenantId: row.tenant_id,
      userId: row.id,
      userAgent: params.userAgent,
      ip: params.ip,
    });
    await writeAudit(client, {
      tenantId: row.tenant_id,
      actorType: 'user',
      actorId: row.id,
      action: 'auth.login',
      targetType: 'session',
      outcome: 'success',
      correlationId: params.correlationId ?? null,
    });
    return {
      token,
      csrfToken,
      user: { id: row.id, username: row.username, role: row.role },
      tenantId: row.tenant_id,
      agent,
    };
  });
}

export async function resolveSession(token: string): Promise<AuthPrincipal | null> {
  const tokenHash = sha256Hex(token);
  const { rows } = await query<{
    session_id: string;
    tenant_id: string;
    user_id: string;
    csrf_token: string;
    expires_at: Date;
    username: string;
    role: string;
    disabled_at: Date | null;
  }>(
    `SELECT s.id AS session_id, s.tenant_id, s.user_id, s.csrf_token, s.expires_at,
            u.username, u.role, u.disabled_at
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token_hash=$1`,
    [tokenHash],
  );
  const row = rows[0];
  if (!row) return null;
  if (row.disabled_at || new Date(row.expires_at).getTime() < Date.now()) return null;

  // 刷新最近活跃时间（不阻塞返回，失败忽略）。
  query(`UPDATE sessions SET last_seen_at=now() WHERE id=$1`, [row.session_id]).catch(() => undefined);

  const agent = await resolveDefaultAgentForUser(row.tenant_id, row.user_id);
  return {
    sessionId: row.session_id,
    userId: row.user_id,
    tenantId: row.tenant_id,
    role: row.role,
    username: row.username,
    agentId: agent?.id ?? null,
    csrfToken: row.csrf_token,
  };
}

export async function logout(token: string): Promise<void> {
  await query(`DELETE FROM sessions WHERE token_hash=$1`, [sha256Hex(token)]);
}

/** 修改密码后注销该用户其他会话（文档 11.2）。 */
export async function changePassword(
  userId: string,
  tenantId: string,
  currentPassword: string,
  newPassword: string,
  keepSessionId: string,
): Promise<void> {
  const { rows } = await query<{ password_hash: string }>(
    `SELECT password_hash FROM users WHERE id=$1 AND tenant_id=$2`,
    [userId, tenantId],
  );
  const row = rows[0];
  if (!row || !verifyPassword(currentPassword, row.password_hash)) {
    throw new AppError('UNAUTHENTICATED', '当前密码不正确');
  }
  await withTransaction(async (client) => {
    await client.query(`UPDATE users SET password_hash=$1 WHERE id=$2 AND tenant_id=$3`, [
      hashPassword(newPassword),
      userId,
      tenantId,
    ]);
    await client.query(
      `DELETE FROM sessions WHERE user_id=$1 AND id <> $2`,
      [userId, keepSessionId],
    );
    await writeAudit(client, {
      tenantId,
      actorType: 'user',
      actorId: userId,
      action: 'auth.password_change',
      targetType: 'user',
      targetId: userId,
      outcome: 'success',
    });
  });
}

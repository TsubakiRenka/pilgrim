import { safeFetch } from '../lib/safe-http.js';
import { buildLocalNetworkPolicy } from '../policy/local-network.js';
import { isIPv4 } from 'node:net';
import { AppError } from '../lib/errors.js';
import type { Operation, Data } from '../plugins/private-ledger.js';

const denied = () => AppError.forbidden('受控桥接请求与宿主绑定不一致');

// Each endpoint is a literal HTTPS adapter address, fixed per installation and action.
// Only isolated test adapters are supported. No live QQ transport or credentials.
export function routeFor(op: Pick<Operation, 'tenantId' | 'installationId' | 'instanceId' | 'action'>) {
  const routes: unknown = JSON.parse(process.env.PILGRIM_Q_SIMULATORS || '[]');
  if (!Array.isArray(routes)) throw denied();
  const matches = routes.filter(
    (r) =>
      r.tenantId === op.tenantId &&
      r.instanceId === op.instanceId &&
      r.installationId === op.installationId &&
      r.action === op.action,
  );
  if (!matches.length) return null;
  if (matches.length !== 1) throw denied();
  const r = matches[0];
  const u = new URL(r.url);
  if (
    u.protocol !== 'https:' ||
    u.username ||
    u.password ||
    u.search ||
    u.hash ||
    !isIPv4(u.hostname) ||
    !/^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(u.hostname) ||
    !/^PILGRIM_Q_TEST_TOKEN_[A-Z0-9_]+$/.test(r.tokenEnv) ||
    !process.env[r.tokenEnv]
  )
    throw denied();
  return { url: u.href, tokenEnv: String(r.tokenEnv) };
}

// Only the host can select a destination. Recheck the bound route after any async ledger work.
export async function postSimulation(
  op: Operation,
  bound: NonNullable<ReturnType<typeof routeFor>>,
  packet: { operation: string; operationId: string; input: Data; write: boolean; deadlineMs: number },
) {
  const route = routeFor(op);
  if (!route || route.url !== bound.url || route.tokenEnv !== bound.tokenEnv) throw denied();
  const { operation, operationId, input, write, deadlineMs } = packet;
  return safeFetch(route.url, {
    method: 'POST',
    allowAuthorization: true,
    maxBytes: 262144,
    maxRedirects: 0,
    timeoutMs: deadlineMs,
    localNetworkPolicy: buildLocalNetworkPolicy(route.url, { allowedPaths: [new URL(route.url).pathname] }),
    signal: AbortSignal.timeout(deadlineMs),
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env[route.tokenEnv] },
    body: JSON.stringify({
      schemaVersion: '1',
      operation,
      operationId,
      input,
      deadlineMs,
      simulationOnly: true,
      ...(write ? { operationDigest: op.digest } : {}),
    }),
  });
}

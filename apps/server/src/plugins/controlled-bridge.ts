import { safeFetch } from '../lib/safe-http.js';
import { buildLocalNetworkPolicy } from '../policy/local-network.js';
import { isIPv4 } from 'node:net';
import { AppError } from '../lib/errors.js';
import { stableStringify } from '../lib/crypto.js';
import { claimBridge, operationDigest, type Data, type Operation, type Receipt } from './private-ledger.js';

export interface PrivateCall extends Operation {
  write: boolean;
  until: number;
  used: Set<string>;
}
export const qKey = 'op.qzone.bridge';
const denied = () => AppError.forbidden('受控桥接请求与宿主绑定不一致');
const bad = (write: boolean, code: string): Receipt => ({
  status: write ? 'unknown_external_outcome' : 'failed',
  errorCode: code,
  outputSummary: {},
});
const object = (v: unknown): v is Data => !!v && typeof v === 'object' && !Array.isArray(v);
const ok = (outputSummary: Data): Receipt => ({ status: 'succeeded', outputSummary, errorCode: null });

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

function readArgs(op: PrivateCall, config: Data) {
  const comments = op.action === 'qzone.comments.list';
  const args: Data = {
    limit: op.args.limit ?? (comments ? (config.defaultCommentLimit ?? 20) : (config.defaultFeedLimit ?? 5)),
  };
  if (comments) args.postId = op.args.postId;
  if (op.args.cursor) {
    const v = JSON.parse(Buffer.from(String(op.args.cursor), 'base64url').toString());
    if (
      v.v !== 2 ||
      v.sc !== (comments ? 'qzone.comments.list:' + args.postId : op.action) ||
      !['string', 'number'].includes(typeof v.c) ||
      !String(v.c).trim() ||
      String(v.c).length > 1024
    )
      throw denied();
    args.cursor = String(v.c);
  }
  return args;
}

export function checkEnvelope(op: PrivateCall, raw: unknown, config: Data) {
  if (
    !object(raw) ||
    raw.schemaVersion !== '1' ||
    !object(raw.input) ||
    typeof raw.operation !== 'string' ||
    typeof raw.deadlineMs !== 'number' ||
    !Number.isFinite(raw.deadlineMs) ||
    raw.deadlineMs <= 0 ||
    op.until <= Date.now() ||
    op.used.has(raw.operation)
  )
    throw denied();
  const kind = raw.operation;
  let id = op.id,
    expected: Data;
  const write = kind === op.action && op.write;
  if (kind === 'qzone.health' && op.action === 'qzone.post.create') {
    expected = { probe: 'capabilities' };
    id += ':health';
  } else if (kind === 'qzone.like.status' && op.action === 'qzone.post.like') {
    expected = { postId: op.args.postId };
    id += ':status';
  } else if (kind !== op.action) throw denied();
  else if (kind === 'qzone.feed.list' || kind === 'qzone.comments.list') expected = readArgs(op, config);
  else if (
    write &&
    ['qzone.post.create', 'qzone.post.like', 'qzone.comment.create'].includes(kind) &&
    raw.operationDigest === op.digest &&
    operationDigest(kind, op.args) === op.digest
  ) {
    if (kind === 'qzone.post.create')
      expected = {
        text: String(op.args.text ?? '').trim(),
        mediaIds: op.args.mediaIds ?? [],
        audience: op.args.audience,
      };
    else if (kind === 'qzone.post.like') expected = { postId: op.args.postId };
    else expected = { postId: op.args.postId, parentId: op.args.parentId ?? null, text: op.args.text };
  } else throw denied();
  if (id !== raw.operationId || stableStringify(expected) !== stableStringify(raw.input)) throw denied();
  op.used.add(kind);
  return {
    operation: kind,
    operationId: id,
    input: expected,
    write,
    until: Math.min(op.until, Date.now() + raw.deadlineMs),
  };
}

export async function qzoneAdapter(op: PrivateCall, raw: unknown, config: Data): Promise<Receipt> {
  const { operation, operationId, input, write, until } = checkEnvelope(op, raw, config);
  const route = routeFor(op);
  if (write) {
    if (operation === 'qzone.post.create' && !op.used.has('audience-ok')) throw denied();
    if (operation === 'qzone.post.like' && !op.used.has('like-ok')) throw denied();
    await claimBridge(op);
  }
  const deadlineMs = Math.floor(until - Date.now());
  if (deadlineMs <= 0) return bad(false, 'DEADLINE_EXCEEDED');
  let result: Receipt;
  if (!route) {
    const adapter = 'host-simulation';
    if (operation === 'qzone.health')
      result = ok({ adapter, audienceGuarantees: { public: true, friends_only: true, private: true } });
    else if (operation === 'qzone.like.status') result = ok({ adapter, liked: false });
    else if (!write) result = ok({ adapter, items: [], hasMore: false });
    else
      result = ok({
        adapter,
        simulated: true,
        postId: input.postId ?? 'demo-' + op.id,
        commentId: 'demo-' + op.id,
        liked: true,
      });
  } else {
    try {
      const res = await safeFetch(route.url, {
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
      if (!res.ok || !res.body) {
        await res.body?.cancel();
        return bad(write, res.status === 429 ? 'UPSTREAM_RATE_LIMITED' : 'UPSTREAM_UNAVAILABLE');
      }
      const reader = res.body.getReader(),
        chunks: Buffer[] = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if ((size += value.length) > 262144) {
          await reader.cancel();
          return bad(write, 'UPSTREAM_BAD_RESPONSE');
        }
        chunks.push(Buffer.from(value));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (body?.status !== 'succeeded' || !object(body.outputSummary) || body.outputSummary.simulated !== true)
        return bad(write, 'UPSTREAM_BAD_RESPONSE');
      result = ok(body.outputSummary);
    } catch {
      return bad(write, Date.now() >= until ? 'UPSTREAM_TIMEOUT' : 'UPSTREAM_BAD_RESPONSE');
    }
  }
  if (
    operation === 'qzone.health' &&
    (result.outputSummary.audienceGuarantees as Data)?.[String(op.args.audience)] === true
  )
    op.used.add('audience-ok');
  if (operation === 'qzone.like.status' && result.outputSummary.liked === false) op.used.add('like-ok');
  return result;
}

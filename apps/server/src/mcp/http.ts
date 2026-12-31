import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { getConversation, ensureCanonicalConversation } from '../domain/chat-service.js';
import { AppError } from '../lib/errors.js';
import { hashArguments } from '../lib/crypto.js';
import { query } from '../db/pool.js';
import type { Owner } from '../plugins/private-ledger.js';
import { inventory, configureService, manageInput, revoke } from './services.js';
import { handleText, planText, modelTools, pendingWeb, decideWeb } from './router.js';
import { parse } from '../http/validate.js';
import { completeChat } from '../capabilities/gateway.js';
export function registerMcp(app: FastifyInstance, owner: (req: FastifyRequest) => Owner) {
  app.get('/mcp', async (req, res) => {
    res.header('Cache-Control', 'no-store');
    const o = owner(req);
    return inventory(o);
  });
  app.get('/mcp/pending', async (req, res) => {
    res.header('Cache-Control', 'no-store');
    return pendingWeb(owner(req));
  });
  app.post('/mcp/decision', async (req, res) => {
    res.header('Cache-Control', 'no-store');
    const o = owner(req),
      b = parse(
        z.object({ id: z.string().length(64), digest: z.string().length(64), approve: z.boolean() }).strict(),
        req.body,
      );
    return decideWeb(o, b.id, b.digest, b.approve);
  });
  app.post('/mcp/test', async (req) => configureService(owner(req), req.body, false));
  app.post('/mcp/save', async (req) => configureService(owner(req), req.body, true));
  app.post('/mcp/disable', async (req) => revoke(owner(req), req.body, false));
  app.post('/mcp/remove', async (req) => revoke(owner(req), req.body, true));
  app.post('/mcp/inputs', async (req, res) => {
    res.header('Cache-Control', 'no-store');
    return manageInput(owner(req), req.body);
  });
}
export async function privateChat(
  o: Owner | undefined,
  conversationId: string,
  body: { content: string; mediaIds?: string[]; clientMessageId: string },
  p: import('./router.js').Place,
) {
  if (o && (await planText(o, p, body.content))) {
    if (!body.clientMessageId.trim()) throw AppError.validation('需要有效的消息编号');
    await getConversation(o.tenantId, o.agentId, o.userId, conversationId);
    const text = await handleText(o, p, body.clientMessageId, body.content, !!body.mediaIds?.length);
    return { event: 'mcp_reply', reply: { text: text ?? '权限有变化，未执行。' } };
  }
}

// A scoped bearer authorizes one private input, never a Web session. Explicitly
// scoped: tools only by default, or explicit opt-in to the owner’s conversation.
export async function inputRoutes(app: FastifyInstance) {
  app.post('/inputs/messages', { bodyLimit: 16384 }, async (req, res) => {
    res.header('Cache-Control', 'no-store');
    const token = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization || '')?.[1];
    if (!token) throw AppError.unauthenticated();
    const r = (
      await query(
        `SELECT i.id,i.chat,i.tenant_id,i.user_id,i.agent_id FROM mcp_inputs i
  JOIN users u ON u.id=i.user_id AND u.tenant_id=i.tenant_id
  JOIN agents a ON a.id=i.agent_id AND a.tenant_id=i.tenant_id
  WHERE i.token_hash=$1 AND u.disabled_at IS NULL AND u.role='owner' AND a.archived_at IS NULL AND a.deleted_at IS NULL`,
        [hashArguments(['input', token])],
      )
    ).rows[0];
    if (!r) throw AppError.unauthenticated();
    const o = { tenantId: r.tenant_id, userId: r.user_id, agentId: r.agent_id };
    const p = { kind: 'input' as const, id: String(r.id) };
    const b = parse(
      z
        .object({ messageId: z.string().trim().min(1).max(128), text: z.string().trim().min(1).max(2000) })
        .strict(),
      req.body,
    );
    if (r.chat) {
      const { handleSendMessage } = await import('../http/routes-chat.js');
      const conversation = await ensureCanonicalConversation(o.tenantId, o.agentId, o.userId);
      req.body = { content: b.text, clientMessageId: 'input:' + hashArguments([r.id, b.messageId]) };
      return handleSendMessage(req, res, String(conversation.id), { owner: o, id: r.id });
    }
    const text = await handleText(o, p, b.messageId, b.text);
    if (text) return { text };
    const offer = await modelTools(o, p);
    if (!offer.tools) return { text: '未匹配已授权的工具。', handled: false };
    const out = await completeChat(
      o.tenantId,
      {
        agentId: o.agentId,
        userId: o.userId,
        taskType: 'conversation',
        source: 'input',
        correlationId: req.correlationId,
      },
      {
        messages: [
          { role: 'system', content: '仅为当前输入选择一个匹配工具。没有合适工具时回复未匹配。' },
          { role: 'user', content: b.text },
        ],
        tools: offer.tools,
        maxOutputTokens: 500,
      },
    );
    return out.toolCalls?.length
      ? { text: await offer.propose(b.messageId, out.toolCalls) }
      : { text: '未匹配已授权的工具。', handled: false };
  });
}

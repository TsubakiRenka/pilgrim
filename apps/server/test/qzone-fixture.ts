import { createServer } from 'node:http';
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
export async function fixture() {
  const token = randomUUID();
  const state = {
    account: '99999',
    public: true,
    next: 'next',
    ambiguous: false,
    postId:'abc',
    postText:'今天拍了照片',
    liked: false,
    writes: [] as Record<string, any>[],
    calls: [] as string[],
  };
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token || req.method !== 'POST') {
      res.writeHead(403).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    const b = JSON.parse(body);
    const endpoint = req.url!.slice(1);
    state.calls.push(endpoint);
    const ok = (data: unknown) => res.end(JSON.stringify({ status: 'ok', retcode: 0, data }));
    switch (endpoint) {
      case 'get_version_info':
        return ok({ app_name: 'qzone-bridge', protocol_version: 'v11' });
      case 'check_cookie':
        return ok({ qq: state.account, valid: b.probe === true, expired: false });
      case 'get_emotion_list': {
        const item = {
          uin: '20001',
          tid: state.postId,
          content: state.postText,
          isLiked: state.liked,
          pic: ['private-url'],
          cookie: token,
        };
        return ok({
          msglist: [item, item, { ...item, uin: '20003', tid: 'other' }],
          has_more: !b.cursor,
          next_cursor: state.next,
        });
      }
      case 'get_comment_list':
        return ok({ comments: [{ commentid: '9', uin: '20001', content: '不错' }] });
      case 'pilgrim_capabilities':
        return ok({
          protocol: 'pilgrim.qzone.v1',
          account: state.account,
          singleAttempt: true,
          audienceGuarantees: { public: state.public },
        });
      case 'pilgrim_write':
        state.writes.push(b);
        return ok({
          action: b.action,
          account: state.account,
          accepted: true,
          operationId: b.operationId,
          operationDigest: state.ambiguous ? 'invalid' : b.operationDigest,
          tid: b.params.tid ?? 'p1',
          author: b.params.user_id,
          liked: true,
          commentId: '88',
          audience: 'public',
          imageCount: (b.params.message?.length ?? 1) - 1,
        });
      default:
        res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    state,
    cfg: { origin: 'http://127.0.0.1:' + (server.address() as AddressInfo).port, token, writes: true },
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

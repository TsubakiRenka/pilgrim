// Run on a dedicated, stopped checkout of Gu-Heping/onebot-qzone e2c6da0.
// Original project and these adaptations: MIT (see LICENSE.upstream).
import { readFileSync, writeFileSync, renameSync } from 'node:fs';
import { resolve } from 'node:path';
import { createHash } from 'node:crypto';
const root = process.argv[2];
if (!root) throw Error('请提供独立的 onebot-qzone 源码目录');
function source(name, hash) {
  const path = resolve(root, 'src', name + '.ts');
  const data = readFileSync(path, 'utf8').replaceAll('\r\n', '\n');
  if (createHash('sha256').update(data).digest('hex') !== hash)
    throw Error(name + ' 文件不同，请使用指定的未修改版本');
  return { path, data };
}
const parser = source('qzone/feeds3/items', '26768b0e587303503e3c523b795d16072059e860a9875e94280fb4ea6c71aee8');
replace(
  parser,
  '      isLiked,',
  '      ...((isLiked || searchAfter.includes(\'data-islike="0"\')) ? {isLiked} : {}),',
);
const client = source('qzone/client', '18b3278c62ea5d29b2dc3187170f3eae75fd77c056b2a07ff1afe87aae6f66a6');
const actions = source('bridge/actions', '4df9a4249eb7eb400cd578d328530db564833406c32c3aff1a3f90ff469bd3f5');
function replace(file, from, to) {
  const next = file.data.replace(from, () => to);
  if (next === file.data) throw Error('无法定位上游代码，未应用更新');
  file.data = next;
}
const main = source('main', 'fbe6dbf9aac45b37bfceaf1a9ff02d66f874c34976965e6a17925c85de6483c6');
replace(
  main,
  '  const config = fromEnv();',
  "  const config = fromEnv();\n  if (!/^[\\x21-\\x7e]{16,512}$/.test(config.accessToken)) throw new Error('ONEBOT_ACCESS_TOKEN required');",
);
replace(main, /    \/\/ 快速读写探测[\s\S]*?    const cookieKeys/, '    const cookieKeys');
replace(main, /    const writeProbeLabel[\s\S]*?    printBanner\(\[/, '    printBanner([');
replace(main, /      `读操作测试:[\s\S]*?默认关闭\)`,/, "      '专用模式，已禁用启动读写探测和后台轮询',");
replace(
  main,
  /  network.start\(\);[\s\S]*?  \/\/ Graceful shutdown/,
  '  // No event polling or reverse connections.\n  // Graceful shutdown',
);
// Dedicated instance: keep one write path. Do not fall through to another endpoint on ambiguity.
replace(
  client,
  /    } catch \{ \/\* try next \*\/ \}\n\n    \/\/ 方法2: like_cgi_likev6[\s\S]*?return this\.likeMobileFeed\(ouin, tid, appid, typeid, 0\);/,
  "      throw new Error('unconfirmed like');\n    } catch { throw new Error('unconfirmed like'); }",
);
replace(
  client,
  /    if \(okUser\) return pUser;[\s\S]*?\n  }\n\n  async deleteComment\(/,
  "    if (!okUser || ['code','ret'].some(k => k in pUser && pUser[k] !== 0)) throw new Error('unconfirmed comment');\n    return pUser;\n  }\n\n  async deleteComment(",
);
replace(client, 'const UPLOAD_IMAGE_RETRY_COUNT = 2;', 'const UPLOAD_IMAGE_RETRY_COUNT = 0;');
replace(client, /    content = convertNamesToEmojis\(content\);/g, '    // Preserve approved text verbatim.');
replace(
  client,
  /      let nick: string;[\s\S]*?      if \(!content.startsWith\('@\{'\)\) \{/,
  "      const nick = replyUin;\n      if (!content.startsWith('@{')) {",
);
replace(
  client,
  '        picId.push(lloc);',
  "        if (!lloc) throw new Error('missing photo id');\n        picId.push(lloc);",
);
replace(
  client,
  '    if (!tid) {\n      throw new Error(`发布说说',
  "    if (!tid || (result.code !== 0 && result.ret !== 0) || ['code','ret'].some(k => k in result && result[k] !== 0)) {\n      throw new Error(`发布说说",
);
replace(
  client,
  "isLiked: element.getAttribute('data-islike') === '1',",
  "...(['0','1'].includes(element.getAttribute('data-islike') ?? '') ? {isLiked: element.getAttribute('data-islike') === '1'} : {}),",
);
replace(
  actions,
  '    const method = `action_',
  "    if (!['get_version_info','check_cookie','get_emotion_list','get_comment_list','pilgrim_capabilities','pilgrim_write'].includes(action)) return fail(1403,'dedicated bridge', echo);\n    const method = `action_",
);
replace(
  client,
  "return this.request('POST', url, options);",
  "return this.request('POST', url, { ...options, maxRedirects: 0 });",
);
replace(
  client,
  /    log\('DEBUG', .commentEmotion: try user re_feeds[^\n]+/,
  '    // Do not log a private comment.',
);
replace(
  actions,
  '  async action_get_login_info',
  `  async action_pilgrim_capabilities(_p: Record<string,unknown>, echo?: string): Promise<OneBotResponse> {
    if (!this.client.loggedIn || process.env.PILGRIM_QZONE_WRITES !== '1') return fail(1403, 'writes disabled', echo);
    return ok({ protocol: 'pilgrim.qzone.v1', account: String(this.client.qqNumber), singleAttempt: true,
      audienceGuarantees: { public: process.env.PILGRIM_PUBLIC_POSTS === '1', private: false, friends_only: false } }, echo);
  }

  async action_pilgrim_write(p: Record<string, unknown>, echo?: string): Promise<OneBotResponse> {
    if (process.env.PILGRIM_QZONE_WRITES !== '1') return fail(1403, 'read only', echo);
    const { action, account, operationId, operationDigest } = p;
    const args = p.params as Record<string, unknown>;
    if (!this.client.loggedIn || account !== String(this.client.qqNumber) ||
        !args || typeof operationId !== 'string' || !/^[0-9a-f-]{36}$/.test(operationId) ||
        typeof operationDigest !== 'string' || !/^[a-f0-9]{64}$/.test(operationDigest))
      return fail(1400, 'binding required', echo);
    const ack = { action, account, operationId, operationDigest, accepted: true };
    if (action === 'publish') {
      if (process.env.PILGRIM_PUBLIC_POSTS !== '1' || args.audience !== 'public' || !Array.isArray(args.message))
        return fail(1403, 'unsupported audience', echo);
      const segs = parseMessageSegments(args.message);
      if (segs.length < 1 || segs.length > 5 || segs[0]?.type !== 'text' || !segs[0].data.text ||
          segs.slice(1).some(s => s.type !== 'image' || !s.data.file?.startsWith('base64://') || s.data.url))
        return fail(1400, 'invalid post', echo);
      const images = segs.slice(1).map(s => this.normalizeAndValidateImageBase64(s.data.file!, 'attachment'));
      // Upstream default ugc_right=1. Never publish first and narrow the audience later.
      const result = await this.client.publishPostStrict(segs[0].data.text, images.length ? images : undefined);
      if (!result.ok || !result.data.tid || result.data.picIds.length !== images.length)
        return fail(1500, 'unconfirmed post', echo);
      return ok({ ...ack, tid: result.data.tid, imageCount: images.length, audience: 'public' }, echo);
    }
    const tid = String(args.tid ?? ''), author = String(args.user_id ?? '');
    if (!/^[a-zA-Z0-9_-]{1,128}$/.test(tid) || !/^[1-9][0-9]{4,14}$/.test(author))
      return fail(1400, 'invalid target', echo);
    const meta = this.client.getPostMeta(tid);
    if (meta?.uin && String(meta.uin) !== author) return fail(1400, 'target changed', echo);
    if (action === 'like') {
      const r = await this.client.likeEmotion(author, tid, 0);
      if ((r.code !== 0 && r.ret !== 0) || ['code','ret'].some(k => k in r && r[k] !== 0)) return fail(1500, 'unconfirmed like', echo);
      return ok({ ...ack, tid, author, liked: true }, echo);
    }
    if (action !== 'comment' && action !== 'reply') return fail(1400, 'unsupported action', echo);
    if (this.client.resolveTidForComments(tid) !== tid || (action === 'reply' && (!args.reply_uin || !args.reply_comment_id)))
      return fail(1400, 'ambiguous target', echo);
    const r = await this.action_send_comment({target_tid: tid, target_uin: author, content: args.content,
      ...(action === 'reply' ? {reply_uin: args.reply_uin, reply_comment_id: args.reply_comment_id} : {})});
    const commentId = (r.data as Record<string,unknown> | null)?.comment_id;
    if (r.retcode !== 0 || !commentId) return fail(1500, 'unconfirmed comment', echo);
    return ok({ ...ack, tid, author, commentId }, echo);
  }

  async action_get_login_info`,
);
for (const f of [client, actions, main, parser]) writeFileSync(f.path + '.pilgrim-tmp', f.data, { flag: 'wx' });
for (const f of [client, actions, main, parser]) renameSync(f.path + '.pilgrim-tmp', f.path);
console.log('QQ 空间专用桥接源码已更新，启动前请检查配置。');

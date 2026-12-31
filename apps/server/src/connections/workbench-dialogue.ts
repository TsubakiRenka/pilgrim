import { randomInt, randomUUID } from 'node:crypto';
import type { CameraReply } from '@pilgrim/contracts';
import { getConfig } from '../config.js';
import { query } from '../db/pool.js';
import { interpret, mayBeWorkbench, type Dialogue } from '../domain/workbench-language.js';
import { encryptSecret, decryptSecret, hashArguments } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import type { Owner } from '../plugins/private-ledger.js';
import { chatGrant, scope } from './workbench-chat-access.js';
import { recordExpense } from './workbench-expense.js';
import { cameraChat, confirmCamera } from './workbench-filmcam.js';

type Grant = Awaited<ReturnType<typeof chatGrant>>;
type Route = { conversationId: string; qq?: true };
type Snapshot = { key: string; revision: string | null; dialogue: Dialogue };
type Answer = { event: 'filmcam_reply' | 'expense_reply'; reply: CameraReply };
const master = () => getConfig().APP_MASTER_KEY;
const stale = () =>
  AppError.conflict('VERSION_CONFLICT', '私聊中的记录或授权有变化，没执行这次操作。请重新核对。');
const expired = '选择已过期或不匹配。请重新发送原来的操作。';
const empty: Dialogue = {};

async function readContext(o: Owner, g: Grant, r: Route): Promise<Snapshot> {
  const key = hashArguments(['wb-context-v1', ...scope(o), !!r.qq, r.conversationId, g.fingerprint]);
  const row = (
    await query<{ revision: string; payload: string | null }>(
      `SELECT revision,payload FROM workbench_chat_contexts
   WHERE scope_key=$1 AND expires_at>now()`,
      [key],
    )
  ).rows[0];
  let dialogue: Dialogue = empty;
  if (row?.payload) {
    try {
      dialogue = JSON.parse(decryptSecret(master(), row.payload, key));
    } catch {
      /* Key rotation invalidates the reference. */
    }
  }
  return { key, revision: row?.revision ?? null, dialogue };
}

// Only a short lease spans network calls. A second message cannot fill a question twice.
async function withContext<T>(
  snap: Snapshot,
  run: (remember: (next: Dialogue) => void) => Promise<T>,
): Promise<T> {
  const revision = randomUUID();
  const lease = await query(
    `INSERT INTO workbench_chat_contexts AS c(scope_key,revision,busy_until,expires_at)
 VALUES ($1,$2,now()+interval '40 seconds',now()+interval '5 minutes')
 ON CONFLICT (scope_key) DO UPDATE SET revision=$2,payload=NULL,busy_until=excluded.busy_until,expires_at=excluded.expires_at
 WHERE (c.revision=$3 OR c.expires_at<=now()) AND (c.busy_until IS NULL OR c.busy_until<=now())`,
    [snap.key, revision, snap.revision],
  );
  if (!lease.rowCount) throw stale();
  let next: Dialogue = empty;
  try {
    return await run((value) => {
      next = value;
    });
  } finally {
    const payload = Object.keys(next).length ? encryptSecret(master(), JSON.stringify(next), snap.key) : null;
    await query(
      `UPDATE workbench_chat_contexts SET payload=$3,busy_until=NULL,expires_at=now()+interval '5 minutes'
     WHERE scope_key=$1 AND revision=$2`,
      [snap.key, revision, payload],
    );
    await query('DELETE FROM workbench_chat_contexts WHERE expires_at<=now()').catch(() => undefined);
  }
}

export async function prepareDialogue(o: Owner, r: Route, text: string, grant?: Grant) {
  if (!mayBeWorkbench(text)) return;
  const g = grant ?? (await chatGrant(o));
  const state = g.natural || r.qq ? await readContext(o, g, r) : null;
  const intent = interpret(text, state?.dialogue ?? empty, g.natural);
  if (!intent) return;
  return { g, state, intent };
}
type Prepared = NonNullable<Awaited<ReturnType<typeof prepareDialogue>>>;
export async function runDialogue(
  o: Owner,
  r: Route,
  messageId: string,
  prepared: Prepared,
  hasMedia: boolean,
  checkChannel?: () => Promise<void>,
): Promise<Answer> {
  const { g, state, intent } = prepared;
  const check = async () => {
    if ((await chatGrant(o)).fingerprint !== g.fingerprint) throw stale();
    await checkChannel?.();
  };
  const event = intent.kind === 'expense' ? 'expense_reply' : 'filmcam_reply';
  if (hasMedia)
    return { event, reply: { text: '没记入。请单独发送文字，一次只说一笔，不要附加图片、语音或转发消息。' } };
  const run = async (remember: (d: Dialogue) => void): Promise<Answer> => {
    if (intent.kind === 'notice' && intent.keepFocus && state?.dialogue.focus)
      remember({ focus: state.dialogue.focus });
    if (intent.kind === 'cancel' || intent.kind === 'notice') return { event, reply: { text: intent.text } };
    if (intent.kind === 'ask') {
      remember({ pending: intent.pending });
      return { event, reply: { text: intent.text + ' 五分钟内回复，发「取消」可放弃。' } };
    }
    if (intent.kind === 'expense') {
      const text = await recordExpense(o, intent.entry, messageId, check);
      return { event, reply: { text } };
    }
    let answer: Awaited<ReturnType<typeof cameraChat>>;
    if (intent.kind === 'pick') {
      const pick = state?.dialogue.picks?.find((p) => p.code === intent.code);
      if (!pick || !r.qq || pick.sale !== intent.sale) {
        if (pick && state) remember(state.dialogue);
        return {
          event,
          reply: { text: pick?.sale ? '买家确认收货后，请回复「确认收货 ' + pick.code + '」。' : expired },
        };
      }
      answer = await confirmCamera(o, r.conversationId, pick.ticket, check);
    } else {
      answer = await cameraChat(o, r.conversationId, intent.intent, messageId, check);
    }
    const { focus, choices, text } = answer;
    if (choices?.length && r.qq) {
      const sale = intent.kind === 'camera' && intent.intent.op === 'sell';
      const start = randomInt(10000, 99990);
      const picks = choices.map(({ ticket }, i) => ({ code: String(start + i), ticket, sale }));
      remember({ picks });
      const lines = choices.map(
        ({ label }, i) => label + ' → 回复「' + (sale ? '确认收货 ' : '选 ') + picks[i]!.code + '」',
      );
      return {
        event,
        reply: {
          text: [
            text
              .replace('买家确认收货后再点选。', '只有买家确认收货才能登记售出。')
              .replace('点选后才会写入。', '选择后才会写入。'),
            ...lines,
            '五分钟内有效，发「取消」可放弃。',
          ].join('\n'),
        },
      };
    }
    if (focus && g.natural) remember({ focus });
    return { event, reply: { text, choices } };
  };
  return state ? withContext(state, run) : run(() => {});
}

export async function confirmWebCamera(
  o: Owner,
  conversationId: string,
  ticket: string,
): Promise<CameraReply> {
  const grant = await chatGrant(o);
  if (!grant.natural) {
    const { text } = await confirmCamera(o, conversationId, ticket);
    return { text };
  }
  const state = await readContext(o, grant, { conversationId });
  return withContext(state, async (remember) => {
    const { text, focus } = await confirmCamera(o, conversationId, ticket, async () => {
      if ((await chatGrant(o)).fingerprint !== grant.fingerprint) throw stale();
    });
    if (focus) remember({ focus });
    return { text };
  });
}

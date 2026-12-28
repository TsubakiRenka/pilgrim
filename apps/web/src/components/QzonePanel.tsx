import { useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, ApiError, getActiveAgentId, uploadFormData } from '../api/client';
import { Button, Field } from '../design/components';

type Friend = {
  externalUserId: string;
  displayName: string | null;
  isFriend: boolean;
  effective: { key: string; allowed: boolean; requiresApproval: boolean }[];
};
type Post = { postId: string; nickname: string; text: string; images: number; liked: boolean | null };
type Comment = { parentId: string; replyUin: string; nickname: string; text: string };
type Page<T> = { items: T[]; nextCursor?: string; unavailable?: boolean };
type Target = { post: Post; reply?: Comment };
type Watch = { author:string; mode:'like'|'comment'|'off'; state:string; version:number; checkedAt:string|null };
const watchLabels: Record<string,string> = {
  waiting:'等待首次检查', baseline:'已记录已有动态', checking:'正在检查', checked:'已检查',
  pending:'已生成建议，请到待确认中心核对', paused:'当前策略暂停检查', blocked:'检查已暂停，请核对关系和权限，重新保存设置',
  unavailable:'桥接暂不可用，下次会重新检查',
};
export function QzonePanel({
  instanceId,
  friends,
  writes,
  publish,
}: {
  instanceId: string;
  friends: Friend[];
  writes: boolean;
  publish: boolean;
}) {
  const [author, select] = useState('');
  const [page, show] = useState<Page<Post>>();
  const [cursor, position] = useState('');
  const [thread, expand] = useState<{ postId: string; data: Page<Comment> }>();
  const [target, edit] = useState<Target>();
  const [draft, setDraft] = useState('');
  const [files, attach] = useState<File[]>([]);
  const [error, warn] = useState('');
  const [pending, notify] = useState(false);
  const [busy, working] = useState(false);
  const lock = useRef(false);
  const qc = useQueryClient();
  const agent = getActiveAgentId();
  const watches = useQuery({
    queryKey:['qzone-watches', agent, instanceId], retry:false, gcTime:0,
    queryFn:()=>api.get<{items:Watch[]}>('/qzone/watches/'+instanceId),
  });
  const current=watches.data?.items.find(w=>w.author===author);
  function saveWatch(id:string, mode: Watch['mode']) {
    const original=watches.data?.items.find(w=>w.author===id);
    void run(async()=>{
      if(!watches.data || getActiveAgentId()!==agent) throw Error();
      try {
        await api.post('/qzone/watches',{instanceId,author:id,mode,version:original?.version??0});
      } finally {
        await watches.refetch();
        void qc.invalidateQueries({queryKey:['pending-center']});
      }
    });
  }
  const permitted = (f: Friend, k: string) =>
    f.isFriend &&
    f.effective.some(
      (e) => e.key === 'qq.qzone.' + k && (e.allowed || (!k.startsWith('read') && e.requiresApproval)),
    );
  const eligible = friends.filter((f) => permitted(f, 'read'));
  const can = (k: string, id = author) => eligible.some((f) => f.externalUserId === id && permitted(f, k));
  const args = { author, ...(cursor ? { cursor } : {}) };
  async function run(job: () => Promise<void>) {
    if (lock.current) return;
    lock.current = true;
    working(true);
    warn('');
    notify(false);
    try {
      await job();
    } catch (e) {
      warn(e instanceof ApiError ? e.message : '操作未完成。若刚提交了申请，请先核对待确认中心。');
    } finally {
      lock.current = false;
      working(false);
    }
  }
  async function call<T>(action: string, input: object) {
    if (agent !== getActiveAgentId()) throw Error();
    const r = await api.post<{ result: { state: string; result?: { outputSummary: Page<T> } } }>(
      '/subject-tools/invoke',
      { toolName: 'live.qzone.' + action, args: input },
      {
        'Idempotency-Key': Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
          b.toString(16).padStart(2, '0'),
        ).join(''),
      },
    );
    if (agent !== getActiveAgentId()) throw Error();
    return r.result;
  }
  function load(next = '') {
    void run(async () => {
      const r = await call<Post>('read', { author, ...(next ? { cursor: next } : {}) });
      if (!r.result) throw Error();
      show(r.result.outputSummary);
      position(next);
      expand(undefined);
      edit(undefined);
      setDraft('');
    });
  }
  async function submit(action: string, input: object) {
    const r = await call(action, input);
    if (r.state !== 'pending') throw Error();
    notify(true);
    void qc.invalidateQueries({ queryKey: ['pending-center'] });
  }
  function compose(t?: Target) {
    setDraft('');
    edit(t);
    attach([]);
    warn('');
  }
  function send() {
    void run(async () => {
      if (target) {
        const { post, reply } = target;
        await submit(reply ? 'reply' : 'comment', {
          ...args,
          postId: post.postId,
          text: draft,
          ...(reply ? { replyUin: reply.replyUin, parentId: reply.parentId } : {}),
        });
      } else {
        const mediaIds: string[] = [];
        for (const file of files) {
          if (getActiveAgentId() !== agent) throw Error();
          const form = new FormData();
          form.append('file', file);
          const r = await uploadFormData<{ media: { mediaId: string } }>(
            '/media?retentionClass=session&capturePurpose=other',
            form,
          );
          mediaIds.push(r.media.mediaId);
        }
        await submit('publish', { text: draft, mediaIds, audience: 'public' });
      }
      compose();
    });
  }
  function editor() {
    const title = target
      ? target.reply
        ? '回复 ' + (target.reply.nickname || target.reply.replyUin)
        : '评论这条动态'
      : '公开发布动态';
    return (
      <div className="sub-card stack-sm">
        <Field label={title}>
          <textarea
            className="control"
            aria-label={title}
            rows={3}
            maxLength={1000}
            value={draft}
            disabled={busy}
            onChange={(e) => setDraft(e.target.value)}
          />
        </Field>
        {!target && (
          <>
            <p className="muted-xs">
              仅支持公开发布。图片可能含拍摄位置等原始信息，请先检查。最多 4 张 JPG 或 PNG，每张不超过 4 MiB。
            </p>
            <input
              type="file"
              key={files.length ? 'selected' : 'empty'}
              aria-label="选择公开发布的图片"
              accept="image/png,image/jpeg"
              multiple
              disabled={busy}
              onChange={(e) => {
                const picked = Array.from(e.target.files ?? []);
                warn('');
                if (
                  picked.length > 4 ||
                  picked.some((f) => !['image/jpeg', 'image/png'].includes(f.type) || f.size > 4194304)
                ) {
                  warn('请检查图片数量、大小及格式');
                  attach([]);
                  e.target.value = '';
                  return;
                }
                attach(picked);
              }}
            />
            {files.map((f, i) => (
              <span key={i}>
                {i + 1} · {f.name}
              </span>
            ))}
            {!!files.length && (
              <Button disabled={busy} onClick={() => attach([])}>
                清空图片
              </Button>
            )}
          </>
        )}
        <div className="inline-actions">
          <Button variant="primary" disabled={busy || !draft.trim()} onClick={send}>
            送到待确认中心
          </Button>
          {target && (
            <Button disabled={busy} onClick={() => compose()}>
              取消编辑
            </Button>
          )}
        </div>
      </div>
    );
  }
  return (
    <section className="stack-sm" aria-label="我的 QQ 空间">
      <strong>{writes ? '真实账号 · 每次发送前确认' : '真实账号 · 只读模式'}</strong>
      <p className="muted-xs">
        按需读取已授权好友的动态。空间内容不会写入对话或记忆。首次读取时会核对登录账号。
      </p>
      {eligible.length ? (
        <div className="inline-actions">
          <select
            className="control"
            aria-label="选择空间好友"
            disabled={busy}
            value={author}
            onChange={(e) => {
              select(e.target.value);
              show(undefined);
              compose();
              expand(undefined);
              position('');
            }}
          >
            <option value="">选择好友</option>
            {eligible.map((f) => (
              <option key={f.externalUserId} value={f.externalUserId}>
                {f.displayName || '好友'} · {f.externalUserId}
              </option>
            ))}
          </select>
          <Button disabled={busy || !author} onClick={() => load()}>
            读取动态
          </Button>
        </div>
      ) : (
        <p>请先同步好友，在好友权限中允许阅读空间动态，并检查下方的默认策略。</p>
      )}
      {watches.isError && <p role="alert">读取定时设置失败，请刷新后再试。</p>}
      {author && writes && watches.data && (
        <details key={author} className="sub-card">
          <summary>关注这位好友的新动态 · {current?.mode==='comment'?'建议评论':current?.mode==='like'?'建议点赞':'未开启'}</summary>
          <div className="stack-xs">
            <p className="muted-sm">约每 15 分钟读取一次最新一页，首次跳过已有动态。遇到拍照、庆祝等内容时，按本地规则生成建议。每位好友 6 小时内最多一次，未经确认绝不发送。</p>
            {current && current.mode!=='off' && <p role="status">
              {watchLabels[current.state]??'请刷新状态'} {current.checkedAt && ' · '+new Date(current.checkedAt).toLocaleString('zh-CN')}
            </p>}
            <div className="inline-actions">
              <Button disabled={busy||!can('like')} onClick={()=>saveWatch(author,'like')}>开启点赞建议</Button>
              <Button disabled={busy||!can('comment')} onClick={()=>saveWatch(author,'comment')}>开启评论建议</Button>
              <Button disabled={busy} onClick={()=>void watches.refetch()}>刷新状态</Button>
            </div>
            <p className="muted-xs">切换或关闭会取消此前未处理的建议。权限有变化时需重新开启。</p>
          </div>
        </details>
      )}
      {watches.data?.items.filter(w=>w.mode!=='off').map(w=>
        <div key={w.author} className="inline-actions">
          <span>{friends.find(f=>f.externalUserId===w.author)?.displayName || w.author} · {w.mode==='comment'?'评论建议':'点赞建议'}</span>
          <Button disabled={busy} onClick={()=>saveWatch(w.author,'off')}>关闭关注</Button>
        </div>
      )}
      {busy && <p role="status">正在处理…</p>}
      {error && (
        <p role="alert" className="notice amber">
          {error}
        </p>
      )}
      {pending && (
        <p role="status" className="notice blue">
          申请已保存，尚未发送。<Link to="/proposals">核对并确认 →</Link>
        </p>
      )}
      {page && !page.items.length && <p>本页没有可显示的动态。</p>}
      {page?.items.map((post) => (
        <article key={post.postId} className="sub-card stack-sm">
          <strong>
            {post.nickname || author} · {post.postId}
          </strong>
          <div className="private-tool-data">{post.text}</div>
          {!!post.images && <span className="muted-xs">含 {post.images} 张图片，未加载原图</span>}
          <div className="inline-actions">
            {can('read_comments') && (
              <Button
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const r = await call<Comment>('read_comments', { ...args, postId: post.postId });
                    if (!r.result) throw Error();
                    expand({ postId: post.postId, data: r.result.outputSummary });
                  })
                }
              >
                查看评论
              </Button>
            )}
            {writes && can('like') && post.liked === false && (
              <Button
                disabled={busy}
                onClick={() => void run(() => submit('like', { ...args, postId: post.postId }))}
              >
                申请点赞
              </Button>
            )}
            {post.liked === true && <span>已点赞</span>}
            {writes && can('comment') && (
              <Button disabled={busy} onClick={() => compose({ post })}>
                写评论
              </Button>
            )}
          </div>
          {thread?.postId === post.postId && (
            <>
              <p className="muted-xs">
                {thread.data.unavailable ? '平台未返回评论详情' : '仅显示平台本次返回的部分评论'}
              </p>
              {thread.data.items.map((c) => (
                <div key={c.parentId} className="private-tool-data">
                  <strong>{c.nickname || c.replyUin}　</strong>
                  {c.text}
                  {writes && can('reply') && can('reply', c.replyUin) && (
                    <Button disabled={busy} onClick={() => compose({ post, reply: c })}>
                      回复
                    </Button>
                  )}
                </div>
              ))}
            </>
          )}
          {target?.post === post && editor()}
        </article>
      ))}
      {page?.nextCursor && (
        <Button disabled={busy} onClick={() => load(page.nextCursor)}>
          下一页
        </Button>
      )}
      {writes && publish && !target && editor()}
    </section>
  );
}

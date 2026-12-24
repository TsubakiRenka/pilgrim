import React, { useState, useEffect, useRef, useLayoutEffect } from 'react';
import { Tool, Face, Button, Glyph, Modal, Facts, Search, State } from './kit';
import { Picture, size } from './Media';
import { errorText, type View, type Asset } from './model';
function Chip({ file, remove }: { file: File; remove: () => void }) {
  const [url, set] = useState('');
  useEffect(() => {
    if (file.type.startsWith('image/')) {
      const href = URL.createObjectURL(file);
      set(href);
      return () => URL.revokeObjectURL(href);
    }
  }, [file]);
  return (
    <div className="chip">
      {url ? <img src={url} alt={file.name} /> : <Glyph name="book" />}
      <div className="grow">
        {file.name}
        <div className="muted">{size(file.size)}</div>
      </div>
      <Tool name="close" title={'移除 ' + file.name} onClick={remove} />
    </div>
  );
}
export function Chat({ data: d, port: p }: View) {
  const [files, attach] = useState<File[]>(d.chatDraft?.files ?? []),
    [draft, edit] = useState(d.chatDraft?.text ?? ''),
    [drag, hover] = useState(false),
    [busy, lock] = useState(false),
    [err, fail] = useState(''),
    [menu, set] = useState(false),
    [pic, open] = useState<Asset>(),
    [search, find] = useState(false),
    [q, change] = useState(''),
    [info, detail] = useState('');
  const input = useRef<HTMLInputElement>(null),
    area = useRef<HTMLTextAreaElement>(null),
    log = useRef<HTMLDivElement>(null),
    stick = useRef(true);
  useEffect(() => { d.chatDraft?.update(draft, files); }, [draft, files]);
  const limits = d.limits,
    visible = d.messages.filter(
      (m) =>
        !q ||
        [m.text, m.source, ...(m.assets?.map((a) => a.title) ?? [])]
          .join(' ')
          .toLowerCase()
          .includes(q.toLowerCase()),
    );
  const current = d.messages.find((m) => m.id === info);
  useLayoutEffect(() => {
    const el = area.current;
    if (el) {
      el.style.height = 'auto';
      el.style.height = Math.min(148, el.scrollHeight) + 'px';
    }
  }, [draft]);
  useLayoutEffect(() => {
    if (log.current && stick.current && !q) log.current.scrollTop = log.current.scrollHeight;
  }, [d.messages, d.streaming, q, files]);
  function add(list: File[]) {
    if (!limits || busy) {
      fail('附件暂不可用，请稍后再试。');
      return;
    }
    if (limits.maxAttachments !== undefined && files.length + list.length > limits.maxAttachments) {
      fail(`一次最多添加 ${limits.maxAttachments} 个附件。`);
      return;
    }
    for (const f of list) {
      const rule = Object.values(limits.kinds).find((k) => k.mimes.includes(f.type));
      if (!rule || !f.size) {
        fail('文件为空或格式暂不支持，请更换文件。');
        return;
      }
      const max = Math.min(rule.maxBytes, limits.httpBodyLimitBytes);
      if (f.size > max) {
        fail(f.name + ' 超过 ' + size(max) + '，请压缩后重试。');
        return;
      }
    }
    attach([...files, ...list]);
    fail('');
    set(false);
    area.current?.focus();
  }
  useEffect(() => {
    const el = log.current;
    if (!el) return;
    const obs = new ResizeObserver(() => {
      if (stick.current && !q) el.scrollTop = el.scrollHeight;
    });
    obs.observe(el);
    return () => obs.disconnect();
  }, [q]);
  const ready = !!(draft.trim() || files.length) && !busy && !d.streaming;
  async function submit() {
    if (!ready) return;
    lock(true);
    fail('');
    stick.current = true;
    try {
      await p.send(draft.trim(), files);
      edit('');
      attach([]);
      change('');
      find(false);
    } catch (e) {
      fail(errorText(e));
    } finally {
      lock(false);
      requestAnimationFrame(() => area.current?.focus());
    }
  }
  return (
    <section
      className={'talk' + (drag ? ' drag' : '')}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          hover(true);
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) hover(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        hover(false);
        if (e.dataTransfer.files.length) add(Array.from(e.dataTransfer.files));
      }}
    >
      {drag && <div className="drop">松开以添加附件，确认发送后才会上传</div>}
      <div className="chatbar line">
        <Face name={d.partner} url={d.avatar} />
        <div className="grow">
          <h1>{d.partner}</h1>
          <div className="muted">{d.streaming ? '正在回复…' : d.activity}</div>
        </div>
        <Tool
          name="search"
          title="搜索对话"
          onClick={() => {
            find(!search);
            change('');
          }}
        />
        <Tool name="more" title="对话选项" onClick={() => set(true)} />
      </div>
      {search && (
        <div className="finder">
          <Search value={q} change={change} hint="搜索已加载的消息" />
        </div>
      )}
      <div
        className="thread"
        role="log"
        aria-label="私聊记录"
        ref={log}
        onLoadCapture={() => {
          if (log.current && stick.current && !q) log.current.scrollTop = log.current.scrollHeight;
        }}
        onScroll={(e) => {
          const t = e.currentTarget;
          stick.current = t.scrollHeight - t.scrollTop - t.clientHeight < 72;
        }}
      >
        <div className="day">{q ? '找到 ' + visible.length + ' 条' : d.todayLabel}</div>
        {!visible.length && !q && <State kind="empty" text="想从哪件事聊起？" />}
        {visible.map((m, i) => {
          const prev = visible[i - 1],
            same = prev && prev.mine === m.mine && prev.source === m.source;
          return (
            <article key={m.id} className={'msg ' + (m.mine ? 'mine ' : '') + (same ? 'same' : '')}>
              {!m.mine && !same && <Face name={d.partner} url={d.avatar} />}
              <div className="body">
                {m.assets?.map((a) => <Picture key={a.id} item={a} open={() => open(a)} />)}
                {m.text && <div className="bubble">{m.text}</div>}
                {m.notice && <p role="status">{m.notice}</p>}
                <div className="line">
                  <button
                    className="stamp"
                    aria-label={'消息详情 ' + m.time}
                    onClick={() => detail(m.id)}
                  >
                    {m.source === 'Web' ? '' : m.source + ' · '}
                    {m.time}
                  </button>
                  {m.extra}
                </div>
              </div>
            </article>
          );
        })}
        {d.feedback}
      </div>
      <div className="dock">
        {err && (
          <div className="alert" role="alert">
            {err}
            <Button
              onClick={() => {
                fail('');
                area.current?.focus();
              }}
            >
              检查草稿
            </Button>
          </div>
        )}
        <div className="compose">
          {!!files.length && (
            <div className="picks">
              {files.map((f, i) => (
                <Chip
                  key={i}
                  file={f}
                  remove={() => {
                    if (!busy) attach(files.filter((_, j) => j !== i));
                  }}
                />
              ))}
            </div>
          )}
          <input
            ref={input}
            type="file"
            hidden
            multiple
            accept={
              limits
                ? Object.values(limits.kinds)
                    .flatMap((v) => v.mimes)
                    .join(',')
                : ''
            }
            onChange={(e) => {
              if (e.target.files?.length) add(Array.from(e.target.files));
              e.target.value = '';
            }}
          />
          <div className="line">
            <Tool name="plus" title="添加附件" disabled={busy} onClick={() => set(true)} />
            <textarea
              ref={area}
              rows={1}
              readOnly={busy}
              value={draft}
              aria-label="消息"
              placeholder={'给' + d.partner + '发消息…'}
              onChange={(e) => edit(e.target.value)}
              onPaste={(e) => {
                const fs = Array.from(e.clipboardData.files);
                if (fs.length) {
                  e.preventDefault();
                  add(fs);
                }
              }}
              onKeyDown={(e) => {
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  e.keyCode !== 229
                ) {
                  e.preventDefault();
                  void submit();
                }
              }}
            />
            {d.streaming ? (
              <Button disabled={!p.stop} onClick={p.stop}>
                停止
              </Button>
            ) : (
              <button className="send" disabled={!ready} aria-label="发送" onClick={submit}>
                <svg
                  viewBox="0 0 24 24"
                  width="22"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <path d="M12 20V4m-7 7 7-7 7 7" />
                </svg>
              </button>
            )}
          </div>
        </div>
        <div className="hint">
          {files.length
            ? '发送后才会上传 · ' + files.length + ' / 4'
            : limits
              ? '可粘贴截图或拖入文件　·　Shift + Enter 换行'
              : '附件暂不可用，可继续发送文字'}
        </div>
      </div>
      {menu && (
        <Modal title="对话与附件" close={() => set(false)}>
          <Button
            disabled={!limits || busy}
            onClick={() => {
              set(false);
              input.current?.click();
            }}
          >
            <Glyph name="image" />
            选择图片、音视频或文档
          </Button>
          <p className="muted">一次最多 4 个附件。添加后可以继续输入文字或移除文件。</p>
          {d.chatTools}
          {d.owner && <Button onClick={() => p.go('/consents')}>查看媒体与模型授权</Button>}
        </Modal>
      )}
      {pic && (
        <Modal title={pic.title} wide close={() => open(undefined)}>
          <Picture item={pic} />
          <p>{pic.understanding}</p>
        </Modal>
      )}
      {current && (
        <Modal title="消息详情" close={() => detail('')}>
          <Facts
            rows={[
              ['渠道', current.source],
              ['可见范围', current.scope],
              ['时间', current.time],
            ]}
          />
          {p.extras?.('message', current.id)}
        </Modal>
      )}
    </section>
  );
}

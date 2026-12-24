import React, { useEffect, useState } from 'react';
import { PageTitle, Field, Modal, Facts, Filter, State, Button, Emblem, useAction } from './kit';
import { errorText, type Impact, type Asset, type View } from './model';
export const size = (n: number) =>
  n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.ceil(n / 1024) + ' KB';
export const kinds = { image: '图片', video: '视频', audio: '音频', file: '文档' };
export function Picture({ item, open }: { item: Asset; open?: () => void }) {
  const [attempt, tryAgain] = useState(0);
  useEffect(() => tryAgain(0), [item.url, item.thumb]);
  if (attempt >= 2)
    return <State kind="error" text="无法载入媒体，请检查访问权限。" retry={() => tryAgain(0)} />;
  const fail = () => tryAgain((v) => v + 1);
  if (item.kind === 'audio' || item.kind === 'video') {
    const Player = item.kind;
    return (
      <Player
        key={attempt}
        aria-label={item.title}
        controls
        preload="none"
        onError={() => tryAgain(2)}
        src={item.url}
      />
    );
  }
  if (item.kind === 'file')
    return (
      <a className="line" href={item.url} download={item.title}>
        <Emblem name="book" />
        {item.title}
      </a>
    );
  const img = (
    <img alt={item.title} onError={fail} src={open && item.thumb && !attempt ? item.thumb : item.url} />
  );
  return open ? (
    <button className="photo" onClick={open}>
      {img}
    </button>
  ) : (
    img
  );
}
export function Library({ data, port, album = false }: View & { album?: boolean }) {
  const [filter, change] = useState('全部'),
    [id, select] = useState(''),
    [desc, edit] = useState(''),
    [impact, show] = useState<Impact>(),
    [err, error] = useState(''),
    [busy, lock] = useState(false);
  const assets = data.assets.filter((a) => !album || data.albumIds.includes(a.id)),
    item = assets.find((a) => a.id === id);
  const visible = assets.filter((a) => filter === '全部' || kinds[a.kind] === filter);
  const { confirm, modal } = useAction(port);
  const inspect = async () => {
    lock(true);
    error('');
    try {
      const res = await port.impact(id);
      if (res.mediaId !== id || !res.confirmationFingerprint) throw Error();
      show(res);
    } catch (e) {
      error(errorText(e));
    } finally {
      lock(false);
    }
  };
  return (
    <>
      <PageTitle
        title={album ? '相册' : '媒体库'}
        description={
          album
            ? '保存在共同回忆里的照片。'
            : '当前列表共 ' + assets.length + ' 项，占用 ' + size(assets.reduce((n, a) => n + a.size, 0))
        }
      />
      {!album && <Filter value={filter} onChange={change} labels={['全部', ...Object.values(kinds)]} />}
      <div className="gallery">
        {visible.map((a) => (
          <button
            className="tile"
            key={a.id}
            onClick={() => {
              select(a.id);
              edit(a.description ?? '');
              show(undefined);
              error('');
            }}
          >
            {a.kind === 'image' ? (
              <img
                alt=""
                loading="lazy"
                src={a.thumb || a.url}
                onError={(e) => {
                  if (e.currentTarget.src !== a.url && !e.currentTarget.dataset.retried) {
                    e.currentTarget.dataset.retried = '1';
                    e.currentTarget.src = a.url;
                  } else e.currentTarget.hidden = true;
                }}
              />
            ) : (
              <div className="slate">
                <Emblem name={a.kind === 'audio' ? 'volume' : a.kind === 'video' ? 'image' : 'book'} />
              </div>
            )}
            <b>{a.title}</b>
            <span className="muted">
              {a.source} · {size(a.size)}
            </span>
          </button>
        ))}
      </div>
      {!visible.length && (
        <State kind="empty" text={album ? '还没有一起保存的照片。' : '这里暂时没有这类文件。'} />
      )}
      {item && (
        <Modal title={item.title} wide close={() => select('')} busy={busy}>
          <Picture item={item} />
          <Facts
            rows={[
              ['来自', item.source],
              ['理解状态', item.understanding],
              ['关联内容', item.links.join('、') || '无'],
            ]}
          />
          {item.kind === 'video' && (
            <p className="muted">仅分析静态关键帧，未分析音频或连续动作，不能代表完整观看。</p>
          )}
          {data.owner ? (
            <>
              <Field label="你的说明" hint="与模型推断分别保存。">
                <textarea value={desc} onChange={(e) => edit(e.target.value)} />
              </Field>
              <div className="row">
                <Button
                  disabled={busy || desc === (item.description ?? '')}
                  onClick={() =>
                    confirm('保存你的说明？', desc || '清空现有说明', {
                      type: 'description',
                      id,
                      description: desc,
                    })
                  }
                >
                  保存说明
                </Button>
                <Button variant="danger" busy={busy} onClick={inspect}>
                  查看删除影响
                </Button>
              </div>
              {impact && impact.mediaId === id && (
                <div className="stack">
                  <h2>删除原件会同时影响</h2>
                  <Facts rows={impact.lines} />
                  <Button
                    variant="danger"
                    onClick={() =>
                      confirm(
                        '永久删除这份媒体？',
                        <>
                          <p>相册与对话中的引用将失去原件，相关派生数据也会被清理。</p>
                          <Facts rows={impact.lines} />
                        </>,
                        { type: 'delete', impact },
                        true,
                      )
                    }
                  >
                    继续删除
                  </Button>
                </div>
              )}
              {err && <State kind="error" text={err} />}
            </>
          ) : (
            <p>{item.description}</p>
          )}
          {port.extras?.('media', id)}
        </Modal>
      )}
      {modal}
    </>
  );
}

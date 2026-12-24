import React, { useId, useRef, useEffect, useState, type ReactNode } from 'react';
import { Icon, type IconName } from '../components/icons';
import { Button, State } from './components';
import { errorText, type Change, type Port, type Note } from './model';
export * from './components';
export function Glyph({ name }: { name: IconName }) {
  return <Icon name={name} className="glyph" />;
}
export function Tool({
  name,
  title,
  onClick,
  disabled,
}: {
  name: IconName;
  title: string;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      className="tool"
      disabled={disabled}
      type="button"
      title={title}
      aria-label={title}
      onClick={onClick}
    >
      <Glyph name={name} />
    </button>
  );
}
export function Emblem({ name }: { name: IconName }) {
  return (
    <span className={'emblem e-' + name}>
      <Glyph name={name} />
    </span>
  );
}
export function Face({ url, name }: { url?: string; name: string }) {
  return url ? (
    <img alt="" className="face" src={url} />
  ) : (
    <span className="face">{name.slice(0, 1)}</span>
  );
}
export function Modal({
  title,
  children,
  close,
  busy,
  wide,
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  busy?: boolean;
  wide?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null),
    id = useId();
  useEffect(() => {
    const el = ref.current!;
    el.showModal();
    return () => el.close();
  }, []);
  return (
    <dialog
      className={wide ? 'wide' : ''}
      aria-labelledby={id}
      ref={ref}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) close();
      }}
    >
      <div className="stack">
        <div className="row">
          <h2 id={id} className="grow">
            {title}
          </h2>
          <Tool name="close" title="关闭" onClick={close} disabled={busy} />
        </div>
        {children}
      </div>
    </dialog>
  );
}
export function useAction(port: Port) {
  const [ask, set] = useState<{
      title: string;
      body: ReactNode;
      action: Change;
      danger?: boolean;
    } | null>(null),
    [busy, lock] = useState(false),
    [error, fail] = useState('');
  const close = () => {
    set(null);
    fail('');
  };
  const confirm = (title: string, body: ReactNode, action: Change, danger = false) =>
    set({ title, body, action, danger });
  const modal = ask && (
    <Modal title={ask.title} close={close} busy={busy}>
      {ask.body}
      {error && <State kind="error" text={error} retry={port.retry} />}
      <div className="row end">
        <Button disabled={busy} onClick={close}>
          取消
        </Button>
        <Button
          variant={ask.danger ? 'danger' : 'primary'}
          busy={busy}
          disabled={!!error}
          onClick={async () => {
            lock(true);
            try {
              await port.save(ask.action);
              close();
            } catch (e) {
              fail(errorText(e));
            } finally {
              lock(false);
            }
          }}
        >
          确认
        </Button>
      </div>
    </Modal>
  );
  return { confirm, modal, busy };
}
export function Filter({
  labels,
  value,
  onChange,
}: {
  labels: string[];
  value: string;
  onChange: (s: string) => void;
}) {
  return (
    <div className="pills">
      {labels.map((label) => (
        <button key={label} aria-pressed={value === label} onClick={() => onChange(label)}>
          {label}
        </button>
      ))}
    </div>
  );
}
export function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return (
    <dl className="facts">
      {rows.map(([k, v], i) => (
        <div key={i}>
          <dt>{k}</dt>
          <dd>{v}</dd>
        </div>
      ))}
    </dl>
  );
}
export function List({
  items,
  empty,
  children,
}: {
  items: Note[];
  empty: string;
  children?: (n: Note) => ReactNode;
}) {
  return items.length ? (
    <div className="list">
      {items.map((n) => (
        <article className="entry" key={n.id}>
          <div className="line">
            {n.icon && <Emblem name={n.icon} />}
            <div className="grow">
              <div className="row">
                <h2 className="grow">{n.title}</h2>
                <span className="muted">{n.date}</span>
              </div>
              <p>{n.text}</p>
              <div className="meta">{[n.tag, n.source].filter(Boolean).join('  ·  ')}</div>
              {n.detail && (
                <details>
                  <summary>了解详情</summary>
                  {n.detail}
                </details>
              )}
              {children?.(n)}
            </div>
          </div>
        </article>
      ))}
    </div>
  ) : (
    <State kind="empty" text={empty} />
  );
}
export function Search({
  value,
  change,
  hint,
}: {
  value: string;
  change: (s: string) => void;
  hint: string;
}) {
  return (
    <label className="search">
      <Glyph name="search" />
      <input
        type="search"
        aria-label={hint}
        placeholder={hint}
        value={value}
        onChange={(e) => change(e.target.value)}
      />
    </label>
  );
}

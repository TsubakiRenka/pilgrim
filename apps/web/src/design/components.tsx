import React, { useId, useRef, useEffect } from 'react';
import './tokens.css';
export function Panel({ children, className = '' }: { children: React.ReactNode; className?: string }) {
  return <section className={'panel ' + className}>{children}</section>;
}
export function PageTitle({
  title,
  description,
  action,
}: {
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <header className="row">
      <div className="grow">
        <h1>{title}</h1>
        {description && <p className="muted">{description}</p>}
      </div>
      {action}
    </header>
  );
}
export function Button({
  variant = 'secondary',
  busy = false,
  children,
  disabled,
  ...props
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'danger';
  busy?: boolean;
}) {
  return (
    <button
      {...props}
      type={props.type ?? 'button'}
      className={'btn ' + variant}
      disabled={disabled || busy}
      aria-busy={busy}
    >
      {busy ? '处理中…' : children}
    </button>
  );
}
export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactElement;
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {React.cloneElement(children, { id, 'aria-describedby': hint ? id + '-hint' : undefined })}
      {hint && (
        <span id={id + '-hint'} className="muted">
          {hint}
        </span>
      )}
    </div>
  );
}
export function Status({
  label,
  tone = 'neutral',
}: {
  label: string;
  tone?: 'neutral' | 'ok' | 'error';
}) {
  return <span className={'status ' + tone}>{label}</span>;
}
export function State({
  kind,
  text,
  retry,
}: {
  kind: 'loading' | 'empty' | 'error' | 'unauthorized' | 'disabled';
  text: string;
  retry?: () => void;
}) {
  return (
    <div className={kind === 'error' ? 'alert' : 'empty'} role={kind === 'error' ? 'alert' : 'status'}>
      {text}
      {retry && (
        <div>
          <Button onClick={retry}>重试</Button>
        </div>
      )}
    </div>
  );
}
export function PluginCard({
  name,
  description,
  status,
  tone,
  onManage,
}: {
  name: string;
  description: string;
  status: string;
  tone?: 'neutral' | 'ok' | 'error';
  onManage: () => void;
}) {
  return (
    <Panel className="plugin">
      <h2>{name}</h2>
      <p className="muted grow">{description}</p>
      <div className="row footer">
        <div className="grow">
          <Status label={status} tone={tone} />
        </div>
        <Button onClick={onManage}>管理</Button>
      </div>
    </Panel>
  );
}
export function Confirm({
  open,
  title,
  children,
  onClose,
  onConfirm,
  busy = false,
}: {
  open: boolean;
  title: string;
  children: React.ReactNode;
  onClose: () => void;
  onConfirm: () => void;
  busy?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const id = useId();
  useEffect(() => {
    const d = ref.current;
    if (!d) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog
      ref={ref}
      aria-labelledby={id}
      onCancel={(e) => {
        e.preventDefault();
        if (!busy) onClose();
      }}
    >
      <div className="stack">
        <h2 id={id}>{title}</h2>
        {children}
        <div className="row">
          <Button disabled={busy} onClick={onClose}>
            取消
          </Button>
          <Button variant="primary" busy={busy} onClick={onConfirm}>
            确认
          </Button>
        </div>
      </div>
    </dialog>
  );
}

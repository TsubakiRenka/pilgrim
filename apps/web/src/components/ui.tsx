import React, { useEffect, useId, useRef } from 'react';
import { Icon, type IconName } from './icons';
import { Button as DesignButton, Panel } from '../design/components';

/**
 * Host-facing compatibility layer over the delivered v2 design system.
 *
 * M15.5.2 Stage 3.1: every official page imports these primitives. They now
 * render the shared `.pui` components/tokens from `apps/web/src/design`
 * instead of maintaining a second visual language. Business pages keep their
 * existing controllers and API calls; only presentation ownership moved here.
 */

export function cn(...parts: (string | false | null | undefined)[]) {
  return parts.filter(Boolean).join(' ');
}

export function formatDate(value?: string | null) {
  if (!value) return '—';
  try {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return value;
    return d.toLocaleString('zh-CN', { hour12: false });
  } catch {
    return value;
  }
}

export function PageHeader({
  title,
  description,
  action,
  eyebrow,
}: {
  title: string;
  description?: string;
  action?: React.ReactNode;
  eyebrow?: string;
}) {
  return (
    <header className="row page-head">
      <div className="grow">
        {eyebrow && <div className="eyebrow">{eyebrow}</div>}
        <h1>{title}</h1>
        {description && <p className="muted">{description}</p>}
      </div>
      {action && <div className="page-actions">{action}</div>}
    </header>
  );
}

export function SectionHeader({
  title,
  description,
  action,
  icon,
  className,
}: {
  title: string;
  description?: string;
  action?: React.ReactNode;
  icon?: IconName;
  className?: string;
}) {
  return (
    <div className={cn('row section-head', className)}>
      <div className="row grow" style={{ alignItems: 'flex-start', gap: 10 }}>
        {icon && (
          <span className="section-icon" aria-hidden>
            <Icon name={icon} />
          </span>
        )}
        <div className="grow">
          <h2>{title}</h2>
          {description && <p className="muted">{description}</p>}
        </div>
      </div>
      {action && <div className="page-actions">{action}</div>}
    </div>
  );
}

export function Card({
  children,
  className,
  ...rest
}: React.HTMLAttributes<HTMLDivElement> & {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <Panel className={className} {...rest}>
      {children}
    </Panel>
  );
}

type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost';

export function Button({
  children,
  variant = 'primary',
  loading,
  className,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: ButtonVariant;
  loading?: boolean;
}) {
  const mapped = {
    primary: 'primary',
    secondary: 'secondary',
    danger: 'danger',
    ghost: 'ghost',
  }[variant] as 'primary' | 'secondary' | 'danger' | 'ghost';
  // Keep layout-only utility classes (width/grow/spacing) but never let a
  // caller re-skin the shared button with the old palette.
  const layoutOnly = (className ?? '')
    .split(/\s+/)
    .filter((c) => c && /^(w-|min-w-|max-w-|shrink|grow|flex-|self-|ml-|mr-|mt-|mb-|hidden|sm:|md:|lg:)/.test(c))
    .join(' ');
  return (
    <DesignButton
      {...rest}
      variant={mapped}
      busy={Boolean(loading)}
      className={layoutOnly}
    >
      {children}
    </DesignButton>
  );
}

export function Field({
  label,
  hint,
  children,
  required,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
  required?: boolean;
}) {
  return (
    <label className="field">
      <span className="field-label">
        {label}
        {required && (
          <span aria-hidden style={{ color: 'var(--danger)', marginLeft: 2 }}>
            *
          </span>
        )}
      </span>
      {children}
      {hint && <span className="muted">{hint}</span>}
    </label>
  );
}

export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={cn('control', props.className)} />;
}

export function Textarea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...props} className={cn('control', props.className)} />;
}

export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} className={cn('control', props.className)} />;
}

const toneClass: Record<string, string> = {
  gray: '',
  green: 'green',
  blue: 'blue',
  amber: 'amber',
  red: 'red',
  violet: 'violet',
};

export type BadgeTone = keyof typeof toneClass;

export function Badge({
  children,
  tone = 'gray',
}: {
  children: React.ReactNode;
  tone?: BadgeTone;
}) {
  return <span className={cn('tag', toneClass[tone])}>{children}</span>;
}

export function InfoBanner({
  children,
  tone = 'blue',
  className,
}: {
  children: React.ReactNode;
  tone?: 'blue' | 'amber' | 'red' | 'green' | 'gray';
  className?: string;
}) {
  return <div className={cn('notice', tone, className)}>{children}</div>;
}

export function Empty({ text = '暂无数据' }: { text?: string }) {
  return (
    <div className="state empty" role="status">
      <span className="state-icon" aria-hidden>
        <Icon name="book" className="glyph" />
      </span>
      <span>{text}</span>
    </div>
  );
}

export function Spinner({ text }: { text?: string }) {
  return (
    <div className="state loading" role="status">
      <span className="spinner" aria-hidden />
      <span>{text ?? '加载中…'}</span>
    </div>
  );
}

export function ErrorText({ error }: { error: unknown }) {
  if (!error) return null;
  const raw = error instanceof Error ? error.message.trim() : '';
  const message = /failed to fetch|load failed|networkerror/i.test(raw)
    ? '网络异常：读取失败，请检查连接后重试。'
    : error instanceof DOMException && error.name === 'AbortError'
      ? '请求超时，请稍后重试。'
      : raw || '操作失败，请稍后重试';
  return (
    <div role="alert" className="notice red error">
      {message}
    </div>
  );
}

export function Tabs({
  tabs,
  value,
  onChange,
  ariaLabel,
  className,
}: {
  tabs: Array<{ key: string; label: string; count?: number }>;
  value: string;
  onChange: (key: string) => void;
  ariaLabel: string;
  className?: string;
}) {
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return;
    const buttons = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('button[role="tab"]'));
    if (buttons.length === 0) return;
    const idx = buttons.findIndex((b) => b === document.activeElement);
    let next = idx;
    if (e.key === 'ArrowRight') next = idx < 0 ? 0 : (idx + 1) % buttons.length;
    if (e.key === 'ArrowLeft') next = idx <= 0 ? buttons.length - 1 : idx - 1;
    if (e.key === 'Home') next = 0;
    if (e.key === 'End') next = buttons.length - 1;
    e.preventDefault();
    const target = buttons[next];
    target?.focus();
    const key = target?.getAttribute('data-tab-key');
    if (key) onChange(key);
  };
  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      onKeyDown={onKeyDown}
      className={cn('tabs max-w-full', className)}
    >
      {tabs.map((tab) => {
        const active = tab.key === value;
        return (
          <button
            key={tab.key}
            type="button"
            role="tab"
            data-tab-key={tab.key}
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(tab.key)}
          >
            {tab.label}
            {typeof tab.count === 'number' && <span className="tabs-count">{tab.count}</span>}
          </button>
        );
      })}
    </div>
  );
}

export function Modal({
  open,
  title,
  onClose,
  children,
  footer,
  size = 'md',
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
  size?: 'sm' | 'md' | 'lg' | 'xl';
}) {
  const titleId = useId();
  const dialogRef = useRef<HTMLDivElement>(null);
  const restoreFocusRef = useRef<Element | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    restoreFocusRef.current = document.activeElement;
    const node = dialogRef.current;
    const focusable = () =>
      node
        ? Array.from(
            node.querySelectorAll<HTMLElement>(
              'a[href],button:not([disabled]),textarea:not([disabled]),input:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])',
            ),
          ).filter((el) => el.getAttribute('aria-hidden') !== 'true' && el.offsetParent !== null)
        : [];
    const first = focusable()[0];
    (first ?? node)?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') return;
      const items = focusable();
      if (items.length === 0) {
        event.preventDefault();
        node?.focus();
        return;
      }
      const currentIndex = items.indexOf(document.activeElement as HTMLElement);
      if (event.shiftKey) {
        if (currentIndex <= 0) {
          event.preventDefault();
          items[items.length - 1]?.focus();
        }
      } else if (currentIndex === -1 || currentIndex === items.length - 1) {
        event.preventDefault();
        items[0]?.focus();
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('keydown', onKeyDown, true);
      const previous = restoreFocusRef.current as HTMLElement | null;
      if (previous && typeof previous.focus === 'function' && document.contains(previous)) {
        previous.focus();
      }
    };
  }, [open]);

  if (!open) return null;
  return (
    <div
      className="modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onTouchEnd={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <button
        type="button"
        className="modal-backdrop-hit"
        aria-label="关闭弹窗"
        tabIndex={-1}
        onClick={onClose}
      />
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={cn('modal-card', size)}
      >
        <div className="modal-head">
          <h2 id={titleId}>{title}</h2>
          <button
            type="button"
            onClick={onClose}
            data-testid="modal-close"
            className="tool"
            aria-label="关闭"
          >
            <Icon name="close" className="glyph" />
          </button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

// 常见状态中文映射与配色。
const STATUS_META: Record<string, { label: string; tone: BadgeTone }> = {
  candidate: { label: '候选', tone: 'amber' },
  validated: { label: '已校验', tone: 'blue' },
  active: { label: '生效中', tone: 'green' },
  superseded: { label: '已替代', tone: 'gray' },
  retracted: { label: '已撤回', tone: 'red' },
  tombstoned: { label: '已删除', tone: 'gray' },
  proposed: { label: '待处理', tone: 'amber' },
  evaluating: { label: '评估中', tone: 'blue' },
  paused: { label: '已暂停', tone: 'gray' },
  blocked: { label: '受阻', tone: 'red' },
  completed: { label: '已完成', tone: 'green' },
  abandoned: { label: '已放弃', tone: 'gray' },
  expired: { label: '已过期', tone: 'gray' },
  cancelled: { label: '已取消', tone: 'gray' },
  rejected: { label: '已拒绝', tone: 'red' },
  discovered: { label: '发现', tone: 'amber' },
  exploring: { label: '探索中', tone: 'blue' },
  established: { label: '已建立', tone: 'green' },
  dormant: { label: '休眠', tone: 'gray' },
  archived: { label: '已归档', tone: 'gray' },
  repair_pending: { label: '待修复', tone: 'amber' },
  approved: { label: '已批准', tone: 'blue' },
  applied: { label: '已应用', tone: 'green' },
  pending: { label: '待确认', tone: 'amber' },
  confirmed: { label: '已确认', tone: 'blue' },
  authorized: { label: '已授权', tone: 'blue' },
  denied: { label: '已拒绝', tone: 'red' },
  timed_out: { label: '执行超时', tone: 'red' },
  unknown_external_outcome: { label: '结果未知', tone: 'amber' },
  conflicted: { label: '存在冲突', tone: 'amber' },
  revoked: { label: '已撤销', tone: 'gray' },
  ready: { label: '就绪', tone: 'blue' },
  executing: { label: '执行中', tone: 'blue' },
  succeeded: { label: '成功', tone: 'green' },
  failed: { label: '失败', tone: 'red' },
  dead: { label: '死信', tone: 'red' },
  queued: { label: '排队中', tone: 'gray' },
  running: { label: '运行中', tone: 'blue' },
  retry_wait: { label: '等待重试', tone: 'amber' },
  pending_confirmation: { label: '待确认', tone: 'amber' },
  pending_approval: { label: '待批准', tone: 'amber' },
  draft: { label: '草稿', tone: 'gray' },
  planned: { label: '已计划', tone: 'blue' },
  attempted: { label: '已尝试', tone: 'amber' },
  skipped: { label: '已跳过', tone: 'gray' },
  withdrawn: { label: '已撤回', tone: 'gray' },
  inactive: { label: '未启用', tone: 'gray' },
  enabled: { label: '已启用', tone: 'green' },
  disabled: { label: '已停用', tone: 'gray' },
  connected: { label: '已连接', tone: 'green' },
  unverified: { label: '未验证', tone: 'amber' },
  owner: { label: '所有者', tone: 'blue' },
  member: { label: '成员', tone: 'gray' },
  paused_by_user: { label: '你已暂停', tone: 'gray' },
  ended_by_user: { label: '你已结束', tone: 'red' },
};

export function StatusBadge({ status }: { status?: string | null }) {
  if (!status) return <Badge>未知</Badge>;
  const meta = STATUS_META[status] ?? { label: '状态未知', tone: 'gray' as const };
  return <Badge tone={meta.tone}>{meta.label}</Badge>;
}

export const STATE_LABELS: Record<string, string> = Object.fromEntries(
  Object.entries(STATUS_META).map(([k, v]) => [k, v.label]),
);

import React, { useEffect, useId, useRef } from 'react';
import { Icon, type IconName } from './icons';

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
    <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
      <div className="min-w-0">
        {eyebrow && (
          <div className="mb-1 text-xs font-medium tracking-normal text-brand-700">{eyebrow}</div>
        )}
        <h1 className="text-xl font-semibold tracking-tight text-slate-900 md:text-2xl">{title}</h1>
        {description && <p className="mt-1.5 max-w-3xl text-sm leading-6 text-slate-600">{description}</p>}
      </div>
      {action && <div className="flex shrink-0 flex-wrap items-center gap-2">{action}</div>}
    </div>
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
    <div className={cn('flex flex-wrap items-start justify-between gap-3', className)}>
      <div className="flex min-w-0 items-start gap-2.5">
        {icon && (
          <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-700">
            <Icon name={icon} className="h-4 w-4" />
          </span>
        )}
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-slate-900">{title}</h2>
          {description && <p className="mt-0.5 text-sm leading-5 text-slate-600">{description}</p>}
        </div>
      </div>
      {action && <div className="flex shrink-0 flex-wrap items-center gap-2">{action}</div>}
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
    <div {...rest} className={cn('pilgrim-card p-4', className)}>
      {children}
    </div>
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
  const styles: Record<ButtonVariant, string> = {
    primary: 'bg-brand-600 text-white shadow-sm hover:bg-brand-700 disabled:bg-brand-100 disabled:text-brand-700/60',
    secondary:
      'border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 disabled:text-slate-400',
    danger: 'bg-rose-700 text-white hover:bg-rose-800 disabled:bg-rose-200',
    ghost: 'text-slate-600 hover:bg-slate-100',
  };
  return (
    <button
      className={cn(
        'inline-flex items-center justify-center gap-1.5 rounded-lg px-3.5 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed',
        styles[variant],
        className,
      )}
      disabled={loading || rest.disabled}
      {...rest}
    >
      {loading && (
        <span aria-hidden className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
      )}
      {children}
    </button>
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
    <label className="block">
      <span className="mb-1 block text-sm font-medium text-slate-700">
        {label}
        {required && <span className="ml-0.5 text-rose-700" aria-hidden>*</span>}
      </span>
      {children}
      {hint && <span className="mt-1 block text-xs leading-5 text-slate-600">{hint}</span>}
    </label>
  );
}

const inputClass =
  'w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 outline-none placeholder:text-slate-400 focus:border-brand-600 focus:ring-2 focus:ring-brand-100 disabled:bg-slate-50 disabled:text-slate-500';

export function Input(props: React.InputHTMLAttributes<HTMLInputElement>) {
  return <input {...props} className={cn(inputClass, props.className)} />;
}

export function Textarea(props: React.TextareaHTMLAttributes<HTMLTextAreaElement>) {
  return <textarea {...props} className={cn(inputClass, 'min-h-[80px]', props.className)} />;
}

export function Select(props: React.SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} className={cn(inputClass, props.className)} />;
}

const toneMap: Record<string, string> = {
  gray: 'bg-slate-100 text-slate-700',
  green: 'bg-emerald-100 text-emerald-800',
  blue: 'bg-sky-100 text-sky-800',
  amber: 'bg-amber-100 text-amber-900',
  red: 'bg-rose-100 text-rose-800',
  violet: 'bg-violet-100 text-violet-800',
};

export type BadgeTone = keyof typeof toneMap;

export function Badge({
  children,
  tone = 'gray',
}: {
  children: React.ReactNode;
  tone?: BadgeTone;
}) {
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium',
        toneMap[tone],
      )}
    >
      {children}
    </span>
  );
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
  const styles = {
    blue: 'border-sky-200 bg-sky-50 text-sky-900',
    amber: 'border-amber-200 bg-amber-50 text-amber-900',
    red: 'border-rose-200 bg-rose-50 text-rose-800',
    green: 'border-emerald-200 bg-emerald-50 text-emerald-800',
    gray: 'border-slate-200 bg-slate-50 text-slate-700',
  }[tone];
  return (
    <div className={cn('rounded-xl border px-3.5 py-2.5 text-sm leading-6', styles, className)}>
      {children}
    </div>
  );
}

export function Empty({ text = '暂无数据' }: { text?: string }) {
  return (
    <div className="flex flex-col items-center justify-center py-12 text-sm text-slate-600">
      <span className="mb-2 flex h-10 w-10 items-center justify-center rounded-full bg-slate-100 text-slate-500" aria-hidden>
        <Icon name="book" className="h-5 w-5" />
      </span>
      {text}
    </div>
  );
}

export function Spinner({ text }: { text?: string }) {
  return (
    <div role="status" className="flex items-center justify-center gap-2 py-12 text-sm text-slate-600">
      <span aria-hidden className="h-4 w-4 animate-spin rounded-full border-2 border-brand-500 border-t-transparent" />
      {text ?? '加载中…'}
    </div>
  );
}

export function ErrorText({ error }: { error: unknown }) {
  if (!error) return null;
  const message = error instanceof Error ? error.message : '操作失败，请稍后重试';
  return (
    <div role="alert" className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-800">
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
      className={cn('pilgrim-scroll-x flex max-w-full gap-1 rounded-lg bg-slate-100/80 p-1', className)}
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
            className={cn(
              'inline-flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-1.5 text-sm transition-colors',
              active ? 'bg-white font-semibold text-slate-900 shadow-sm' : 'text-slate-600 hover:text-slate-900',
            )}
          >
            {tab.label}
            {typeof tab.count === 'number' && (
              <span
                className={cn(
                  'rounded-full px-1.5 py-0.5 text-[11px] font-semibold',
                  active ? 'bg-brand-50 text-brand-700' : 'bg-slate-200 text-slate-700',
                )}
              >
                {tab.count}
              </span>
            )}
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
  const widthClass = { sm: 'max-w-md', md: 'max-w-lg', lg: 'max-w-2xl', xl: 'max-w-4xl' }[size];
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/35 p-3 md:p-4"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        className={cn('max-h-[92vh] w-full overflow-y-auto rounded-2xl bg-white p-5 shadow-xl outline-none md:p-6', widthClass)}
      >
        <div className="mb-4 flex items-center justify-between gap-2">
          <h2 id={titleId} className="text-lg font-semibold text-slate-900">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            data-testid="modal-close"
            className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-lg p-1 text-slate-600 hover:bg-slate-100"
            aria-label="关闭"
          >
            <Icon name="close" className="h-5 w-5" />
          </button>
        </div>
        <div className="space-y-3">{children}</div>
        {footer && <div className="mt-5 flex justify-end gap-2">{footer}</div>}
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
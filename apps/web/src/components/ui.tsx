import React, { useEffect, useId, useRef } from 'react';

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
}: {
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="mb-5 flex flex-wrap items-start justify-between gap-3">
      <div>
        <h1 className="text-xl font-semibold text-slate-800">{title}</h1>
        {description && <p className="mt-1 text-sm text-slate-600">{description}</p>}
      </div>
      {action}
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
    <div {...rest} className={cn('rounded-xl border border-slate-200 bg-white p-5 shadow-sm', className)}>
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
    primary: 'bg-sky-800 text-white hover:bg-sky-900 disabled:bg-sky-300',
    secondary:
      'border border-slate-300 bg-white text-slate-700 hover:bg-slate-50 disabled:text-slate-400',
    danger: 'bg-rose-600 text-white hover:bg-rose-700 disabled:bg-rose-300',
    ghost: 'text-slate-600 hover:bg-slate-100',
  };
  return (
    <button
      className={cn(
        'inline-flex min-h-[44px] items-center justify-center gap-1.5 rounded-lg px-3.5 py-2 text-sm font-medium transition-colors disabled:cursor-not-allowed',
        styles[variant],
        className,
      )}
      disabled={loading || rest.disabled}
      {...rest}
    >
      {loading && (
        <span className="h-3.5 w-3.5 animate-spin rounded-full border-2 border-current border-t-transparent" />
      )}
      {children}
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
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className="mb-1 block text-sm font-medium text-slate-700">{label}</span>
      {children}
      {hint && <span className="mt-1 block text-xs text-slate-600">{hint}</span>}
    </label>
  );
}

const inputClass =
  'min-h-[44px] w-full rounded-lg border border-slate-300 px-3 py-2 text-sm text-slate-800 outline-none focus:border-sky-600 focus:ring-2 focus:ring-sky-100';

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
  gray: 'bg-slate-100 text-slate-600',
  green: 'bg-emerald-100 text-emerald-700',
  blue: 'bg-sky-100 text-sky-700',
  amber: 'bg-amber-100 text-amber-700',
  red: 'bg-rose-100 text-rose-700',
  violet: 'bg-violet-100 text-violet-700',
};

export function Badge({
  children,
  tone = 'gray',
}: {
  children: React.ReactNode;
  tone?: keyof typeof toneMap;
}) {
  return (
    <span
      className={cn(
        'inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium',
        toneMap[tone],
      )}
    >
      {children}
    </span>
  );
}

export function Empty({ text = '暂无数据' }: { text?: string }) {
  return (
    <div className="flex flex-col items-center justify-center py-12 text-sm text-slate-600">
      <span className="mb-2 text-3xl">🗂️</span>
      {text}
    </div>
  );
}

export function Spinner({ text }: { text?: string }) {
  return (
    <div className="flex items-center justify-center gap-2 py-12 text-sm text-slate-600">
      <span className="h-4 w-4 animate-spin rounded-full border-2 border-indigo-400 border-t-transparent" />
      {text ?? '加载中…'}
    </div>
  );
}

export function ErrorText({ error }: { error: unknown }) {
  if (!error) return null;
  const message =
    error instanceof Error ? error.message : '操作失败，请稍后重试';
  return (
    <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-sm text-rose-700">
      {message}
    </div>
  );
}

export function Modal({
  open,
  title,
  onClose,
  children,
  footer,
}: {
  open: boolean;
  title: string;
  onClose: () => void;
  children: React.ReactNode;
  footer?: React.ReactNode;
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
          ).filter((el) => el.getAttribute('aria-hidden') !== 'true')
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
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/30 p-4"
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
        className="max-h-[90vh] w-full max-w-lg overflow-y-auto rounded-xl bg-white p-6 shadow-xl outline-none"
      >
        <div className="mb-4 flex items-center justify-between gap-2">
          <h2 id={titleId} className="text-lg font-semibold text-slate-800">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            data-testid="modal-close"
            className="flex min-h-[44px] min-w-[44px] items-center justify-center rounded-md p-1 text-slate-600 hover:bg-slate-100"
            aria-label="关闭"
          >
            ✕
          </button>
        </div>
        <div className="space-y-3">{children}</div>
        {footer && <div className="mt-5 flex justify-end gap-2">{footer}</div>}
      </div>
    </div>
  );
}

// 常见状态中文映射与配色。
const STATUS_META: Record<string, { label: string; tone: keyof typeof toneMap }> = {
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
  paused_by_user: { label: '用户暂停', tone: 'gray' },
  ended_by_user: { label: '用户结束', tone: 'red' },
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
};

export function StatusBadge({ status }: { status?: string | null }) {
  if (!status) return <Badge>未知</Badge>;
  const meta = STATUS_META[status] ?? { label: status, tone: 'gray' as const };
  return <Badge tone={meta.tone}>{meta.label}</Badge>;
}

export const STATE_LABELS: Record<string, string> = Object.fromEntries(
  Object.entries(STATUS_META).map(([k, v]) => [k, v.label]),
);

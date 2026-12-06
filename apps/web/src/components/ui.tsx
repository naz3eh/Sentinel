'use client';

import { useState, type ReactNode } from 'react';
import type { Tone } from '@/lib/decisions';

export function cx(...parts: (string | false | null | undefined)[]): string {
  return parts.filter(Boolean).join(' ');
}

const TONES: Record<Tone, string> = {
  green: 'bg-emerald-50 text-emerald-800 ring-emerald-600/20',
  amber: 'bg-amber-50 text-amber-800 ring-amber-600/25',
  red: 'bg-red-50 text-red-800 ring-red-600/20',
  neutral: 'bg-zinc-100 text-zinc-700 ring-zinc-500/20',
};

export function Badge({ tone = 'neutral', children }: { tone?: Tone; children: ReactNode }) {
  return (
    <span
      className={cx(
        'inline-flex items-center rounded-md px-2 py-0.5 text-xs font-medium ring-1 ring-inset',
        TONES[tone],
      )}
    >
      {children}
    </span>
  );
}

export function Panel({
  id,
  eyebrow,
  title,
  description,
  actions,
  children,
}: {
  id: string;
  eyebrow: string;
  title: string;
  description: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section id={id} aria-labelledby={`${id}-title`} className="rounded-2xl border border-zinc-200 bg-white">
      <header className="flex items-start justify-between gap-6 border-b border-zinc-100 px-8 pt-7 pb-6">
        <div>
          <p className="text-xs font-medium tracking-wide text-indigo-600 uppercase">{eyebrow}</p>
          <h2 id={`${id}-title`} className="mt-1 text-xl font-semibold tracking-tight text-zinc-900">
            {title}
          </h2>
          <p className="mt-1 max-w-2xl text-sm text-zinc-500">{description}</p>
        </div>
        {actions ? <div className="flex shrink-0 items-center gap-2">{actions}</div> : null}
      </header>
      <div className="px-8 py-6">{children}</div>
    </section>
  );
}

export function SubHeading({ children, note }: { children: ReactNode; note?: ReactNode }) {
  return (
    <div className="mb-3 flex items-baseline justify-between gap-4">
      <h3 className="text-sm font-semibold text-zinc-900">{children}</h3>
      {note ? <p className="text-xs text-zinc-500">{note}</p> : null}
    </div>
  );
}

export function Skeleton({ rows = 3 }: { rows?: number }) {
  return (
    <div className="space-y-3" aria-busy="true" aria-label="Loading">
      {Array.from({ length: rows }, (_, i) => (
        <div key={i} className="h-12 animate-pulse rounded-lg bg-zinc-100" />
      ))}
    </div>
  );
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="rounded-xl border border-dashed border-zinc-200 px-6 py-8 text-center">
      <p className="text-sm font-medium text-zinc-700">{title}</p>
      {children ? <p className="mx-auto mt-1 max-w-md text-sm text-zinc-500">{children}</p> : null}
    </div>
  );
}

export function ErrorNote({ children }: { children: ReactNode }) {
  return (
    <div role="alert" className="rounded-xl border border-red-200 bg-red-50 px-5 py-4 text-sm text-red-800">
      {children}
    </div>
  );
}

export function truncateMiddle(s: string, head = 10, tail = 6): string {
  return s.length <= head + tail + 1 ? s : `${s.slice(0, head)}…${s.slice(-tail)}`;
}

/** A truncated ID: click to copy the full value, with an optional explorer link. */
export function CopyId({
  value,
  href,
  head,
  tail,
  label,
}: {
  value: string;
  href?: string;
  head?: number;
  tail?: number;
  label?: string;
}) {
  const [copied, setCopied] = useState(false);
  const copy = (e: React.MouseEvent) => {
    e.stopPropagation();
    void navigator.clipboard?.writeText(value).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1200);
      },
      () => undefined,
    );
  };
  return (
    <span className="inline-flex items-center gap-1.5 whitespace-nowrap">
      <button
        type="button"
        onClick={copy}
        title={`${value} (click to copy)`}
        aria-label={`Copy ${label ?? value}`}
        className="rounded font-mono text-[13px] text-zinc-700 decoration-zinc-300 underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-indigo-500"
      >
        {copied ? 'Copied' : truncateMiddle(value, head, tail)}
      </button>
      {href ? (
        <a
          href={href}
          target="_blank"
          rel="noreferrer"
          onClick={(e) => e.stopPropagation()}
          className="text-xs font-medium text-indigo-600 hover:text-indigo-800"
          aria-label={`Open ${label ?? value} on HashScan`}
          title="Open on HashScan"
        >
          HashScan ↗
        </a>
      ) : null}
    </span>
  );
}

export function ViewRaw({ data, label = 'View raw' }: { data: unknown; label?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setOpen((o) => !o);
        }}
        aria-expanded={open}
        className="text-xs font-medium text-zinc-500 hover:text-zinc-800"
      >
        {open ? 'Hide raw' : label}
      </button>
      {open ? (
        <pre className="mt-2 max-h-80 overflow-auto rounded-lg bg-zinc-50 p-4 font-mono text-xs leading-relaxed text-zinc-700 ring-1 ring-zinc-200">
          {JSON.stringify(data, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}
        </pre>
      ) : null}
    </div>
  );
}

export function Button({
  children,
  variant = 'secondary',
  className,
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'secondary' }) {
  return (
    <button
      {...rest}
      className={cx(
        'inline-flex h-9 items-center justify-center rounded-lg px-3.5 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50',
        variant === 'primary'
          ? 'bg-indigo-600 text-white hover:bg-indigo-700'
          : 'border border-zinc-200 bg-white text-zinc-700 hover:bg-zinc-50',
        className,
      )}
    >
      {children}
    </button>
  );
}

/** `2026-12-06 09:11 UTC`. Deterministic: no locale or time zone. */
export function formatTime(iso: string): string {
  const m = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(:\d{2})?/.exec(iso);
  if (!m) return iso;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  const s = d.toISOString();
  return `${s.slice(0, 10)} ${s.slice(11, 16)} UTC`;
}

export function Num({ children, className }: { children: ReactNode; className?: string }) {
  return <span className={cx('tabular-nums', className)}>{children}</span>;
}

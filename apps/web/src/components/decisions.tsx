'use client';

import { useState } from 'react';
import { formatAmount } from '@sentinel/shared/assets';
import {
  hashscanAccountUrl,
  hashscanTxUrl,
  type MirrorNetwork,
  type TopicEvent,
} from '@sentinel/shared/mirror';
import { config } from '@/lib/config';
import { groupDecisions, verdictTone, type DecisionGroup } from '@/lib/decisions';
import { NO_TRADE, reasonText } from '@/lib/reasons';
import { displayAmount, formatBps, groupThousands, outputToken, unitOf } from '@/lib/units';
import { Badge, CopyId, Empty, ErrorNote, Num, Skeleton, SubHeading, ViewRaw, cx, formatTime } from './ui';

const ACCOUNT = /^0\.0\.\d+$/;

function accountHref(network: MirrorNetwork, id: string): string | undefined {
  return ACCOUNT.test(id) ? hashscanAccountUrl(network, id) : undefined;
}

function Outcome({ g }: { g: DecisionGroup }) {
  if (g.outcome === 'executed') return <Badge tone="green">Executed</Badge>;
  if (g.outcome === 'failed') return <Badge tone="red">Swap failed</Badge>;
  if (g.outcome === 'pending') return <Badge tone="neutral">Swap pending</Badge>;
  return <Badge tone="red">Refused</Badge>;
}

function sizeLine(e: TopicEvent['event']): string {
  const out = outputToken(e.network, e.amount.asset);
  return `${displayAmount(e.network, e.amount.raw, e.amount.asset, e.amount.decimals)} → ${unitOf(e.network, out.id)}`;
}

function Row({ g }: { g: DecisionGroup }) {
  const [open, setOpen] = useState(false);
  const head = (g.decision ?? g.items[0]) as TopicEvent;
  const e = head.event;
  const verdict = g.decision?.event.verdict;
  const swap = g.swap;
  const outUnit = swap ? unitOf(e.network, swap.out.id) : '';

  return (
    <li className="border-b border-zinc-100 last:border-b-0">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="grid w-full grid-cols-[10.5rem_1fr_auto] items-start gap-6 px-2 py-4 text-left hover:bg-zinc-50/70 focus-visible:outline-2 focus-visible:outline-indigo-500"
      >
        <span className="pt-0.5 text-sm whitespace-nowrap text-zinc-500 tabular-nums">{formatTime(g.time)}</span>
        <span className="min-w-0">
          <span className="flex flex-wrap items-center gap-2">
            <Outcome g={g} />
            {verdict ? <Badge tone={verdictTone(verdict)}>check: {verdict}</Badge> : null}
            <span className="text-sm font-medium text-zinc-900">{sizeLine(e)}</span>
          </span>
          {g.outcome === 'no_trade' ? (
            <span className="mt-1.5 block text-sm text-zinc-600">
              <span className="font-medium text-zinc-900">{NO_TRADE}</span> {reasonText(g.reasonCode)}.
            </span>
          ) : g.outcome === 'failed' ? (
            <span className="mt-1.5 block text-sm text-zinc-600">{reasonText(g.reasonCode)}.</span>
          ) : g.outcome === 'pending' ? (
            <span className="mt-1.5 block text-sm text-zinc-600">Approved; waiting for the swap result.</span>
          ) : null}
        </span>
        <span className="text-right">
          {swap ? (
            <span className="block text-sm">
              <Num className="font-medium text-zinc-900">
                {groupThousands(formatAmount(swap.receivedOut, swap.out.decimals))} {outUnit}
              </Num>
              <span className="block text-xs text-zinc-500">
                received vs{' '}
                <Num>
                  {groupThousands(formatAmount(swap.expectedOut, swap.out.decimals))} {outUnit}
                </Num>{' '}
                expected
                {swap.diffBps !== null ? (
                  <Num
                    className={cx(
                      'ml-1.5 font-medium',
                      swap.diffBps < 0 ? 'text-red-700' : 'text-emerald-700',
                    )}
                  >
                    {formatBps(swap.diffBps)}
                  </Num>
                ) : null}
              </span>
            </span>
          ) : (
            <span className="text-xs text-zinc-400">{open ? 'Hide' : 'Details'}</span>
          )}
        </span>
      </button>
      {open ? <Details g={g} /> : null}
    </li>
  );
}

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5">
      <dt className="text-xs text-zinc-500">{label}</dt>
      <dd className="text-right text-sm text-zinc-800">{children}</dd>
    </div>
  );
}

function Details({ g }: { g: DecisionGroup }) {
  const head = (g.decision ?? g.items[0]) as TopicEvent;
  const e = head.event;
  const swap = g.swap;
  return (
    <div className="mx-2 mb-5 rounded-xl bg-zinc-50 px-6 py-4 ring-1 ring-zinc-200/70">
      <div className="grid grid-cols-2 gap-x-12">
        <dl>
          <Field label="Request ID">
            <CopyId value={g.requestId} head={14} tail={6} label="request ID" />
          </Field>
          <Field label="Report hash">
            <CopyId value={e.reportHash} head={14} tail={6} label="report hash" />
          </Field>
          <Field label="Policy version">
            <span className="font-mono text-[13px]">{e.policyVersion}</span>
          </Field>
          <Field label="Time">
            <Num>{formatTime(e.time)}</Num>
          </Field>
        </dl>
        <dl>
          <Field label="Amount checked">
            <Num>{displayAmount(e.network, e.amount.raw, e.amount.asset, e.amount.decimals)}</Num>
          </Field>
          <Field label="Counterparty">
            <CopyId value={e.counterparty.id} href={accountHref(e.network, e.counterparty.id)} label="counterparty" />
          </Field>
          <Field label="Verdict and reason">
            {g.decision?.event.verdict ?? '—'} · {reasonText(g.reasonCode)}
          </Field>
          {swap ? (
            <>
              <Field label="Swap transaction">
                <CopyId
                  value={swap.item.event.txId ?? ''}
                  href={swap.item.event.txId ? hashscanTxUrl(e.network, swap.item.event.txId) : undefined}
                  label="swap transaction"
                />
              </Field>
              <Field label="Network fee">
                <Num>{swap.feeTinybars ? `${formatAmount(swap.feeTinybars, 8)} HBAR` : '—'}</Num>
              </Field>
            </>
          ) : null}
        </dl>
      </div>
      <div className="mt-3 space-y-2 border-t border-zinc-200/70 pt-3">
        {g.items.map((it) => (
          <ViewRaw key={it.seq} data={it} label={`View raw ${it.event.type} (seq ${it.seq})`} />
        ))}
      </div>
    </div>
  );
}

export function DecisionsBody({
  events,
  loading,
  error,
}: {
  events: TopicEvent[] | null;
  loading: boolean;
  error: string | null;
}) {
  if (error && !events) return <ErrorNote>{error}</ErrorNote>;
  if (!events) return loading ? <Skeleton rows={3} /> : null;
  const groups = groupDecisions(events);
  if (groups.length === 0) {
    return (
      <Empty title="No agent decisions yet">
        When the treasury agent checks a trade, its decision and any swap appear here, newest first,
        straight from HCS topic {config.topicId}.
      </Empty>
    );
  }
  return (
    <div>
      <SubHeading note="Click a row for details">
        {groups.length} decision{groups.length === 1 ? '' : 's'}
      </SubHeading>
      <ul className="border-t border-zinc-100">
        {groups.map((g) => (
          <Row key={g.requestId} g={g} />
        ))}
      </ul>
    </div>
  );
}

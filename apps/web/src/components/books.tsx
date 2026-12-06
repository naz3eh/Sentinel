'use client';

import type { ReactNode } from 'react';
import { assetLabel, formatAmount } from '@sentinel/shared/assets';
import { hashscanAccountUrl, hashscanTxUrl, type TopicEvent } from '@sentinel/shared/mirror';
import { buildBooks, inputSource, type AssetTotal } from '@/lib/books';
import { config } from '@/lib/config';
import { groupThousands, unitOf } from '@/lib/units';
import { CopyId, Empty, ErrorNote, Skeleton, SubHeading, cx, formatTime } from './ui';

const ACCOUNT = /^0\.0\.\d+$/;

function amountCell(e: TopicEvent['event']): string {
  return `${groupThousands(formatAmount(e.amount.raw, e.amount.decimals))} ${unitOf(e.network, e.amount.asset)}`;
}

function Th({ children, right }: { children: ReactNode; right?: boolean }) {
  return (
    <th
      scope="col"
      className={cx('pb-2 text-xs font-medium text-zinc-500', right ? 'text-right' : 'text-left')}
    >
      {children}
    </th>
  );
}

function EventTable({
  rows,
  partyLabel,
  muted,
}: {
  rows: TopicEvent[];
  partyLabel: string;
  muted?: boolean;
}) {
  return (
    <table className={cx('w-full text-sm', muted && 'text-zinc-500')}>
      <thead>
        <tr className="border-b border-zinc-100">
          <Th>Time</Th>
          <Th>Asset</Th>
          <Th>{partyLabel}</Th>
          <Th>Settlement</Th>
          <Th right>Amount</Th>
        </tr>
      </thead>
      <tbody>
        {rows.map((r) => {
          const e = r.event;
          const settle = e.settlementId ?? e.txId;
          const settleIsTx = settle !== undefined && /^0\.0\.\d+@\d+\.\d+$/.test(settle);
          return (
            <tr key={r.seq} className="border-b border-zinc-50 last:border-b-0">
              <td className="py-2.5 pr-4 whitespace-nowrap tabular-nums">{formatTime(e.time)}</td>
              <td className="py-2.5 pr-4">{assetLabel(e.network, e.amount.asset)}</td>
              <td className="py-2.5 pr-4">
                <CopyId
                  value={e.counterparty.id}
                  href={
                    ACCOUNT.test(e.counterparty.id)
                      ? hashscanAccountUrl(e.network, e.counterparty.id)
                      : undefined
                  }
                  label={partyLabel}
                />
                {e.type === 'input_expense' && inputSource(e.counterparty.id) ? (
                  <div className="mt-0.5 text-xs text-zinc-500">
                    {inputSource(e.counterparty.id)!.name}
                    <br />
                    {inputSource(e.counterparty.id)!.source}
                  </div>
                ) : null}
              </td>
              <td className="py-2.5 pr-4">
                {settle ? (
                  <CopyId
                    value={settle}
                    href={
                      settleIsTx
                        ? hashscanTxUrl(e.network, settle)
                        : e.txId
                          ? hashscanTxUrl(e.network, e.txId)
                          : undefined
                    }
                    label="settlement ID"
                    head={12}
                    tail={8}
                  />
                ) : (
                  '—'
                )}
              </td>
              <td
                className={cx(
                  'py-2.5 text-right font-medium tabular-nums',
                  muted ? 'text-zinc-500' : 'text-zinc-900',
                )}
              >
                {amountCell(e)}
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

function totalText(t: AssetTotal, signed = false): string {
  const s = groupThousands(formatAmount(t.raw, t.decimals));
  const sign = signed && t.raw > 0n ? '+' : '';
  return `${sign}${s} ${unitOf(config.network, t.asset)}`;
}

function SummaryLine({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: ReactNode;
}) {
  return (
    <div className="flex items-baseline justify-between gap-6 border-b border-zinc-100 py-3 last:border-b-0">
      <div>
        <p className="text-sm text-zinc-800">{label}</p>
        {hint ? <p className="text-xs text-zinc-500">{hint}</p> : null}
      </div>
      <div className="text-right text-sm font-medium text-zinc-900 tabular-nums">{children}</div>
    </div>
  );
}

function Totals({ list, signed, none }: { list: AssetTotal[]; signed?: boolean; none: string }) {
  if (list.length === 0) return <span className="font-normal text-zinc-400">{none}</span>;
  return (
    <>
      {list.map((t) => (
        <span key={t.asset} className="block" title={assetLabel(config.network, t.asset)}>
          {totalText(t, signed)}
        </span>
      ))}
    </>
  );
}

export function BooksBody({
  events,
  loading,
  error,
}: {
  events: TopicEvent[] | null;
  loading: boolean;
  error: string | null;
}) {
  if (error && !events) return <ErrorNote>{error}</ErrorNote>;
  if (!events) return loading ? <Skeleton rows={4} /> : null;
  const b = buildBooks(events);
  const s = b.summary;

  return (
    <div className="space-y-10">
      <div>
        <SubHeading note="service_payment from outside buyers (team: false)">
          Outside sales
        </SubHeading>
        {b.revenue.length ? (
          <EventTable rows={b.revenue} partyLabel="Payer" />
        ) : (
          <Empty title="No outside sales yet">
            Paid checks from buyers outside the team land here with their x402 settlement ID. Team
            and test payments are listed separately below and never count as revenue.
          </Empty>
        )}
      </div>

      <div>
        <SubHeading note="input_expense: data and services the agent paid for">
          Paid inputs
        </SubHeading>
        {b.inputs.length ? (
          <EventTable rows={b.inputs} partyLabel="Paid to" />
        ) : (
          <Empty title="No paid inputs yet">
            Inputs the service buys (for example data feeds) appear here.
          </Empty>
        )}
      </div>

      <div>
        <SubHeading note="Each line in its own units; different assets are never added together">
          Summary
        </SubHeading>
        <div className="rounded-xl border border-zinc-200 px-5">
          <SummaryLine label="Outside revenue" hint="Non-team service payments, per asset">
            <Totals list={s.revenueByAsset} none="0" />
          </SummaryLine>
          <SummaryLine label="Paid inputs" hint="Per asset">
            <Totals list={s.inputsByAsset} none="0" />
          </SummaryLine>
          <SummaryLine
            label="Network fees"
            hint={`Swap transaction fees, ${s.feeCount} swap${s.feeCount === 1 ? '' : 's'}`}
          >
            {groupThousands(formatAmount(s.networkFeesTinybars, 8))} HBAR
          </SummaryLine>
          <SummaryLine
            label="Service margin"
            hint="Revenue minus inputs, only where they share an asset"
          >
            <Totals list={s.marginByAsset} signed none="n/a (no shared asset yet)" />
          </SummaryLine>
          <SummaryLine
            label="Trading P&L"
            hint="Separate from the service: received minus expected per swap"
          >
            <Totals list={s.tradingByAsset} signed none="No executed swaps" />
          </SummaryLine>
        </div>
      </div>

      {b.trades.length ? (
        <div>
          <SubHeading note="Treasury swaps; not service revenue">Trading</SubHeading>
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-zinc-100">
                <Th>Time</Th>
                <Th>Swap</Th>
                <Th right>Expected</Th>
                <Th right>Received</Th>
                <Th right>Difference</Th>
                <Th right>Fee</Th>
              </tr>
            </thead>
            <tbody>
              {b.trades.map((t) => {
                const e = t.item.event;
                const unit = unitOf(e.network, t.outAsset);
                return (
                  <tr key={t.item.seq} className="border-b border-zinc-50 last:border-b-0">
                    <td className="py-2.5 pr-4 whitespace-nowrap tabular-nums">
                      {formatTime(e.time)}
                    </td>
                    <td className="py-2.5 pr-4">
                      <CopyId
                        value={e.txId ?? ''}
                        href={e.txId ? hashscanTxUrl(e.network, e.txId) : undefined}
                        label="swap transaction"
                      />
                    </td>
                    <td className="py-2.5 pr-4 text-right tabular-nums">
                      {groupThousands(formatAmount(e.expectedOut ?? '0', t.outDecimals))} {unit}
                    </td>
                    <td className="py-2.5 pr-4 text-right tabular-nums">
                      {groupThousands(formatAmount(e.receivedOut ?? '0', t.outDecimals))} {unit}
                    </td>
                    <td
                      className={cx(
                        'py-2.5 pr-4 text-right font-medium tabular-nums',
                        t.diff < 0n ? 'text-red-700' : 'text-emerald-700',
                      )}
                    >
                      {t.diff > 0n ? '+' : ''}
                      {groupThousands(formatAmount(t.diff, t.outDecimals))} {unit}
                    </td>
                    <td className="py-2.5 text-right tabular-nums">
                      {e.feeTinybars ? `${formatAmount(e.feeTinybars, 8)} HBAR` : '—'}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : null}

      <div className="rounded-xl bg-zinc-50 px-5 py-4">
        <SubHeading note="team: true. Never counted as revenue">Team and test traffic</SubHeading>
        {b.team.length ? (
          <EventTable rows={b.team} partyLabel="Payer (team)" muted />
        ) : (
          <p className="text-sm text-zinc-500">No team or test payments.</p>
        )}
      </div>
    </div>
  );
}

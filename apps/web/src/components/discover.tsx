'use client';

import { useEffect, useState, type FormEvent, type ReactNode } from 'react';
import { formatAmount } from '@sentinel/shared/assets';
import { hashscanAccountUrl, hashscanTopicUrl } from '@sentinel/shared/mirror';
import {
  buildCheckBody,
  inputUnit,
  runSampleCheck,
  sourceAges,
  type CheckForm,
  type Direction,
  type SampleResult,
} from '@/lib/check';
import { config, type HederaNetwork } from '@/lib/config';
import { verdictTone } from '@/lib/decisions';
import { resolveSentinel, type SentinelRecords } from '@/lib/ens';
import { reasonText } from '@/lib/reasons';
import { groupThousands, unitOf } from '@/lib/units';
import { Badge, Button, CopyId, ErrorNote, Num, SubHeading, ViewRaw, cx } from './ui';

const inputCls =
  'h-9 w-full rounded-lg border border-zinc-200 bg-white px-3 text-sm text-zinc-900 placeholder:text-zinc-400 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500/20 disabled:bg-zinc-50 disabled:text-zinc-400';

function RecordRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-zinc-100 py-2.5 last:border-b-0">
      <dt className="text-sm text-zinc-500">{label}</dt>
      <dd className="min-w-0 truncate text-right text-sm text-zinc-900">{children}</dd>
    </div>
  );
}

function Missing({ error }: { error?: string }) {
  return (
    <span className="text-zinc-400">
      {error ? `Invalid or missing (${error})` : 'Not configured'}
    </span>
  );
}

function Resolver({
  records,
  busy,
  onResolve,
}: {
  records: SentinelRecords | null;
  busy: boolean;
  onResolve: (name: string) => void;
}) {
  const [name, setName] = useState(config.ensName);
  const err = records?.source === 'ens' ? records.errors : {};
  const network = (records?.network as HederaNetwork | null) ?? config.network;

  let note: ReactNode = null;
  if (records?.source === 'stub')
    note = <Badge tone="amber">Not from ENS (deployment settings)</Badge>;
  else if (records?.source === 'ens' && !records.lookupError)
    note = <Badge tone="green">Resolved from ENS</Badge>;
  else if (records?.lookupError) note = <Badge tone="red">Not resolved</Badge>;

  return (
    <div>
      <SubHeading note={note}>Find the service by name</SubHeading>
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          onResolve(name);
        }}
      >
        <label className="sr-only" htmlFor="ens-name">
          ENS name
        </label>
        <input
          id="ens-name"
          className={cx(inputCls, 'font-mono')}
          value={name}
          onChange={(e) => setName(e.target.value)}
          spellCheck={false}
          maxLength={255}
        />
        <Button type="submit" disabled={busy || !name.trim()}>
          {busy ? 'Resolving…' : 'Resolve'}
        </Button>
      </form>
      <dl className="mt-4">
        <RecordRow label="Check endpoint">
          {records?.endpoint ? (
            <span className="font-mono text-[13px]">{records.endpoint}</span>
          ) : (
            <Missing error={err.endpoint} />
          )}
        </RecordRow>
        <RecordRow label="MCP server">
          {records?.mcp ? (
            <span className="font-mono text-[13px]">{records.mcp}</span>
          ) : (
            <Missing error={err.mcp} />
          )}
        </RecordRow>
        {records?.description ? (
          <RecordRow label="Description">
            <span className="text-zinc-700">{records.description}</span>
          </RecordRow>
        ) : null}
        <RecordRow label="Price">{records?.price ?? <Missing error={err.price} />}</RecordRow>
        <RecordRow label="Seller account">
          {records?.seller ? (
            <CopyId
              value={records.seller}
              href={hashscanAccountUrl(network, records.seller)}
              label="seller account"
            />
          ) : (
            <Missing error={err.seller} />
          )}
          {records?.sellerWarning ? (
            <div className="mt-1 text-xs font-medium text-red-700">{records.sellerWarning}</div>
          ) : null}
        </RecordRow>
        <RecordRow label="HCS topic">
          {records?.topic ? (
            <CopyId
              value={records.topic}
              href={hashscanTopicUrl(network, records.topic)}
              label="HCS topic"
            />
          ) : (
            <Missing error={err.topic} />
          )}
        </RecordRow>
        <RecordRow label="Network">{records?.network ?? <Missing error={err.network} />}</RecordRow>
        {records?.source === 'ens' && records.context?.desc ? (
          <RecordRow label="Agent context">
            <span title={records.context.desc}>{records.context.desc}</span>
          </RecordRow>
        ) : records?.source === 'ens' && err.context ? (
          <RecordRow label="Agent context">
            <Missing error={err.context} />
          </RecordRow>
        ) : null}
      </dl>
      {records?.source === 'ens' && !records.lookupError && records.name ? (
        <p className="mt-3 text-xs text-zinc-500">
          Resolved from ENS on Sepolia:{' '}
          <a
            className="text-indigo-600 hover:underline"
            href={records.appUrl ?? undefined}
            target="_blank"
            rel="noreferrer"
          >
            {records.name}
          </a>
          . Records are untrusted and validated before use.
        </p>
      ) : null}
      {records?.lookupError ? (
        <p className="mt-3 text-xs text-zinc-500">{records.lookupError}.</p>
      ) : null}
      {records?.source === 'stub' ? (
        <p className="mt-1 text-xs text-zinc-500">
          These values come from this deployment&apos;s settings, not from ENS.
        </p>
      ) : null}
    </div>
  );
}

function Field({
  label,
  htmlFor,
  children,
}: {
  label: string;
  htmlFor: string;
  children: ReactNode;
}) {
  return (
    <div>
      <label htmlFor={htmlFor} className="mb-1 block text-xs font-medium text-zinc-600">
        {label}
      </label>
      {children}
    </div>
  );
}

function Metric({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex items-baseline justify-between gap-4 border-b border-zinc-100 py-2 last:border-b-0">
      <span className="text-sm text-zinc-500">{label}</span>
      <span className="text-right text-sm font-medium text-zinc-900 tabular-nums">{children}</span>
    </div>
  );
}

function Report({ result }: { result: Extract<SampleResult, { ok: true }> }) {
  const r = result.report;
  const inUnit = unitOf(r.network, r.tokenIn.id);
  const outUnit = unitOf(r.network, r.tokenOut.id);
  const amt = (raw: string, dec: number, unit: string) =>
    `${groupThousands(formatAmount(raw, dec))} ${unit}`;
  return (
    <div className="mt-6 rounded-xl border border-zinc-200 p-6">
      <div className="flex items-start justify-between gap-6">
        <div>
          <p className="text-xs font-medium text-zinc-500">Verdict</p>
          <p
            className={cx(
              'mt-1 text-3xl font-semibold tracking-tight capitalize',
              verdictTone(r.verdict) === 'green' && 'text-emerald-700',
              verdictTone(r.verdict) === 'amber' && 'text-amber-700',
              verdictTone(r.verdict) === 'red' && 'text-red-700',
            )}
          >
            {r.verdict}
          </p>
          <p className="mt-2 max-w-md text-sm text-zinc-700">
            {r.reason || reasonText(r.reasonCode)}
          </p>
        </div>
        <Badge tone="neutral">Free sample · not logged as revenue</Badge>
      </div>
      <div className="mt-5 grid grid-cols-2 gap-x-10">
        <div>
          <Metric label="Size">{amt(r.amountIn, r.tokenIn.decimals, inUnit)}</Metric>
          <Metric label="Expected output">
            {amt(r.expectedOutput, r.tokenOut.decimals, outUnit)}
          </Metric>
          <Metric label="Largest passing size">
            {r.largestPassingSize ? amt(r.largestPassingSize, r.tokenIn.decimals, inUnit) : 'None'}
          </Metric>
        </div>
        <div>
          <Metric label="Price impact">
            <Num>{r.priceImpactBps} bps</Num>
          </Metric>
          <Metric label="Oracle deviation">
            <Num>{r.oracleDeviationBps} bps</Num>
          </Metric>
          {sourceAges(r).map((a) => (
            <Metric key={a.label} label={`${a.label} age`}>
              {a.seconds} s{a.stale ? <span className="ml-1 text-red-700">(stale)</span> : null}
            </Metric>
          ))}
        </div>
      </div>
      <div className="mt-4">
        <ViewRaw data={result.raw} label="View raw report" />
      </div>
    </div>
  );
}

function TryCheck({ endpoint, fromEns }: { endpoint: string | null; fromEns: boolean }) {
  const api = endpoint;
  const [form, setForm] = useState<CheckForm>({
    direction: 'HBAR_TO_USDC',
    size: '100',
    maxPriceImpactBps: '100',
    maxSlippageBps: '50',
    maxOracleDeviationBps: '',
  });
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<SampleResult | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const set = (k: keyof CheckForm) => (e: { target: { value: string } }) =>
    setForm((f) => ({ ...f, [k]: e.target.value }));

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!api) return;
    const built = buildCheckBody(form);
    if (!built.ok) {
      setFormError(built.error);
      return;
    }
    setFormError(null);
    setBusy(true);
    setResult(null);
    try {
      setResult(await runSampleCheck(api, built.body));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div>
      <SubHeading note={<Badge tone="neutral">Free sample</Badge>}>Try a check</SubHeading>
      {!api ? (
        <p className="mb-4 rounded-lg bg-zinc-50 px-4 py-3 text-sm text-zinc-600">
          No check endpoint is known (none resolved from ENS and NEXT_PUBLIC_API_URL is unset), so
          the form is disabled.
        </p>
      ) : (
        <p className="mb-4 text-sm text-zinc-500">
          Runs one real pre-trade check in free sample mode against{' '}
          <span className="font-mono text-[13px]">{api}</span>
          {fromEns ? ' (from ENS)' : ''}. No wallet and no payment.
        </p>
      )}
      <form onSubmit={submit} className="grid grid-cols-6 items-end gap-3">
        <fieldset disabled={!api || busy} className="contents">
          <div className="col-span-2">
            <Field label="Direction" htmlFor="dir">
              <select
                id="dir"
                className={inputCls}
                value={form.direction}
                onChange={set('direction')}
              >
                {(['HBAR_TO_USDC', 'USDC_TO_HBAR'] as Direction[]).map((d) => (
                  <option key={d} value={d}>
                    {d === 'HBAR_TO_USDC' ? 'HBAR → USDC' : 'USDC → HBAR'}
                  </option>
                ))}
              </select>
            </Field>
          </div>
          <div className="col-span-2">
            <Field label={`Size (${inputUnit(form.direction)})`} htmlFor="size">
              <input
                id="size"
                inputMode="decimal"
                className={cx(inputCls, 'text-right tabular-nums')}
                value={form.size}
                onChange={set('size')}
              />
            </Field>
          </div>
          <div className="col-span-2">
            <Field label="Max price impact (bps)" htmlFor="impact">
              <input
                id="impact"
                inputMode="numeric"
                className={cx(inputCls, 'text-right tabular-nums')}
                value={form.maxPriceImpactBps}
                onChange={set('maxPriceImpactBps')}
              />
            </Field>
          </div>
          <div className="col-span-2">
            <Field label="Max slippage (bps)" htmlFor="slip">
              <input
                id="slip"
                inputMode="numeric"
                className={cx(inputCls, 'text-right tabular-nums')}
                value={form.maxSlippageBps}
                onChange={set('maxSlippageBps')}
              />
            </Field>
          </div>
          <div className="col-span-2">
            <Field label="Max oracle deviation (bps, optional)" htmlFor="dev">
              <input
                id="dev"
                inputMode="numeric"
                placeholder="policy default"
                className={cx(inputCls, 'text-right tabular-nums')}
                value={form.maxOracleDeviationBps}
                onChange={set('maxOracleDeviationBps')}
              />
            </Field>
          </div>
          <div className="col-span-2">
            <Button type="submit" variant="primary" className="w-full">
              {busy ? 'Checking…' : 'Run free check'}
            </Button>
          </div>
        </fieldset>
      </form>
      {formError ? <p className="mt-3 text-sm text-red-700">{formError}</p> : null}
      {result && !result.ok ? (
        <div className="mt-4 space-y-2">
          <ErrorNote>{result.message}</ErrorNote>
          {result.raw !== undefined ? <ViewRaw data={result.raw} /> : null}
        </div>
      ) : null}
      {result?.ok ? <Report result={result} /> : null}
    </div>
  );
}

export function DiscoverBody() {
  const [records, setRecords] = useState<SentinelRecords | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let live = true;
    void resolveSentinel(config.ensName).then((r) => {
      if (live) setRecords(r);
    });
    return () => {
      live = false;
    };
  }, []);

  const resolve = async (n: string) => {
    setBusy(true);
    try {
      setRecords(await resolveSentinel(n));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid grid-cols-[minmax(0,5fr)_minmax(0,7fr)] gap-12">
      <Resolver records={records} busy={busy} onResolve={(n) => void resolve(n)} />
      <TryCheck endpoint={records?.endpoint ?? null} fromEns={records?.source === 'ens'} />
    </div>
  );
}

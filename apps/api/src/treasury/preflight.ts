// Demo preflight: pure GO/NO-GO logic over facts gathered read-only by scripts/demo-preflight.ts.
// It mirrors the order of checks in worker.cycle(): the refusal demo must reach CHECK_BUDGET, and
// the swap demo must get `resize` on the first paid check and `accept` on the second.
import { formatUnits } from 'viem';
import type { CheckReport } from '@sentinel/shared';
import { limits, tokens, type Caps, type Direction, type Spend } from './policy.js';

export type Probe<T> = { ok: true; value: T } | { ok: false; error: string };
export type Target = 'refusal' | 'swap' | 'both';

export type ReportSummary = Pick<
  CheckReport,
  | 'amountIn'
  | 'verdict'
  | 'reasonCode'
  | 'priceImpactBps'
  | 'oracleDeviationBps'
  | 'largestPassingSize'
  | 'generatedAt'
> & {
  block?: string;
  feeds: { pair: string; ageSeconds: number; expectedCadenceSeconds: number; stale: boolean }[];
};

export function summarize(r: CheckReport): ReportSummary {
  return {
    amountIn: r.amountIn,
    verdict: r.verdict,
    reasonCode: r.reasonCode,
    priceImpactBps: r.priceImpactBps,
    oracleDeviationBps: r.oracleDeviationBps,
    largestPassingSize: r.largestPassingSize,
    generatedAt: r.generatedAt,
    block: r.quotes[0]?.stateRef?.split(':')[0],
    feeds: r.oracle.feeds.map((f) => ({
      pair: f.pair,
      ageSeconds: f.ageSeconds,
      expectedCadenceSeconds: f.expectedCadenceSeconds,
      stale: f.stale,
    })),
  };
}

export interface PreflightFacts {
  envFile: { path: string; loaded: boolean };
  /** Settings `treasury run` needs that are unset. */
  missing: string[];
  /** Settings that are set but unusable (messages never contain values). */
  invalid: string[];
  caps?: Caps;
  traderAccount?: string;
  sellerAccount?: string;
  account?: Probe<{ hbar: bigint; deleted: boolean; keyMatches: boolean | null }>;
  association?: Probe<{ associated: boolean; usdc: bigint }>;
  journal?: Probe<{ path: string; exists: boolean; spent: Spend; unresolved: string[] }>;
  stopFile?: { path: string; exists: boolean };
  /** The worker's 1-HBAR mark check (sample mode, live). */
  mark?: Probe<ReportSummary>;
  /** USDC balance the swap plan was computed with, and how much of it is projected funding. */
  swapUsdc?: { balance: bigint; projectedFunding: bigint };
  /** propose() for the refusal (actual balances) and the swap (possibly projected USDC). */
  refusalProposal?: Probe<{ direction: Direction; amountIn: string } | null>;
  swapProposal?: Probe<{ direction: Direction; amountIn: string } | null>;
  /** True when no account/caps are configured and the planned size is the suggested 50 HBAR. */
  planAssumed?: boolean;
  /** Sample checks: the planned size, then the largest passing size. */
  firstCheck?: Probe<ReportSummary>;
  secondCheck?: Probe<ReportSummary>;
  health?: Probe<true>;
  challenge?: Probe<{
    status: number;
    network?: string;
    asset?: string;
    payTo?: string;
    amount?: string;
    feePayer?: string;
    resourceMatches?: boolean;
    x402Version?: number;
  }>;
  internalEvents?: Probe<number>;
  /** Authenticated POST of `{}`: 400 (invalid event, nothing published) proves the secret matches. */
  internalEventsAuth?: Probe<number>;
  topic?: Probe<{ id: string; deleted: boolean }>;
  model?: Probe<{ status: number; listed: boolean | null }>;
  gasPriceTinybars?: Probe<bigint>;
}

export type Verdict = { go: boolean; reasons: string[] };
export type Row = {
  check: string;
  status: 'ok' | 'FAIL' | 'warn' | 'info' | 'skip';
  detail: string;
};

const hbar = (t: bigint | string) => formatUnits(BigInt(t), 8) + ' HBAR';
const usdc = (t: bigint | string) => formatUnits(BigInt(t), 6) + ' USDC';
const ENV = 'apps/api/.env.trader';

function common(f: PreflightFacts): string[] {
  const r: string[] = [];
  if (f.missing.length)
    r.push('set ' + f.missing.join(', ') + ' in ' + ENV + ' (start from ' + ENV + '.example)');
  if (f.missing.includes('TRADER_MODEL_URL') || f.missing.includes('TRADER_MODEL'))
    r.push(
      'model: provide an OpenAI-compatible chat-completions endpoint with json_object output (an OpenAI key: https://api.openai.com/v1/chat/completions + gpt-4o-mini, or a local Ollama: http://localhost:11434/v1/chat/completions + qwen2.5:7b-instruct)',
    );
  for (const m of f.invalid) r.push('fix ' + m);
  if (f.account && !f.account.ok) r.push('trader account lookup failed: ' + f.account.error);
  if (f.account?.ok) {
    if (f.account.value.deleted) r.push('trader account is deleted; create a new testnet account');
    if (f.account.value.keyMatches === false)
      r.push("TRADER_KEY does not match the account's key on the mirror; use the account's key");
  }
  if (f.journal && !f.journal.ok)
    r.push('journal unusable (' + f.journal.error + '); set a fresh TRADER_DB_PATH');
  if (f.journal?.ok && f.journal.value.unresolved.length)
    r.push(
      'unresolved run ' +
        f.journal.value.unresolved.join(', ') +
        ': run `pnpm --filter @sentinel/api treasury recover`',
    );
  if (f.stopFile?.exists) r.push('kill switch is on: remove ' + f.stopFile.path);
  if (f.mark && !f.mark.ok) r.push('live market read failed: ' + f.mark.error);
  if (f.mark?.ok)
    for (const feed of f.mark.value.feeds)
      if (feed.stale)
        r.push(
          feed.pair +
            ' feed is stale (' +
            feed.ageSeconds +
            ' s old, cadence ' +
            feed.expectedCadenceSeconds +
            ' s); wait for the next Chainlink update',
        );
  if (f.health && !f.health.ok)
    r.push('API health failed (' + f.health.error + '); start the API or fix CHECK_SERVICE_URL');
  if (f.internalEvents && !f.internalEvents.ok)
    r.push('/internal/events probe failed: ' + f.internalEvents.error);
  if (f.internalEvents?.ok && f.internalEvents.value === 503)
    r.push('/internal/events is disabled: set INTERNAL_EVENTS_SECRET on the API and restart it');
  else if (f.internalEvents?.ok && f.internalEvents.value !== 401)
    r.push('/internal/events answered ' + f.internalEvents.value + ' without auth (expected 401)');
  if (f.internalEvents?.ok && f.internalEvents.value === 401 && f.internalEventsAuth) {
    const a = f.internalEventsAuth;
    if (!a.ok) r.push('/internal/events secret probe failed: ' + a.error);
    else if (a.value === 401)
      r.push("INTERNAL_EVENTS_SECRET differs from the API's: copy the API's value into " + ENV);
    else if (a.value !== 400)
      r.push('/internal/events answered ' + a.value + ' to an invalid event (expected 400)');
  }
  if (f.topic && !f.topic.ok) r.push('HCS topic not reachable on the mirror: ' + f.topic.error);
  if (f.topic?.ok && f.topic.value.deleted) r.push('HCS topic ' + f.topic.value.id + ' is deleted');
  return r;
}

export function decideRefusal(f: PreflightFacts): Verdict {
  const r = common(f);
  const caps = f.caps;
  if (caps && f.association?.ok && f.association.value.usdc >= caps.checkPrice)
    r.push(
      'trader holds ' +
        usdc(f.association.value.usdc) +
        ' (>= one check): the run would buy a check instead of refusing; use a fresh account with zero USDC',
    );
  if (f.association && !f.association.ok)
    r.push('USDC balance lookup failed: ' + f.association.error);
  if (f.refusalProposal && !f.refusalProposal.ok)
    r.push('treasury proposal failed: ' + f.refusalProposal.error);
  if (f.refusalProposal?.ok && !f.refusalProposal.value)
    r.push(
      'no rebalance proposed (the run would refuse NO_REBALANCE, not CHECK_BUDGET): the HBAR balance must exceed TRADER_HBAR_RESERVE + TRADER_MAX_FEE and TRADER_HBAR_PER_DAY must exceed the fee',
    );
  return { go: r.length === 0, reasons: r };
}

export function decideSwap(f: PreflightFacts): Verdict {
  const r = common(f);
  const caps = f.caps;
  if (f.association && !f.association.ok)
    r.push('USDC association lookup failed: ' + f.association.error);
  if (f.association?.ok && !f.association.value.associated)
    r.push('trader is not associated with ' + tokens.usdc + ': run `pnpm demo:associate --yes`');
  const plan = f.swapProposal?.ok ? f.swapProposal.value : undefined;
  if (f.swapProposal && !f.swapProposal.ok)
    r.push('treasury proposal failed: ' + f.swapProposal.error);
  if (f.swapProposal?.ok && !plan)
    r.push('no rebalance proposed: add HBAR or lower TRADER_BAND_BPS');
  if (plan?.direction === 'USDC_TO_HBAR')
    r.push(
      'proposal is USDC_TO_HBAR (needs an allowance transaction): the trader holds too little HBAR for the USDC it has; add HBAR',
    );
  if (caps && f.swapUsdc) {
    const need =
      3n * caps.checkPrice + (plan?.direction === 'USDC_TO_HBAR' ? BigInt(plan.amountIn) : 0n);
    if (f.swapUsdc.balance < need)
      r.push(
        'USDC balance ' +
          usdc(f.swapUsdc.balance) +
          ' is below 3 checks (' +
          usdc(need) +
          '): fund the trader at faucet.circle.com (Hedera testnet)',
      );
  }
  if (caps && f.journal?.ok && f.journal.value.spent.usdc + 3n * caps.checkPrice > caps.usdcPerDay)
    r.push(
      'TRADER_USDC_PER_DAY leaves room for fewer than 3 checks: raise it or use a fresh TRADER_DB_PATH',
    );
  if (f.firstCheck && !f.firstCheck.ok) r.push('planned-size check failed: ' + f.firstCheck.error);
  const first = f.firstCheck?.ok ? f.firstCheck.value : undefined;
  if (first && first.verdict !== 'resize')
    r.push(
      'first check at ' +
        hbar(first.amountIn) +
        ' would say ' +
        first.verdict +
        ' (' +
        first.reasonCode +
        '), not resize: ' +
        (first.verdict === 'accept'
          ? 'raise TRADER_HBAR_PER_TRADE (see the sizing table)'
          : ['ORACLE_DEVIATION', 'ORACLE_STALE', 'POOL_STALE'].includes(first.reasonCode)
            ? 'the market refuses every size (' +
              first.oracleDeviationBps +
              ' bps from the oracle); wait for the pool or feeds to recover'
            : 'no tested size passes; lower TRADER_HBAR_PER_TRADE'),
    );
  if (first?.verdict === 'resize') {
    if (f.secondCheck && !f.secondCheck.ok)
      r.push('passing-size check failed: ' + f.secondCheck.error);
    const second = f.secondCheck?.ok ? f.secondCheck.value : undefined;
    if (
      second &&
      (second.verdict !== 'accept' ||
        second.reasonCode !== 'OK' ||
        second.largestPassingSize !== second.amountIn ||
        second.amountIn !== first.largestPassingSize ||
        second.priceImpactBps > limits.maxPriceImpactBps ||
        second.oracleDeviationBps > limits.maxOracleDeviationBps)
    )
      r.push(
        'second check at ' +
          hbar(second.amountIn) +
          ' would say ' +
          second.verdict +
          ' (' +
          second.reasonCode +
          '), not accept: the pool moved; re-run preflight or adjust TRADER_HBAR_PER_TRADE',
      );
    if (caps && second && f.account?.ok) {
      const size = BigInt(second.amountIn);
      if (f.account.value.hbar < caps.reserve + caps.fee + size)
        r.push(
          'HBAR ' +
            hbar(f.account.value.hbar) +
            ' is below reserve + fee + swap (' +
            hbar(caps.reserve + caps.fee + size) +
            '): add HBAR at portal.hedera.com',
        );
      const spent = f.journal?.ok ? f.journal.value.spent.hbar : 0n;
      if (spent + caps.fee + size > caps.hbarPerDay)
        r.push(
          'TRADER_HBAR_PER_DAY is below spent + fee + swap: raise it or use a fresh TRADER_DB_PATH',
        );
    }
  }
  if (f.challenge && !f.challenge.ok) r.push('402 challenge probe failed: ' + f.challenge.error);
  if (f.challenge?.ok) {
    const c = f.challenge.value;
    if (c.status !== 402)
      r.push('POST /v1/check without payment answered ' + c.status + ', not 402');
    else {
      if (c.x402Version !== 2) r.push('402 challenge is not x402 v2');
      if (c.network !== 'hedera:testnet')
        r.push('402 network is ' + c.network + ', not hedera:testnet');
      if (c.asset !== tokens.usdc)
        r.push(
          '402 asset is ' +
            c.asset +
            ', not ' +
            tokens.usdc +
            ': set PAYMENT_USDC_TOKEN_ID on the API',
        );
      if (f.sellerAccount && c.payTo !== f.sellerAccount)
        r.push('402 payTo is ' + c.payTo + ', not SELLER_ACCOUNT_ID ' + f.sellerAccount);
      if (caps && c.amount !== undefined && BigInt(c.amount) > caps.checkPrice)
        r.push(
          'check price ' +
            usdc(c.amount) +
            ' exceeds TRADER_CHECK_MAX_USDC ' +
            usdc(caps.checkPrice),
        );
      if (!c.feePayer || c.feePayer === f.traderAccount)
        r.push('402 offer has no separate facilitator fee payer');
      if (c.resourceMatches === false)
        r.push(
          '402 resource URL differs from CHECK_SERVICE_URL/v1/check (proxy or host mismatch): use the URL the API sees',
        );
    }
  }
  if (f.model && !f.model.ok) r.push('model endpoint: ' + f.model.error);
  return { go: r.length === 0, reasons: r };
}

export function decide(f: PreflightFacts, target: Target) {
  const refusal = decideRefusal(f),
    swap = decideSwap(f);
  const go =
    target === 'refusal' ? refusal.go : target === 'swap' ? swap.go : refusal.go && swap.go;
  return { refusal, swap, exitCode: go ? 0 : 1 };
}

function probeRow<T>(
  check: string,
  p: Probe<T> | undefined,
  detail: (v: T) => string,
  good: (v: T) => boolean = () => true,
  skipped = 'not checked (missing settings)',
): Row {
  if (!p) return { check, status: 'skip', detail: skipped };
  if (!p.ok) return { check, status: 'FAIL', detail: p.error };
  return { check, status: good(p.value) ? 'ok' : 'FAIL', detail: detail(p.value) };
}

const reportLine = (s: ReportSummary) =>
  hbar(s.amountIn) +
  ' -> ' +
  s.verdict +
  ' (' +
  s.reasonCode +
  '), impact ' +
  s.priceImpactBps +
  ' bps, deviation ' +
  s.oracleDeviationBps +
  ' bps, largestPassingSize ' +
  (s.largestPassingSize ? hbar(s.largestPassingSize) : 'none') +
  (s.block ? ', block ' + s.block : '');

export function rows(f: PreflightFacts): Row[] {
  const out: Row[] = [];
  out.push({
    check: 'env file',
    status: f.envFile.loaded ? 'ok' : 'warn',
    detail: (f.envFile.loaded ? 'loaded ' : 'not found: ') + f.envFile.path,
  });
  out.push({
    check: 'trader settings',
    status: f.missing.length || f.invalid.length ? 'FAIL' : 'ok',
    detail:
      f.missing.length || f.invalid.length
        ? [
            f.missing.length ? 'unset: ' + f.missing.join(', ') : '',
            f.invalid.length ? 'invalid: ' + f.invalid.join('; ') : '',
          ]
            .filter(Boolean)
            .join(' | ')
        : 'all set',
  });
  out.push(
    probeRow(
      'trader account',
      f.account,
      (a) =>
        f.traderAccount +
        ', ' +
        hbar(a.hbar) +
        (f.caps ? ' (reserve ' + hbar(f.caps.reserve) + ' + fee ' + hbar(f.caps.fee) + ')' : '') +
        ', key ' +
        (a.keyMatches === null ? 'not verifiable' : a.keyMatches ? 'matches' : 'MISMATCH'),
      (a) => !a.deleted && a.keyMatches !== false,
    ),
  );
  out.push(
    probeRow(
      'USDC ' + tokens.usdc,
      f.association,
      (a) => (a.associated ? 'associated, ' + usdc(a.usdc) : 'not associated, 0 USDC'),
      () => true,
    ),
  );
  if (f.swapUsdc?.projectedFunding)
    out.push({
      check: 'swap projection',
      status: 'info',
      detail:
        'swap plan assumes faucet funding of ' +
        usdc(f.swapUsdc.projectedFunding) +
        ' (projected balance ' +
        usdc(f.swapUsdc.balance) +
        ')',
    });
  out.push(
    probeRow(
      'journal',
      f.journal,
      (j) =>
        (j.exists ? j.path : 'new: ' + j.path) +
        ', 24h spent ' +
        hbar(j.spent.hbar) +
        ' / ' +
        usdc(j.spent.usdc) +
        (j.unresolved.length ? ', UNRESOLVED ' + j.unresolved.join(', ') : ''),
      (j) => !j.unresolved.length,
    ),
  );
  if (f.stopFile)
    out.push({
      check: 'kill switch',
      status: f.stopFile.exists ? 'FAIL' : 'ok',
      detail: (f.stopFile.exists ? 'ON: ' : 'off: ') + f.stopFile.path,
    });
  out.push(
    probeRow(
      'feeds',
      f.mark,
      (m) =>
        m.feeds
          .map(
            (x) =>
              x.pair +
              ' ' +
              x.ageSeconds +
              's/' +
              x.expectedCadenceSeconds +
              's' +
              (x.stale ? ' STALE' : ''),
          )
          .join(', '),
      (m) => m.feeds.every((x) => !x.stale),
    ),
  );
  out.push(
    probeRow(
      'mark (1 HBAR)',
      f.mark,
      reportLine,
      (m) => m.oracleDeviationBps <= limits.maxOracleDeviationBps,
    ),
  );
  out.push(
    probeRow(
      'refusal proposal',
      f.refusalProposal,
      (p) => (p ? p.direction + ' ' + hbar(p.amountIn) + ' -> expect CHECK_BUDGET' : 'none'),
      (p) => p !== null,
    ),
  );
  out.push(
    probeRow(
      'swap proposal',
      f.swapProposal,
      (p) => (p ? p.direction + ' ' + p.amountIn + ' (atomic)' : 'none'),
      (p) => p?.direction === 'HBAR_TO_USDC',
    ),
  );
  out.push(
    probeRow(
      f.planAssumed ? 'check 1 (assumed)' : 'check 1 (planned)',
      f.firstCheck,
      reportLine,
      (s) => s.verdict === 'resize',
    ),
  );
  out.push(
    probeRow(
      'check 2 (passing)',
      f.secondCheck,
      reportLine,
      (s) => s.verdict === 'accept',
      'not checked (no resize)',
    ),
  );
  out.push(probeRow('API /health', f.health, () => 'ok'));
  out.push(
    probeRow(
      'API 402',
      f.challenge,
      (c) =>
        c.status === 402
          ? 'payTo ' +
            c.payTo +
            ', asset ' +
            c.asset +
            ', price ' +
            usdc(c.amount ?? '0') +
            ', ' +
            c.network
          : 'HTTP ' + c.status,
      (c) => c.status === 402,
    ),
  );
  out.push(
    probeRow(
      'API /internal/events',
      f.internalEvents,
      (s) =>
        'unauthenticated POST -> ' +
        s +
        (s === 401 ? ' (enabled)' : s === 503 ? ' (DISABLED)' : ''),
      (s) => s === 401,
    ),
  );
  out.push(
    probeRow(
      'events secret',
      f.internalEventsAuth,
      (s) =>
        'authenticated invalid event -> ' +
        s +
        (s === 400 ? ' (secret matches; nothing published)' : s === 401 ? ' (MISMATCH)' : ''),
      (s) => s === 400,
    ),
  );
  out.push(
    probeRow(
      'HCS topic',
      f.topic,
      (t) => t.id + (t.deleted ? ' DELETED' : ' reachable'),
      (t) => !t.deleted,
    ),
  );
  out.push({
    check: 'team list',
    status: 'info',
    detail:
      'not readable remotely: make sure ' +
      (f.traderAccount ?? 'TRADER_ACCOUNT_ID') +
      " is in the API's TEAM_ACCOUNT_IDS",
  });
  out.push(
    probeRow(
      'model endpoint',
      f.model,
      (m) =>
        'HTTP ' +
        m.status +
        (m.listed === null ? '' : m.listed ? ', model listed' : ', model NOT in /models list'),
      () => true,
    ),
  );
  if (f.gasPriceTinybars?.ok && f.caps)
    out.push({
      check: 'gas price',
      status: 'info',
      detail:
        f.gasPriceTinybars.value +
        ' tinybar/gas; TRADER_MAX_FEE covers ~' +
        (f.caps.fee / (f.gasPriceTinybars.value || 1n)).toString() +
        ' gas (worker cap 1,000,000 x1.2 margin)',
    });
  return out;
}

export function render(f: PreflightFacts, target: Target) {
  const table = rows(f);
  const w = Math.max(...table.map((r) => r.check.length));
  const lines = table.map((r) => r.check.padEnd(w) + '  ' + r.status.padEnd(4) + '  ' + r.detail);
  const { refusal, swap, exitCode } = decide(f, target);
  const verdict = (name: string, v: Verdict, note = '') => {
    lines.push('');
    lines.push(name + ': ' + (v.go ? 'GO' : 'NO-GO') + note);
    for (const reason of v.reasons) lines.push('  - ' + reason);
  };
  if (target !== 'swap') verdict('REFUSAL', refusal);
  if (target !== 'refusal')
    verdict(
      'SWAP',
      swap,
      f.swapUsdc?.projectedFunding
        ? ' (after funding ' + usdc(f.swapUsdc.projectedFunding) + ')'
        : '',
    );
  return { text: lines.join('\n'), exitCode };
}

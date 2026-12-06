import {
  CheckReport,
  marketNetworks,
  oracleDeviationCeilingBps,
  policyVersionFor,
  verifyReportHash,
} from '@sentinel/shared';
import { parseUnits } from 'viem';
import { z } from 'zod';

export const network = 'hedera:testnet';
export const tokens = marketNetworks[network];
export const routerId = '0.0.19264';
export const limits = {
  maxPriceImpactBps: 100,
  maxSlippageBps: 50,
  // The treasury is testnet-only: 1000 bps there (pool ~7% off market); mainnet would be 150.
  maxOracleDeviationBps: oracleDeviationCeilingBps(network),
};
export const policyVersion = policyVersionFor(network);
export type Direction = CheckReport['direction'];
export type Balances = { hbar: bigint; usdc: bigint; associated: boolean; allowance: bigint };
export type Caps = {
  checkPrice: bigint;
  targetUsdcBps: number;
  bandBps: number;
  reserve: bigint;
  fee: bigint;
  hbarPerTrade: bigint;
  usdcPerTrade: bigint;
  hbarPerDay: bigint;
  usdcPerDay: bigint;
};
export type Spend = { hbar: bigint; usdc: bigint };
const min = (...v: bigint[]) => v.reduce((lowest, value) => (lowest < value ? lowest : value));
const positive = (a: bigint) => (a > 0n ? a : 0n);

export function propose(balances: Balances, caps: Caps, spent: Spend, mark: CheckReport) {
  const h = mark.oracle.feeds.find((f) => f.pair === 'HBAR/USD');
  const u = mark.oracle.feeds.find((f) => f.pair === 'USDC/USD');
  if (!h || !u || h.stale || u.stale) throw new Error('Missing fresh treasury valuation');
  const hp = parseUnits(h.price, 18),
    up = parseUnits(u.price, 18);
  if (hp <= 0n || up <= 0n) throw new Error('Invalid treasury valuation');
  const hbar = positive(balances.hbar - caps.reserve - caps.fee);
  const hbarValue = (hbar * hp) / (100n * up);
  const total = hbarValue + balances.usdc;
  const gap = (total * BigInt(caps.targetUsdcBps)) / 10000n - balances.usdc;
  if (!total || (gap < 0n ? -gap : gap) * 10000n <= total * BigInt(caps.bandBps)) return null;
  const sellHbar = gap > 0n;
  const direction: Direction = sellHbar ? 'HBAR_TO_USDC' : 'USDC_TO_HBAR';
  const size = sellHbar
    ? min((gap * up * 100n) / hp, hbar, caps.hbarPerTrade, caps.hbarPerDay - spent.hbar - caps.fee)
    : min(-gap, balances.usdc, caps.usdcPerTrade, caps.usdcPerDay - spent.usdc);
  return size > 0n ? { direction, amountIn: size.toString() } : null;
}

export const ModelIntent = z
  .object({
    action: z.enum(['wait', 'swap', 'resize']),
    amountIn: z.string().regex(/^(0|[1-9][0-9]{0,29})$/),
    reason: z.string().trim().min(1).max(240),
  })
  .strict();
export type ModelIntent = z.infer<typeof ModelIntent>;

export function bindReport(
  raw: unknown,
  id: string,
  direction: Direction,
  amount: string,
  mode: 'sample' | 'paid',
) {
  const report = CheckReport.parse(raw);
  const sell = direction === 'HBAR_TO_USDC';
  if (
    !verifyReportHash(report) ||
    report.policyVersion !== policyVersion ||
    report.network !== network ||
    report.requestId !== id ||
    report.direction !== direction ||
    report.mode !== mode ||
    report.amountIn !== amount ||
    report.tokenIn.id !== (sell ? '0.0.0' : tokens.usdc) ||
    report.tokenIn.decimals !== (sell ? 8 : 6) ||
    report.tokenOut.id !== (sell ? tokens.usdc : '0.0.0') ||
    report.tokenOut.decimals !== (sell ? 6 : 8)
  )
    throw new Error('Report does not bind to this treasury request');
  return report;
}
export function permit(
  report: CheckReport,
  balances: Balances,
  caps: Caps,
  spent: Spend,
  now: number,
) {
  const n = BigInt(report.amountIn),
    sell = report.direction === 'HBAR_TO_USDC';
  if (
    report.verdict !== 'accept' ||
    report.largestPassingSize !== report.amountIn ||
    report.reasonCode !== 'OK'
  )
    return 'MARKET_REFUSED';
  const expiry = Date.parse(report.expiresAt);
  if (
    Date.parse(report.generatedAt) > now ||
    now >= expiry ||
    expiry > Date.parse(report.generatedAt) + 60000
  )
    return 'REPORT_EXPIRED';
  if (
    report.priceImpactBps > limits.maxPriceImpactBps ||
    report.oracleDeviationBps > limits.maxOracleDeviationBps ||
    report.limits.maxSlippageBps > limits.maxSlippageBps ||
    report.oracle.feeds.length !== 2 ||
    !['HBAR/USD', 'USDC/USD'].every((pair) =>
      report.oracle.feeds.some(
        (f) =>
          f.pair === pair &&
          !f.stale &&
          Date.parse(f.updatedAt) <= now &&
          now - Date.parse(f.updatedAt) <
            1000 *
              Math.min(86400, f.expectedCadenceSeconds, report.limits.maxSourceAgeSeconds ?? 86400),
      ),
    )
  )
    return 'MARKET_REFUSED';
  const floor =
    (BigInt(report.expectedOutput) * BigInt(10000 - report.limits.maxSlippageBps)) / 10000n;
  if (!floor || floor !== BigInt(report.minOutput)) return 'INVALID_MINIMUM';
  if (!balances.associated) return 'USDC_ASSOCIATION';
  if (!sell && balances.allowance !== n) return 'EXACT_ALLOWANCE_REQUIRED';
  if (balances.hbar < caps.reserve + caps.fee + (sell ? n : 0n) || (!sell && balances.usdc < n))
    return 'INSUFFICIENT_BALANCE';
  if (
    n > (sell ? caps.hbarPerTrade : caps.usdcPerTrade) ||
    spent.hbar + caps.fee + (sell ? n : 0n) > caps.hbarPerDay ||
    spent.usdc + (sell ? 0n : n) > caps.usdcPerDay
  )
    return 'SPENDING_LIMIT';
  return null;
}

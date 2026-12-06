import {
  CHECK_REPORT_SCHEMA_VERSION,
  type CheckReportWithoutHash,
  type Quote,
} from '@sentinel/shared';
import type { Config } from '../config.js';
import { USDC_DECIMALS } from '../config.js';
import type { CheckInput, CheckService } from './service.js';

// Deterministic stand-in for the real check (step 4). Pure integer arithmetic on amountIn against
// a fixed fake pool, so tests can pick an amount and know the verdict:
//   HBAR_TO_USDC: up to 10,000 HBAR passes a 100 bps impact limit; above that is `resize`.
// Nothing here is market data. Every report says MOCK and uses policyVersion mock-0.

export const HBAR_TOKEN_ID = '0.0.0';
export const HBAR_DECIMALS = 8;
export const MOCK_POLICY_VERSION = 'mock-0';

/** Fake price: 0.18 USDC per HBAR, as a fraction. */
const PRICE_NUM = 18n;
const PRICE_DEN = 100n;
/** Fake pool depth in tokenIn raw units: 1,000,000 HBAR or 180,000 USDC. */
const DEPTH = {
  HBAR_TO_USDC: 1_000_000n * 10n ** BigInt(HBAR_DECIMALS),
  USDC_TO_HBAR: 180_000n * 10n ** BigInt(USDC_DECIMALS),
} as const;
const BPS = 10_000n;
const MAX_BPS = 100_000n;
const VALIDITY_MS = 60_000;

const min = (a: bigint, b: bigint): bigint => (a < b ? a : b);

/** Output before price impact, in tokenOut raw units. */
function spotOut(direction: CheckInput['direction'], amountIn: bigint): bigint {
  // 1 HBAR = 1e8 tinybars, 1 USDC = 1e6 micro-USDC, so the unit scale between them is 100.
  return direction === 'HBAR_TO_USDC'
    ? (amountIn * PRICE_NUM) / (PRICE_DEN * 100n)
    : (amountIn * PRICE_DEN * 100n) / PRICE_NUM;
}

function impactBps(direction: CheckInput['direction'], amountIn: bigint): bigint {
  return min((amountIn * BPS) / DEPTH[direction], MAX_BPS);
}

function expectedOut(direction: CheckInput['direction'], amountIn: bigint): bigint {
  const impact = min(impactBps(direction, amountIn), BPS);
  return (spotOut(direction, amountIn) * (BPS - impact)) / BPS;
}

function formatUnits(raw: bigint, decimals: number): string {
  const s = raw.toString().padStart(decimals + 1, '0');
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

const pct = (bps: bigint): string => `${formatUnits(bps, 2)}%`;

export interface MockCheckOptions {
  /** Clock for generatedAt / quotedAt / expiresAt. Defaults to the real time. */
  now?: () => Date;
}

export function createMockCheckService(
  config: Pick<Config, 'network' | 'swapUsdcTokenId'>,
  opts: MockCheckOptions = {},
): CheckService {
  const now = opts.now ?? (() => new Date());
  const hbar = { id: HBAR_TOKEN_ID, decimals: HBAR_DECIMALS };
  // The USDC leg is the swap token (SaucerSwap test USDC 0.0.5449 on testnet), never the x402
  // payment token: Circle USDC has no usable SaucerSwap testnet pool.
  const usdc = { id: config.swapUsdcTokenId, decimals: USDC_DECIMALS };

  return {
    async check(req: CheckInput): Promise<CheckReportWithoutHash> {
      const t = now();
      const at = t.toISOString();
      const { direction, limits } = req;
      const [tokenIn, tokenOut] = direction === 'HBAR_TO_USDC' ? [hbar, usdc] : [usdc, hbar];
      const symIn = direction === 'HBAR_TO_USDC' ? 'HBAR' : 'USDC';

      const amountIn = BigInt(req.amountIn);
      const impact = impactBps(direction, amountIn);
      const out = expectedOut(direction, amountIn);
      const slippage = min(BigInt(limits.maxSlippageBps), BPS);
      const minOut = (out * (BPS - slippage)) / BPS;
      const limit = BigInt(limits.maxPriceImpactBps);
      const passes = impact <= limit;
      // Largest size whose integer impact stays within the limit.
      const passing = min((limit * DEPTH[direction]) / BPS, amountIn);

      const quote = (size: bigint): Quote => ({
        amountIn: size.toString(),
        amountOut: expectedOut(direction, size).toString(),
        priceImpactBps: Number(impactBps(direction, size)),
        source: 'saucerswap-v1',
        quotedAt: at,
      });
      const quotes = [quote(amountIn)];
      if (!passes && passing > 0n) quotes.unshift(quote(passing));

      const shown = formatUnits(amountIn, tokenIn.decimals);
      const reason = passes
        ? `MOCK: ${shown} ${symIn} moves the mock pool ${pct(impact)}, within your ${pct(limit)} limit.`
        : `MOCK: ${shown} ${symIn} moves the mock pool ${pct(impact)}, above your ${pct(limit)} limit. ` +
          `${formatUnits(passing, tokenIn.decimals)} ${symIn} passes.`;

      return {
        schemaVersion: CHECK_REPORT_SCHEMA_VERSION,
        requestId: req.requestId,
        network: config.network,
        mode: req.mode,
        direction,
        tokenIn,
        tokenOut,
        amountIn: req.amountIn,
        limits,
        quotes,
        expectedOutput: out.toString(),
        minOutput: minOut.toString(),
        priceImpactBps: Number(impact),
        oracle: {
          feeds: [
            {
              pair: 'HBAR/USD',
              price: '0.18',
              source: 'chainlink',
              feedAddress: '0x0000000000000000000000000000000000000000',
              updatedAt: at,
              ageSeconds: 0,
              expectedCadenceSeconds: 3600,
              stale: false,
            },
          ],
        },
        poolPrice: '0.18',
        oracleDeviationBps: 0,
        largestPassingSize: passes ? req.amountIn : passing.toString(),
        verdict: passes ? 'accept' : 'resize',
        reasonCode: passes ? 'OK' : 'PRICE_IMPACT_EXCEEDED',
        reason,
        generatedAt: at,
        expiresAt: new Date(t.getTime() + VALIDITY_MS).toISOString(),
        policyVersion: MOCK_POLICY_VERSION,
      };
    },
  };
}

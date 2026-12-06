import { formatUnits, type Address } from 'viem';
import {
  CHECK_REPORT_SCHEMA_VERSION,
  TESTNET_DEVIATION_NOTE,
  oracleDeviationCeilingBps,
  policyVersionFor,
  withReportHash,
  type CheckReportWithoutHash,
  type ReasonCode,
  type MarketCheckRequest,
} from '@sentinel/shared';

export class MarketUnavailable extends Error {
  constructor(
    readonly reasonCode:
      'INSUFFICIENT_LIQUIDITY' | 'QUOTE_FAILED' | 'ORACLE_STALE' | 'ORACLE_DEVIATION',
    message: string,
  ) {
    super(message);
  }
}

export interface FeedReading {
  address: Address;
  answer: bigint;
  decimals: number;
  updatedAt: number;
  cadence: number;
}

export interface MarketSnapshot {
  block: bigint;
  blockHash: string;
  timestamp: number;
  pool: Address;
  inputReserve: bigint;
  quotes: { input: bigint; output: bigint }[];
  hbar: FeedReading;
  usdc: FeedReading;
}

// All ratios used for decisions stay in integer arithmetic. Round up reported risk.
function adverseBps(loss: bigint, base: bigint): bigint {
  return loss <= 0n ? 0n : (loss * 10_000n + base - 1n) / base;
}
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();
const scale = (decimals: number) => 10n ** BigInt(decimals);

export function quoteSizes(request: MarketCheckRequest): bigint[] {
  const amount = BigInt(request.amountIn);
  const unit = request.tokenIn === '0.0.0' ? 100_000_000n : 1_000_000n;
  const baseline = amount < unit ? amount : unit;
  const sizes = [baseline, amount / 100n, amount / 10n, amount / 2n, amount];
  return [...new Set(sizes.filter((size) => size >= baseline))].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
}

function describeFeed(
  pair: 'HBAR/USD' | 'USDC/USD',
  feed: FeedReading,
  now: number,
  maxAge: number,
) {
  if (feed.answer <= 0n || feed.updatedAt <= 0 || feed.updatedAt > now) {
    throw new MarketUnavailable('ORACLE_STALE', pair + ' has an unusable price or timestamp.');
  }
  const ageSeconds = now - feed.updatedAt;
  return {
    pair,
    source: 'chainlink' as const,
    feedAddress: feed.address,
    price: formatUnits(feed.answer, feed.decimals),
    updatedAt: iso(feed.updatedAt),
    ageSeconds,
    expectedCadenceSeconds: feed.cadence,
    stale: ageSeconds >= Math.min(feed.cadence, maxAge),
  };
}

export function evaluateMarket(
  request: MarketCheckRequest,
  snapshot: MarketSnapshot,
  mode: 'sample' | 'paid',
  now: number,
) {
  const amount = BigInt(request.amountIn);
  const limits = {
    maxPriceImpactBps: Math.min(request.limits?.maxPriceImpactBps ?? 100, 100),
    maxSlippageBps: Math.min(request.limits?.maxSlippageBps ?? 50, 50),
    // Network ceiling: testnet 1000 bps (its pool is ~7% off market), mainnet 150 bps.
    maxOracleDeviationBps: Math.min(
      request.limits?.maxOracleDeviationBps ?? oracleDeviationCeilingBps(request.network),
      oracleDeviationCeilingBps(request.network),
    ),
    maxSourceAgeSeconds: Math.min(request.limits?.maxSourceAgeSeconds ?? 86_400, 86_400),
  };
  const sellHbar = request.tokenIn === '0.0.0';
  const first = snapshot.quotes[0];
  const last = snapshot.quotes.at(-1);
  if (!first || first.output <= 0n || last?.input !== amount || snapshot.inputReserve <= 0n) {
    throw new MarketUnavailable(
      'INSUFFICIENT_LIQUIDITY',
      'No usable baseline, reserve or requested quote for this route.',
    );
  }
  const feeds = [
    describeFeed('HBAR/USD', snapshot.hbar, now, limits.maxSourceAgeSeconds),
    describeFeed('USDC/USD', snapshot.usdc, now, limits.maxSourceAgeSeconds),
  ];
  // Compare USDC/HBAR in both directions, normalizing token decimals once.
  const priceNum = (sellHbar ? first.output : first.input) * scale(8);
  const priceDen = (sellHbar ? first.input : first.output) * scale(6);
  const refNum = snapshot.hbar.answer * scale(snapshot.usdc.decimals);
  const refDen = snapshot.usdc.answer * scale(snapshot.hbar.decimals);
  const difference = priceNum * refDen - refNum * priceDen;
  const deviation = adverseBps(difference < 0n ? -difference : difference, refNum * priceDen);
  if (deviation > 100_000n) {
    throw new MarketUnavailable(
      'ORACLE_DEVIATION',
      'Oracle deviation exceeds the draft report range: ' + deviation + ' bps.',
    );
  }

  const quotes = snapshot.quotes.map(({ input, output }) => {
    const base = input * first.output;
    return {
      amountIn: input.toString(),
      amountOut: output.toString(),
      priceImpactBps: Number(adverseBps(base - output * first.input, base)),
      source: 'saucerswap-v1' as const,
      poolId: snapshot.pool,
      stateRef: snapshot.block + ':' + snapshot.blockHash,
      quotedAt: iso(snapshot.timestamp),
    };
  });
  const minOut = (out: bigint) => (out * BigInt(10_000 - limits.maxSlippageBps)) / 10_000n;
  // At most 1% of the input reserve. The first failing size does not imply later sizes pass.
  const withinDepth = (input: bigint) => input * 100n <= snapshot.inputReserve;
  const eligible = quotes.filter(
    (q) =>
      withinDepth(BigInt(q.amountIn)) &&
      minOut(BigInt(q.amountOut)) > 0n &&
      q.priceImpactBps <= limits.maxPriceImpactBps,
  );
  const requested = quotes[quotes.length - 1]!;
  let largest = eligible.at(-1)?.amountIn ?? null;
  let verdict: 'wait' | 'resize' | 'accept' = 'wait';
  let reasonCode: ReasonCode;
  let reason: string;
  const maxPoolAge = Math.min(60, limits.maxSourceAgeSeconds);
  if (now < snapshot.timestamp || now - snapshot.timestamp >= maxPoolAge) {
    largest = null;
    reasonCode = 'POOL_STALE';
    reason = 'The quoted block is outside the allowed freshness window.';
  } else if (feeds.some((f) => f.stale)) {
    largest = null;
    reasonCode = 'ORACLE_STALE';
    reason = 'A required USD feed is past its allowed age.';
  } else if (deviation > BigInt(limits.maxOracleDeviationBps)) {
    largest = null;
    reasonCode = 'ORACLE_DEVIATION';
    reason =
      'The pool baseline differs from the independent oracle ratio by ' + deviation + ' bps.';
  } else if (largest === request.amountIn) {
    verdict = 'accept';
    reasonCode = 'OK';
    reason = 'The requested size passes the price, depth and freshness limits.';
  } else {
    verdict = largest ? 'resize' : 'wait';
    reasonCode =
      requested.priceImpactBps > limits.maxPriceImpactBps
        ? 'PRICE_IMPACT_EXCEEDED'
        : 'INSUFFICIENT_LIQUIDITY';
    reason =
      reasonCode === 'PRICE_IMPACT_EXCEEDED'
        ? 'Requested price impact is ' +
          requested.priceImpactBps +
          ' bps against a ' +
          limits.maxPriceImpactBps +
          ' bps ceiling.'
        : 'The requested size exceeds the reserve limit or produces no usable minimum output.';
  }
  if (verdict === 'wait' && reasonCode === 'INSUFFICIENT_LIQUIDITY') {
    reasonCode = 'QUOTE_FAILED';
    reason = 'No tested size meets the reserve and minimum output requirements.';
  }
  const expiry = Math.min(
    now + 60,
    snapshot.timestamp + maxPoolAge,
    ...[snapshot.hbar, snapshot.usdc].map(
      (f) => f.updatedAt + Math.min(f.cadence, limits.maxSourceAgeSeconds),
    ),
  );
  if (request.network === 'hedera:testnet') reason = reason + ' ' + TESTNET_DEVIATION_NOTE;
  const report: CheckReportWithoutHash = {
    schemaVersion: CHECK_REPORT_SCHEMA_VERSION,
    requestId: request.requestId,
    network: request.network,
    mode,
    direction: sellHbar ? 'HBAR_TO_USDC' : 'USDC_TO_HBAR',
    tokenIn: { id: request.tokenIn, decimals: sellHbar ? 8 : 6 },
    tokenOut: { id: request.tokenOut, decimals: sellHbar ? 6 : 8 },
    amountIn: request.amountIn,
    limits,
    quotes,
    expectedOutput: last.output.toString(),
    minOutput: minOut(last.output).toString(),
    priceImpactBps: requested.priceImpactBps,
    oracle: { feeds },
    poolPrice: formatUnits((priceNum * scale(18)) / priceDen, 18),
    oracleDeviationBps: Number(deviation),
    largestPassingSize: largest,
    verdict,
    reasonCode,
    reason,
    generatedAt: iso(now),
    expiresAt: iso(expiry),
    policyVersion: policyVersionFor(request.network),
  };
  return withReportHash(report);
}

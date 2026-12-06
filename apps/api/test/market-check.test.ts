import { readFileSync } from 'node:fs';
import { Ajv2020 } from 'ajv/dist/2020.js';
import { fullFormats } from 'ajv-formats/dist/formats.js';
import { describe, expect, it } from 'vitest';
import { marketCheckRequest } from '@sentinel/shared';
import { evaluateMarket, quoteSizes, type MarketSnapshot } from '../src/markets/policy.js';

// Mainnet V1 router quotes, WHBAR reserve and Chainlink readings at block 103120202.
const t = 1796393379;
const input = marketCheckRequest.parse({
  requestId: 'replay-103120202',
  network: 'hedera:mainnet',
  tokenIn: '0.0.0',
  tokenOut: '0.0.456858',
  amountIn: '10000000000000',
});
const snapshot: MarketSnapshot = {
  timestamp: t,
  block: 103120202n,
  blockHash: '0x8afcefb4fcc2f7fac3b37bf28853e8b5b838845445aed7b2ea279ed303e7cd81',
  pool: '0xdB34c1Ef944883f0e5A2fC18B6C1978B088bD31d',
  inputReserve: 395033193281923n,
  quotes: quoteSizes(input).map((size, i) => ({
    input: size,
    output: [48194n, 48181943n, 480727755n, 2379675589n, 4700770491n][i]!,
  })),
  hbar: {
    address: '0xaf685fb45c12b92b5054ccb9313e135525f9b5d5',
    answer: 4836900n,
    decimals: 8,
    updatedAt: 1796393135,
    cadence: 86400,
  },
  usdc: {
    address: '0x2b358642c7c37b6e400911e4fe41770424a7349f',
    answer: 99976554n,
    decimals: 8,
    updatedAt: 1796314638,
    cadence: 86400,
  },
};
const schema = JSON.parse(
  readFileSync(new URL('../../../shared/check-report.schema.json', import.meta.url), 'utf8'),
);
const validate = new Ajv2020({ formats: { 'date-time': fullFormats['date-time'] } }).compile(
  schema,
);

describe('the paid endpoint’s market-check provider', () => {
  it('returns a schema-valid, hashed resize with the largest tested passing size', () => {
    const r = evaluateMarket(input, snapshot, 'sample', t);
    expect(validate(r), JSON.stringify(validate.errors)).toBe(true);
    expect(r).toMatchObject({
      expectedOutput: '4700770491',
      minOutput: '4677266638',
      verdict: 'resize',
      largestPassingSize: '1000000000000',
      priceImpactBps: 247,
      oracleDeviationBps: 39,
      reportHash: 'sha256:574c33c800f06892c663931cec39e9bc9d445931a8fd1b411cc58806cf83f625',
    });
  });
  it('refuses a stale feed for every size and caps caller-supplied tolerances', () => {
    const r = evaluateMarket(
      { ...input, limits: { maxSourceAgeSeconds: 3600, maxPriceImpactBps: 5000 } },
      snapshot,
      'sample',
      t,
    );
    expect(r).toMatchObject({
      verdict: 'wait',
      reasonCode: 'ORACLE_STALE',
      largestPassingSize: null,
      limits: { maxPriceImpactBps: 100 },
    });
    expect(r.oracle.feeds.map((f) => f.stale)).toEqual([false, true]);
    expect(Date.parse(r.expiresAt)).toBeLessThan(t * 1000);
  });
  it('waits when the pool is stale or when the two prices disagree', () => {
    expect(evaluateMarket(input, snapshot, 'sample', t + 60)).toMatchObject({
      reasonCode: 'POOL_STALE',
      largestPassingSize: null,
    });
    const offPrice = { ...snapshot, hbar: { ...snapshot.hbar, answer: 5000000n } };
    expect(evaluateMarket(input, offPrice, 'sample', t)).toMatchObject({
      reasonCode: 'ORACLE_DEVIATION',
      verdict: 'wait',
      largestPassingSize: null,
    });
  });
  it('uses the input-side reserve when the size cap is tighter than price impact', () => {
    const request = { ...input, amountIn: '100000000000' };
    const market = { ...snapshot, inputReserve: 10000000000n, quotes: snapshot.quotes.slice(0, 2) };
    expect(evaluateMarket(request, market, 'sample', t)).toMatchObject({
      verdict: 'resize',
      reasonCode: 'INSUFFICIENT_LIQUIDITY',
      largestPassingSize: '100000000',
    });
  });
  it('accepts the reverse direction and expresses pool price as USDC per HBAR', () => {
    const request = {
      ...input,
      tokenIn: input.tokenOut,
      tokenOut: input.tokenIn,
      amountIn: '1000000',
    };
    const market = {
      ...snapshot,
      quotes: [{ input: 1000000n, output: 2000000000n }],
      hbar: { ...snapshot.hbar, answer: 5000000n },
      usdc: { ...snapshot.usdc, answer: 100000000n },
    };
    const r = evaluateMarket(request, market, 'paid', t);
    expect(validate(r)).toBe(true);
    expect(r).toMatchObject({
      verdict: 'accept',
      direction: 'USDC_TO_HBAR',
      poolPrice: '0.05',
      minOutput: '1990000000',
      largestPassingSize: '1000000',
      tokenOut: { id: '0.0.0', decimals: 8 },
    });
  });
  it('rejects a token alias, mixed networks, non-atomic amounts and unusable observations', () => {
    for (const patch of [
      { tokenOut: 'USDC' },
      { tokenOut: '0.0.5449' },
      { network: 'hedera:testnet' },
      { amountIn: '1.2' },
      { amountIn: '0' },
      { limits: { maxSlippageBps: -1 } },
    ])
      expect(marketCheckRequest.safeParse({ ...input, ...patch }).success).toBe(false);
    expect(() =>
      evaluateMarket(input, { ...snapshot, hbar: { ...snapshot.hbar, answer: 0n } }, 'sample', t),
    ).toThrow('unusable');
    expect(() => evaluateMarket(input, { ...snapshot, quotes: [] }, 'sample', t)).toThrow(
      'No usable',
    );
  });
});

describe('network-specific oracle ceiling (testnet 1000 bps, mainnet 150 bps)', () => {
  // Same quotes, with HBAR/USD moved so the pool baseline sits ~7% (≈690 bps) below the oracle
  // ratio, like the real testnet pool. EXAMPLE numbers derived from the mainnet fixture above.
  const gap = (hbarAnswer: bigint): MarketSnapshot => ({
    ...snapshot,
    hbar: { ...snapshot.hbar, answer: hbarAnswer },
  });
  const testnetInput = marketCheckRequest.parse({
    ...input,
    network: 'hedera:testnet',
    tokenOut: '0.0.429274',
  });

  it('testnet: a ~7% gap is within the 1000 bps ceiling, labelled with its own policy version', () => {
    const r = evaluateMarket(testnetInput, gap(5175483n), 'sample', t);
    expect(validate(r), JSON.stringify(validate.errors)).toBe(true);
    expect(r.oracleDeviationBps).toBeGreaterThan(600);
    expect(r.oracleDeviationBps).toBeLessThan(1000);
    expect(r).toMatchObject({
      policyVersion: 'v1-direct-1-testnet',
      limits: { maxOracleDeviationBps: 1000 },
      verdict: 'resize',
      reasonCode: 'PRICE_IMPACT_EXCEEDED',
    });
    expect(r.reason).toMatch(/Testnet pool is ~7% off market price/);
  });

  it('mainnet: the same ~7% gap exceeds the 150 bps ceiling and waits', () => {
    const r = evaluateMarket(input, gap(5175483n), 'sample', t);
    expect(r).toMatchObject({
      policyVersion: 'v1-direct-1',
      limits: { maxOracleDeviationBps: 150 },
      verdict: 'wait',
      reasonCode: 'ORACLE_DEVIATION',
      largestPassingSize: null,
    });
    expect(r.reason).not.toMatch(/Testnet/);
  });

  it('testnet: a gap above 1000 bps still waits, and callers can only tighten the ceiling', () => {
    expect(evaluateMarket(testnetInput, gap(5500000n), 'sample', t)).toMatchObject({
      verdict: 'wait',
      reasonCode: 'ORACLE_DEVIATION',
    });
    const loose = evaluateMarket(
      { ...testnetInput, limits: { maxOracleDeviationBps: 5000 } },
      gap(5175483n),
      'sample',
      t,
    );
    expect(loose.limits.maxOracleDeviationBps).toBe(1000);
    const tight = evaluateMarket(
      { ...testnetInput, limits: { maxOracleDeviationBps: 150 } },
      gap(5175483n),
      'sample',
      t,
    );
    expect(tight).toMatchObject({ verdict: 'wait', reasonCode: 'ORACLE_DEVIATION' });
  });
});

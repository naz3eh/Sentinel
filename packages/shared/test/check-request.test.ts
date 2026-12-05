import { describe, expect, it } from 'vitest';
import { CheckRequest, RawAmount, RequestId } from '../src/index.js';

const valid = {
  direction: 'HBAR_TO_USDC',
  amountIn: '500000000000',
  limits: { maxPriceImpactBps: 100, maxSlippageBps: 50 },
};

const fails = (v: unknown, path: string): void => {
  const r = CheckRequest.safeParse(v);
  expect(r.success).toBe(false);
  if (!r.success) expect(r.error.issues.map((i) => i.path.join('.'))).toContain(path);
};

describe('CheckRequest', () => {
  it('accepts a minimal valid request', () => {
    expect(CheckRequest.safeParse(valid).success).toBe(true);
  });

  it('accepts both directions, full limits and a requestId', () => {
    const r = CheckRequest.safeParse({
      ...valid,
      direction: 'USDC_TO_HBAR',
      limits: { ...valid.limits, maxOracleDeviationBps: 150, maxSourceAgeSeconds: 3600 },
      requestId: 'req-0001_abc',
    });
    expect(r.success).toBe(true);
  });

  it('rejects an unknown direction', () =>
    fails({ ...valid, direction: 'HBAR_TO_SAUCE' }, 'direction'));
  it('rejects a decimal amountIn', () => fails({ ...valid, amountIn: '1.5' }, 'amountIn'));
  it('rejects a numeric amountIn', () => fails({ ...valid, amountIn: 100 }, 'amountIn'));
  it('rejects a zero amountIn', () => fails({ ...valid, amountIn: '000' }, 'amountIn'));
  it('rejects a 31-digit amountIn', () =>
    fails({ ...valid, amountIn: '1'.repeat(31) }, 'amountIn'));
  it('rejects missing limits', () => fails({ direction: 'HBAR_TO_USDC', amountIn: '1' }, 'limits'));
  it('rejects unknown limit keys', () =>
    fails({ ...valid, limits: { ...valid.limits, maxFoo: 1 } }, 'limits'));
  it('rejects a bad requestId', () => fails({ ...valid, requestId: 'short' }, 'requestId'));
  it('rejects unknown top-level keys', () => {
    expect(CheckRequest.safeParse({ ...valid, tokenIn: '0.0.0' }).success).toBe(false);
  });

  it('gives plain-language messages', () => {
    const r = CheckRequest.safeParse({ ...valid, amountIn: '1.5' });
    expect(r.success).toBe(false);
    if (!r.success) expect(r.error.issues[0]?.message).toMatch(/whole number/);
  });

  it('uses the same amountIn and requestId patterns as the report', () => {
    for (const s of ['1', '0001', '9'.repeat(30)]) {
      expect(RawAmount.safeParse(s).success).toBe(true);
      expect(CheckRequest.safeParse({ ...valid, amountIn: s }).success).toBe(true);
    }
    for (const s of ['abcdefgh', 'A'.repeat(64), 'x_y-z123']) {
      expect(RequestId.safeParse(s).success).toBe(true);
      expect(CheckRequest.safeParse({ ...valid, requestId: s }).success).toBe(true);
    }
    for (const s of ['abc', 'A'.repeat(65), 'has space1']) {
      expect(RequestId.safeParse(s).success).toBe(false);
      expect(CheckRequest.safeParse({ ...valid, requestId: s }).success).toBe(false);
    }
  });
});

// Offline unit tests for the pure parts of buy-a-check.ts. No network, no keys, no payments.
import { describe, expect, it } from 'vitest';
import {
  USDC,
  formatResult,
  guardRequirement,
  hashscanTxUrl,
  parseArgs,
  toRawUnits,
} from './buy-a-check.js';

const ok = {
  network: 'hedera:testnet',
  scheme: 'exact',
  asset: USDC,
  amount: '10000',
  payTo: '0.0.1234', // EXAMPLE account
};
const MAX = toRawUnits('0.05', 6);

describe('guardRequirement', () => {
  it('accepts USDC on testnet at or under the cap', () => {
    expect(guardRequirement(ok, MAX)).toEqual({ ok: true });
    expect(guardRequirement({ ...ok, amount: '50000' }, MAX)).toEqual({ ok: true });
  });

  it('refuses anything else, with a reason', () => {
    const cases: [Partial<typeof ok>, RegExp][] = [
      [{ amount: '50001' }, /above MAX_PRICE_USDC 0\.05/],
      [{ asset: '0.0.0' }, /not USDC/],
      [{ network: 'hedera:mainnet' }, /not hedera:testnet/],
      [{ scheme: 'upto' }, /not exact/],
      [{ amount: '0' }, /positive whole number/],
      [{ amount: '1.5' }, /positive whole number/],
      [{ payTo: '0x1234' }, /not 0\.0\.N/],
    ];
    for (const [over, why] of cases) {
      const g = guardRequirement({ ...ok, ...over }, MAX);
      expect(g.ok).toBe(false);
      expect(g.ok ? '' : g.reason).toMatch(why);
    }
  });
});

describe('formatResult', () => {
  const body = {
    report: {
      verdict: 'resize',
      reasonCode: 'PRICE_IMPACT_EXCEEDED',
      reason: 'MOCK: 50000 HBAR moves the mock pool 5%, above your 1% limit.\n10000 HBAR passes.',
      reportHash: `sha256:${'a'.repeat(64)}`,
    },
    settlement: {
      settlementId: '0.0.9185802@1700000000.123456789', // EXAMPLE tx id
      payer: '0.0.7777',
    },
  };

  it('prints verdict, reason, settlementId, HashScan link, payer and reportHash', () => {
    expect(formatResult(body).split('\n')).toEqual([
      'verdict:      RESIZE (PRICE_IMPACT_EXCEEDED)',
      'reason:       MOCK: 50000 HBAR moves the mock pool 5%, above your 1% limit. 10000 HBAR passes.',
      'settlementId: 0.0.9185802@1700000000.123456789',
      'HashScan:     https://hashscan.io/testnet/transaction/0.0.9185802-1700000000-123456789',
      'payer:        0.0.7777',
      `reportHash:   sha256:${'a'.repeat(64)}`,
    ]);
  });

  it('rejects a response in the wrong shape', () => {
    expect(() => formatResult({})).toThrow(/unexpected shape/);
    expect(() =>
      formatResult({ ...body, settlement: { ...body.settlement, settlementId: 'nope' } }),
    ).toThrow(/unexpected shape/);
    expect(() =>
      formatResult({ ...body, report: { ...body.report, reason: 'x'.repeat(281) } }),
    ).toThrow(/unexpected shape/);
  });
});

describe('helpers', () => {
  it('builds HashScan links in mirror format', () => {
    expect(hashscanTxUrl('0.0.5@1.2')).toBe('https://hashscan.io/testnet/transaction/0.0.5-1-2');
  });

  it('parses CLI flags with sensible defaults', () => {
    expect(parseArgs([])).toEqual({
      direction: 'HBAR_TO_USDC',
      amountIn: '10000000000',
      json: false,
      replay: false,
    });
    expect(parseArgs(['--replay'])).toMatchObject({ replay: true });
    expect(parseArgs(['--amount-hbar', '50000', '--json'])).toMatchObject({
      amountIn: '5000000000000',
      json: true,
    });
    expect(parseArgs(['--direction', 'USDC_TO_HBAR', '--amount-usdc=25'])).toMatchObject({
      direction: 'USDC_TO_HBAR',
      amountIn: '25000000',
    });
    expect(() => parseArgs(['--direction', 'SIDEWAYS'])).toThrow(/--direction/);
    expect(() => parseArgs(['--amount-hbar', '1.123456789'])).toThrow(/decimal places/);
  });
});

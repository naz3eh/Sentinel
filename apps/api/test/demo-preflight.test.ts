import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  loadTraderEnv,
  mergeEnvText,
  parseCaps,
  readCaps,
  RUN_REQUIRED,
} from '../src/treasury/env.js';
import {
  decide,
  render,
  type PreflightFacts,
  type ReportSummary,
} from '../src/treasury/preflight.js';
import type { Caps } from '../src/treasury/policy.js';

const caps: Caps = {
  checkPrice: 10000n,
  targetUsdcBps: 5000,
  bandBps: 100,
  hbarPerTrade: 5000000000n,
  usdcPerTrade: 1000000n,
  hbarPerDay: 10000000000n,
  usdcPerDay: 1000000n,
  reserve: 1000000000n,
  fee: 300000000n,
};
const feeds = [
  { pair: 'HBAR/USD', ageSeconds: 400, expectedCadenceSeconds: 86400, stale: false },
  { pair: 'USDC/USD', ageSeconds: 54000, expectedCadenceSeconds: 86400, stale: false },
];
const summary = (over: Partial<ReportSummary>): ReportSummary => ({
  amountIn: '100000000',
  verdict: 'accept',
  reasonCode: 'OK',
  priceImpactBps: 0,
  oracleDeviationBps: 27,
  largestPassingSize: '100000000',
  generatedAt: '2026-12-06T09:52:00.000Z',
  feeds,
  ...over,
});
const ok = <T>(value: T) => ({ ok: true as const, value });

/** Everything ready for the refusal take: fresh account, zero USDC, API and model up. */
function ready(over: Partial<PreflightFacts> = {}): PreflightFacts {
  return {
    envFile: { path: '/x/.env.trader', loaded: true },
    missing: [],
    invalid: [],
    caps,
    traderAccount: '0.0.1001',
    sellerAccount: '0.0.2002',
    account: ok({ hbar: 100000000000n, deleted: false, keyMatches: true }),
    association: ok({ associated: true, usdc: 0n }),
    journal: ok({
      path: '/x/trader.sqlite',
      exists: false,
      spent: { hbar: 0n, usdc: 0n },
      unresolved: [],
    }),
    stopFile: { path: '/x/trader.sqlite.stop', exists: false },
    mark: ok(summary({})),
    swapUsdc: { balance: 20000000n, projectedFunding: 20000000n },
    refusalProposal: ok({ direction: 'HBAR_TO_USDC', amountIn: '5000000000' }),
    swapProposal: ok({ direction: 'HBAR_TO_USDC', amountIn: '5000000000' }),
    firstCheck: ok(
      summary({
        amountIn: '5000000000',
        verdict: 'resize',
        reasonCode: 'PRICE_IMPACT_EXCEEDED',
        priceImpactBps: 165,
        largestPassingSize: '2500000000',
      }),
    ),
    secondCheck: ok(
      summary({ amountIn: '2500000000', priceImpactBps: 82, largestPassingSize: '2500000000' }),
    ),
    health: ok(true),
    challenge: ok({
      status: 402,
      x402Version: 2,
      network: 'hedera:testnet',
      asset: '0.0.429274',
      payTo: '0.0.2002',
      amount: '10000',
      feePayer: '0.0.7162784',
      resourceMatches: true,
    }),
    internalEvents: ok(401),
    internalEventsAuth: ok(400),
    topic: ok({ id: '0.0.11749094', deleted: false }),
    model: ok({ status: 200, listed: true }),
    ...over,
  };
}

describe('demo preflight decision', () => {
  it('is GO for both when everything is in place', () => {
    const d = decide(ready(), 'both');
    expect(d.refusal).toEqual({ go: true, reasons: [] });
    expect(d.swap).toEqual({ go: true, reasons: [] });
    expect(d.exitCode).toBe(0);
  });

  it('lists every unset setting as one "set X" reason and never GOes', () => {
    const f: PreflightFacts = {
      envFile: { path: '/x/.env.trader', loaded: false },
      missing: [...RUN_REQUIRED],
      invalid: [],
    };
    const d = decide(f, 'both');
    expect(d.refusal.go).toBe(false);
    expect(d.swap.go).toBe(false);
    expect(d.refusal.reasons[0]).toMatch(/^set TRADER_ACCOUNT_ID, TRADER_KEY, .* in apps\/api/);
    expect(d.exitCode).toBe(1);
    const { text } = render(f, 'both');
    expect(text).toContain('REFUSAL: NO-GO');
    expect(text).toContain('SWAP: NO-GO');
  });

  it('refusal needs zero (below one check) USDC; swap needs three checks', () => {
    const funded = ready({
      association: ok({ associated: true, usdc: 20000000n }),
      swapUsdc: { balance: 20000000n, projectedFunding: 0n },
    });
    expect(decide(funded, 'refusal').refusal.reasons.join()).toMatch(/would buy a check/);
    expect(decide(funded, 'swap').exitCode).toBe(0);
    expect(decide(funded, 'refusal').exitCode).toBe(1);

    const dry = ready({ swapUsdc: { balance: 20000n, projectedFunding: 0n } });
    expect(decide(dry, 'swap').swap.reasons.join()).toMatch(/below 3 checks.*faucet\.circle\.com/);
    expect(decide(dry, 'refusal').exitCode).toBe(0);
  });

  it('refusal is NO-GO when no rebalance would be proposed (NO_REBALANCE, not CHECK_BUDGET)', () => {
    const d = decide(ready({ refusalProposal: ok(null) }), 'refusal');
    expect(d.refusal.reasons.join()).toMatch(/NO_REBALANCE/);
  });

  it('swap needs resize first and accept second', () => {
    const accepts = ready({
      firstCheck: ok(summary({ amountIn: '1000000000', largestPassingSize: '1000000000' })),
    });
    expect(decide(accepts, 'swap').swap.reasons.join()).toMatch(/raise TRADER_HBAR_PER_TRADE/);

    const moved = ready({
      secondCheck: ok(
        summary({
          amountIn: '2500000000',
          verdict: 'resize',
          reasonCode: 'PRICE_IMPACT_EXCEEDED',
          priceImpactBps: 120,
          largestPassingSize: '1250000000',
        }),
      ),
    });
    expect(decide(moved, 'swap').swap.reasons.join()).toMatch(/not accept/);
    // The refusal does not depend on the pool sizing.
    expect(decide(moved, 'refusal').exitCode).toBe(0);
  });

  it('swap needs association, a matching 402 offer, a reachable model and enough HBAR', () => {
    const reasons = (f: PreflightFacts) => decide(f, 'swap').swap.reasons.join(' | ');
    expect(reasons(ready({ association: ok({ associated: false, usdc: 0n }) }))).toMatch(
      /demo:associate --yes/,
    );
    const offer = ready().challenge;
    if (!offer?.ok) throw new Error('fixture');
    expect(reasons(ready({ challenge: ok({ ...offer.value, payTo: '0.0.9' }) }))).toMatch(
      /payTo is 0\.0\.9/,
    );
    expect(reasons(ready({ challenge: ok({ ...offer.value, asset: '0.0.5449' }) }))).toMatch(
      /asset is 0\.0\.5449/,
    );
    expect(reasons(ready({ challenge: ok({ ...offer.value, amount: '20000' }) }))).toMatch(
      /exceeds TRADER_CHECK_MAX_USDC/,
    );
    expect(reasons(ready({ challenge: ok({ ...offer.value, resourceMatches: false }) }))).toMatch(
      /resource URL/,
    );
    expect(reasons(ready({ model: { ok: false, error: 'fetch failed' } }))).toMatch(/model/);
    expect(
      reasons(ready({ account: ok({ hbar: 3000000000n, deleted: false, keyMatches: true }) })),
    ).toMatch(/below reserve \+ fee \+ swap/);
  });

  it('shared blockers stop both takes', () => {
    const cases: [Partial<PreflightFacts>, RegExp][] = [
      [{ stopFile: { path: '/x/s.stop', exists: true } }, /kill switch is on/],
      [
        {
          journal: ok({
            path: '/x/t.sqlite',
            exists: true,
            spent: { hbar: 0n, usdc: 0n },
            unresolved: ['demo-1'],
          }),
        },
        /treasury recover/,
      ],
      [
        { journal: { ok: false, error: 'State belongs to another trader' } },
        /fresh TRADER_DB_PATH/,
      ],
      [{ internalEvents: ok(503) }, /disabled/],
      [{ internalEventsAuth: ok(401) }, /INTERNAL_EVENTS_SECRET differs/],
      [{ health: { ok: false, error: 'fetch failed' } }, /start the API/],
      [{ account: ok({ hbar: 100000000000n, deleted: false, keyMatches: false }) }, /TRADER_KEY/],
      [{ mark: ok(summary({ feeds: [{ ...feeds[0]!, stale: true }, feeds[1]!] })) }, /stale/],
      [{ topic: { ok: false, error: 'mirror HTTP 500' } }, /HCS topic/],
    ];
    for (const [over, pattern] of cases) {
      const d = decide(ready(over), 'both');
      expect(d.refusal.reasons.join(' | ')).toMatch(pattern);
      expect(d.swap.reasons.join(' | ')).toMatch(pattern);
      expect(d.exitCode).toBe(1);
    }
  });

  it('labels projected funding in the verdict line', () => {
    const { text } = render(ready(), 'both');
    expect(text).toContain('SWAP: GO (after funding 20 USDC)');
    expect(text).toContain('REFUSAL: GO');
  });
});

describe('trader env loading', () => {
  it('fills only unset keys; real env vars win; blank file values count as unset', () => {
    const env: Record<string, string | undefined> = {
      TRADER_ACCOUNT_ID: '0.0.1',
      TRADER_BAND_BPS: '',
    };
    const applied = mergeEnvText(
      env,
      'TRADER_ACCOUNT_ID=0.0.999\nTRADER_MODEL=m\nTRADER_STOP_FILE=\nTRADER_BAND_BPS=50\n# c\nTRADER_KEY="abc"\n',
    );
    expect(env.TRADER_ACCOUNT_ID).toBe('0.0.1');
    expect(env.TRADER_BAND_BPS).toBe('');
    expect(env.TRADER_MODEL).toBe('m');
    expect(env.TRADER_KEY).toBe('abc');
    expect('TRADER_STOP_FILE' in env).toBe(false);
    expect(applied.sort()).toEqual(['TRADER_KEY', 'TRADER_MODEL']);
  });

  it('reads TRADER_ENV_FILE, tolerates a missing default and rejects a missing override', () => {
    const dir = mkdtempSync(join(tmpdir(), 'trader-env-'));
    const file = join(dir, 'trader.env');
    writeFileSync(file, 'TRADER_MODEL=from-file\nTRADER_HBAR_PER_TRADE=5000000000\n');
    const env: Record<string, string | undefined> = {
      TRADER_ENV_FILE: file,
      TRADER_HBAR_PER_TRADE: '42',
    };
    const r = loadTraderEnv(env);
    expect(r).toMatchObject({ path: file, loaded: true });
    expect(env.TRADER_MODEL).toBe('from-file');
    expect(env.TRADER_HBAR_PER_TRADE).toBe('42');

    expect(() => loadTraderEnv({ TRADER_ENV_FILE: join(dir, 'nope') })).toThrow(/missing file/);
  });

  it('parses caps with the CLI semantics and reports every problem', () => {
    const env = {
      TRADER_CHECK_MAX_USDC: '10000',
      TRADER_HBAR_PER_TRADE: '5000000000',
      TRADER_USDC_PER_TRADE: '1000000',
      TRADER_HBAR_PER_DAY: '10000000000',
      TRADER_USDC_PER_DAY: '1000000',
      TRADER_HBAR_RESERVE: '1000000000',
      TRADER_MAX_FEE: '300000000',
    };
    expect(readCaps(env)).toEqual(caps);
    const bad = parseCaps({ ...env, TRADER_MAX_FEE: undefined, TRADER_HBAR_RESERVE: '1.5' });
    expect(bad.caps).toBeUndefined();
    expect(bad.missing).toEqual(['TRADER_MAX_FEE']);
    expect(bad.invalid).toEqual(['HBAR_RESERVE must be a positive atomic amount']);
    expect(() => readCaps({ ...env, TRADER_MAX_FEE: undefined })).toThrow('Set TRADER_MAX_FEE');
    expect(() => readCaps({ ...env, TRADER_BAND_BPS: '10001' })).toThrow('Invalid TRADER_BAND_BPS');
  });
});

describe('journal inspection for the preflight', () => {
  it('opens read-only, checks the owner and never creates a missing file', async () => {
    const { Journal } = await import('../src/treasury/journal.js');
    const { existsSync } = await import('node:fs');
    const dir = mkdtempSync(join(tmpdir(), 'trader-journal-'));
    const path = join(dir, 't.sqlite');
    expect(() => new Journal(path, '0.0.1', { readonly: true })).toThrow();
    expect(existsSync(path)).toBe(false);
    new Journal(path, '0.0.1').close();
    const ro = new Journal(path, '0.0.1', { readonly: true });
    expect(ro.spent(Date.now())).toEqual({ hbar: 0n, usdc: 0n });
    expect(ro.all()).toEqual([]);
    ro.close();
    expect(() => new Journal(path, '0.0.2', { readonly: true })).toThrow(/another trader/);
  });
});

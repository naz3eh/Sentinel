// Tests for the web's pure logic. All events come from src/lib/fixtures.ts and are EXAMPLE data.
import { describe, expect, it } from 'vitest';
import { assetLabel, formatAmount } from '@sentinel/shared/assets';
import { buildBooks } from '../src/lib/books';
import { buildCheckBody, sourceAges } from '../src/lib/check';
import { groupDecisions, verdictTone } from '../src/lib/decisions';
import { resolveSentinel } from '../src/lib/ens';
import { EXAMPLE_EVENTS, EXAMPLE_PAYMENT_ASSET, exampleTopicEvents } from '../src/lib/fixtures';
import { NO_TRADE, reasonText } from '../src/lib/reasons';
import { diffBps, displayAmount, groupThousands, outputToken, toRaw } from '../src/lib/units';

const EXAMPLE = exampleTopicEvents();
/** The testnet swap USDC per the shared registry (it moved between 0.0.5449 and 0.0.429274). */
const SWAP_USDC = outputToken('hedera:testnet', '0.0.0').id;

describe('EXAMPLE fixtures', () => {
  it('decode through the real mirror decoder, with the invalid message counted', () => {
    expect(EXAMPLE.events).toHaveLength(EXAMPLE_EVENTS.length);
    expect(EXAMPLE.invalid).toHaveLength(1);
    expect(EXAMPLE.invalid[0]?.reason).toMatch(/schema/);
    for (const e of EXAMPLE.events) expect(e.event.requestId.startsWith('EXAMPLE')).toBe(true);
  });
});

describe('reasonText', () => {
  it('maps known codes and passes unknown codes through', () => {
    expect(reasonText('CHECK_BUDGET')).toBe(
      'Check budget exhausted: the agent could not pay for a fresh check',
    );
    for (const c of [
      'PRICE_IMPACT_EXCEEDED',
      'ORACLE_DEVIATION',
      'ORACLE_STALE',
      'POOL_STALE',
      'INSUFFICIENT_LIQUIDITY',
      'QUOTE_FAILED',
      'KILL_SWITCH',
      'SWAP_FAILED',
      'ALLOWANCE_FAILED',
    ]) {
      expect(reasonText(c)).not.toBe(c);
    }
    expect(reasonText('SOMETHING_NEW')).toBe('SOMETHING_NEW');
    expect(reasonText('toString')).toBe('toString');
    expect(NO_TRADE).toBe('No trade, balances untouched.');
  });
});

describe('groupDecisions (EXAMPLE)', () => {
  const groups = groupDecisions(EXAMPLE.events);

  it('keeps decision and swap_result events only, grouped by requestId, newest first', () => {
    expect(groups.map((g) => g.requestId)).toEqual([
      'EXAMPLE-swap-0001',
      'EXAMPLE-resize-0001',
      'EXAMPLE-budget-0001',
    ]);
    expect(groups[0]?.items).toHaveLength(2);
  });

  it('marks the CHECK_BUDGET refusal and the untraded resize as no trade', () => {
    const budget = groups.find((g) => g.requestId === 'EXAMPLE-budget-0001');
    expect(budget?.outcome).toBe('no_trade');
    expect(budget?.reasonCode).toBe('CHECK_BUDGET');
    const resize = groups.find((g) => g.requestId === 'EXAMPLE-resize-0001');
    expect(resize?.outcome).toBe('no_trade');
    expect(resize?.decision?.event.verdict).toBe('resize');
  });

  it('shows the filled swap with expected vs received in output units', () => {
    const swap = groups[0]?.swap;
    expect(groups[0]?.outcome).toBe('executed');
    expect(swap?.out).toEqual({ id: SWAP_USDC, decimals: 6 });
    expect(formatAmount(swap?.expectedOut ?? '', 6)).toBe('5.123456');
    expect(formatAmount(swap?.receivedOut ?? '', 6)).toBe('5.120001');
    expect(swap?.diffBps).toBe(-6.7);
    expect(formatAmount(swap?.feeTinybars ?? '', 8)).toBe('0.12345678');
  });

  it('colours verdicts', () => {
    expect(verdictTone('accept')).toBe('green');
    expect(verdictTone('resize')).toBe('amber');
    expect(verdictTone('wait')).toBe('red');
    expect(verdictTone('refuse')).toBe('red');
  });
});

describe('outputToken', () => {
  it('derives output decimals from the input asset', () => {
    expect(['0.0.5449', '0.0.429274']).toContain(SWAP_USDC);
    expect(outputToken('hedera:testnet', '0.0.0').decimals).toBe(6);
    expect(outputToken('hedera:mainnet', '0.0.0')).toEqual({ id: '0.0.456858', decimals: 6 });
    expect(outputToken('hedera:testnet', '0.0.5449')).toEqual({ id: '0.0.0', decimals: 8 });
  });
});

describe('buildBooks (EXAMPLE)', () => {
  const books = buildBooks(EXAMPLE.events);

  it('counts only non-team payments as revenue', () => {
    expect(books.revenue.map((r) => r.event.requestId)).toEqual(['EXAMPLE-outside-sale-0001']);
    expect(books.team.map((r) => r.event.requestId)).toEqual(['EXAMPLE-team-payment-0001']);
    expect(assetLabel('hedera:testnet', books.team[0]?.event.amount.asset ?? '')).toBe(
      'SaucerSwap test USDC (0.0.5449)',
    );
  });

  it('summarises each asset separately and never sums across assets', () => {
    const s = books.summary;
    expect(s.revenueByAsset).toEqual([
      { asset: EXAMPLE_PAYMENT_ASSET, decimals: 6, raw: 10000n, count: 1 },
    ]);
    expect(s.inputsByAsset).toEqual([{ asset: '0.0.0', decimals: 8, raw: 50000000n, count: 1 }]);
    // Revenue is USDC and inputs are HBAR: no shared asset, so no margin line.
    expect(s.marginByAsset).toEqual([]);
    expect(s.networkFeesTinybars).toBe(12345678n);
    expect(s.tradingByAsset).toEqual([{ asset: SWAP_USDC, decimals: 6, raw: -3455n, count: 1 }]);
  });

  it('computes a margin only where revenue and inputs share an asset', () => {
    const extra = buildBooks([
      ...EXAMPLE.events,
      ...EXAMPLE.events
        .filter((e) => e.event.type === 'input_expense')
        .map((e) => ({
          ...e,
          seq: 99,
          event: { ...e.event, amount: { raw: '4000', asset: EXAMPLE_PAYMENT_ASSET, decimals: 6 } },
        })),
    ]);
    expect(extra.summary.marginByAsset).toEqual([
      { asset: EXAMPLE_PAYMENT_ASSET, decimals: 6, raw: 6000n, count: 2 },
    ]);
  });

  it('handles no events', () => {
    const empty = buildBooks([]);
    expect(empty.revenue).toEqual([]);
    expect(empty.summary.networkFeesTinybars).toBe(0n);
  });
});

describe('units', () => {
  it('formats and parses amounts with string math', () => {
    expect(groupThousands('1234567.5')).toBe('1,234,567.5');
    expect(displayAmount('hedera:testnet', '10000', '0.0.5449', 6)).toBe('0.01 USDC');
    expect(displayAmount('hedera:testnet', '5', '0.0.777', 0)).toBe('5 0.0.777');
    expect(toRaw('100', 8)).toBe('10000000000');
    expect(toRaw('0.5', 6)).toBe('500000');
    expect(toRaw('0', 6)).toBeNull();
    expect(toRaw('1.1234567', 6)).toBeNull();
    expect(toRaw('abc', 6)).toBeNull();
    expect(diffBps('10000', '10010')).toBe(10);
    expect(diffBps('0', '1')).toBeNull();
  });
});

describe('Discover', () => {
  it('resolveSentinel is a labelled stub', async () => {
    const r = await resolveSentinel('sentinel-check.eth');
    expect(r.source).toBe('stub');
    expect(r.topic).toMatch(/^0\.0\.\d+$/);
  });

  it('builds a check body in raw units', () => {
    const ok = buildCheckBody({
      direction: 'HBAR_TO_USDC',
      size: '100',
      maxPriceImpactBps: '100',
      maxSlippageBps: '50',
      maxOracleDeviationBps: '',
    });
    expect(ok).toEqual({
      ok: true,
      body: {
        direction: 'HBAR_TO_USDC',
        amountIn: '10000000000',
        limits: { maxPriceImpactBps: 100, maxSlippageBps: 50 },
      },
    });
    const bad = buildCheckBody({
      direction: 'USDC_TO_HBAR',
      size: '0',
      maxPriceImpactBps: '100',
      maxSlippageBps: '50',
      maxOracleDeviationBps: '',
    });
    expect(bad.ok).toBe(false);
  });

  it('reads source ages from a report', () => {
    const ages = sourceAges({
      amountIn: '1',
      generatedAt: '2026-12-06T10:00:10Z',
      quotes: [{ amountIn: '1', quotedAt: '2026-12-06T10:00:07Z' }],
      oracle: { feeds: [{ pair: 'HBAR/USD', ageSeconds: 42, stale: false }] },
    } as unknown as Parameters<typeof sourceAges>[0]);
    expect(ages).toEqual([
      { label: 'Chainlink HBAR/USD', seconds: 42, stale: false },
      { label: 'SaucerSwap quote', seconds: 3 },
    ]);
  });
});

describe('input sources (display only)', () => {
  it('labels the Bazaar-discovered sellers as not team-controlled and ignores unknown ones', async () => {
    const { inputSource } = await import('../src/lib/books');
    expect(inputSource('0.0.11726403')?.name).toMatch(/Vouch/);
    expect(inputSource('0.0.11716440')?.name).toMatch(/oracle7/);
    expect(inputSource('0.0.11726403')?.source).toMatch(/Blocky402 Bazaar.*not team-controlled/);
    expect(inputSource('data.example.com')).toBeUndefined();
    expect(inputSource('toString')).toBeUndefined();
  });
});

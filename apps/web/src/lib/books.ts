import type { TopicEvent } from '@sentinel/shared/mirror';
import { outputToken } from './units';

export interface AssetTotal {
  asset: string;
  decimals: number;
  /** Signed raw amount. */
  raw: bigint;
  count: number;
}

export interface TradeLine {
  item: TopicEvent;
  outAsset: string;
  outDecimals: number;
  /** received - expected, raw output units. */
  diff: bigint;
}

export interface Books {
  /** Outside sales only: service_payment with counterparty.team === false. Newest first. */
  revenue: TopicEvent[];
  /** Team / test traffic: service_payment with counterparty.team === true. Never revenue. */
  team: TopicEvent[];
  /** Paid inputs: input_expense events. */
  inputs: TopicEvent[];
  /** Executed swaps (swap_result), newest first. */
  trades: TradeLine[];
  summary: {
    revenueByAsset: AssetTotal[];
    inputsByAsset: AssetTotal[];
    /** Network fees from swap_result.feeTinybars, in tinybars. */
    networkFeesTinybars: bigint;
    feeCount: number;
    /** Only for assets present in both revenue and inputs. */
    marginByAsset: AssetTotal[];
    /** Received minus expected per output asset, summed over swaps. */
    tradingByAsset: AssetTotal[];
  };
}

const newestFirst = (a: TopicEvent, b: TopicEvent): number =>
  a.event.time === b.event.time ? b.seq - a.seq : a.event.time < b.event.time ? 1 : -1;

function totals(rows: { asset: string; decimals: number; raw: bigint }[]): AssetTotal[] {
  const map = new Map<string, AssetTotal>();
  for (const r of rows) {
    const t = map.get(r.asset) ?? { asset: r.asset, decimals: r.decimals, raw: 0n, count: 0 };
    t.raw += r.raw;
    t.count += 1;
    map.set(r.asset, t);
  }
  return [...map.values()].sort((a, b) => a.asset.localeCompare(b.asset));
}

const amountRow = (i: TopicEvent) => ({
  asset: i.event.amount.asset,
  decimals: i.event.amount.decimals,
  raw: BigInt(i.event.amount.raw),
});

export function buildBooks(events: readonly TopicEvent[]): Books {
  const payments = events.filter((i) => i.event.type === 'service_payment');
  const revenue = payments.filter((i) => i.event.counterparty.team === false).sort(newestFirst);
  const team = payments.filter((i) => i.event.counterparty.team === true).sort(newestFirst);
  const inputs = events.filter((i) => i.event.type === 'input_expense').sort(newestFirst);
  const swaps = events.filter((i) => i.event.type === 'swap_result').sort(newestFirst);

  let networkFeesTinybars = 0n;
  let feeCount = 0;
  for (const s of swaps) {
    if (s.event.feeTinybars !== undefined) {
      networkFeesTinybars += BigInt(s.event.feeTinybars);
      feeCount += 1;
    }
  }

  const trades: TradeLine[] = swaps
    .filter((s) => s.event.reasonCode === 'OK')
    .map((s) => {
      const out = outputToken(s.event.network, s.event.amount.asset);
      return {
        item: s,
        outAsset: out.id,
        outDecimals: out.decimals,
        diff: BigInt(s.event.receivedOut ?? '0') - BigInt(s.event.expectedOut ?? '0'),
      };
    });

  const revenueByAsset = totals(revenue.map(amountRow));
  const inputsByAsset = totals(inputs.map(amountRow));
  const marginByAsset: AssetTotal[] = [];
  for (const r of revenueByAsset) {
    const i = inputsByAsset.find((x) => x.asset === r.asset);
    if (i) {
      marginByAsset.push({
        asset: r.asset,
        decimals: r.decimals,
        raw: r.raw - i.raw,
        count: r.count + i.count,
      });
    }
  }
  const tradingByAsset = totals(
    trades.map((t) => ({ asset: t.outAsset, decimals: t.outDecimals, raw: t.diff })),
  );

  return {
    revenue,
    team,
    inputs,
    trades,
    summary: {
      revenueByAsset,
      inputsByAsset,
      networkFeesTinybars,
      feeCount,
      marginByAsset,
      tradingByAsset,
    },
  };
}

/** Where an outside input seller came from. Display only; never affects any number. */
export interface InputSource {
  name: string;
  source: string;
}

// Outside input sellers, keyed by their Hedera payTo account. Both were discovered on 5 Dec 2026 as
// payment recipients in the Blocky402 Bazaar (a public x402 directory). Neither is team-controlled
// (confirmed by Viraz and Nazeeh).
const INPUT_SOURCES: Readonly<Record<string, InputSource>> = Object.freeze({
  '0.0.11726403': {
    name: 'Vouch (usevouch.fly.dev, vouch.eth)',
    source: 'Discovered via the Blocky402 Bazaar (public x402 directory); not team-controlled',
  },
  '0.0.11716440': {
    name: 'oracle7 (oracle7.lien.eth)',
    source: 'Discovered via the Blocky402 Bazaar (public x402 directory); not team-controlled',
  },
});

/** The known source of an input seller, or undefined for an unknown counterparty. */
export function inputSource(counterpartyId: string): InputSource | undefined {
  return Object.hasOwn(INPUT_SOURCES, counterpartyId) ? INPUT_SOURCES[counterpartyId] : undefined;
}

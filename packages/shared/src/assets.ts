// Asset registry: which token IDs we know on each network, and what they are for. Browser-safe: no
// node:* imports and no import of the package index. apps/web imports this via
// `@sentinel/shared/assets`.
//
// x402 payments, the market check and the treasury's swaps all use Circle USDC: 0.0.429274 on
// testnet (SaucerSwap V1 has a WHBAR pool for it, ~7% off market), 0.0.456858 on mainnet.
// SaucerSwap's test USDC 0.0.5449 stays listed with no role: one team test payment was made in it on
// 6 Dec 2026 and must keep a correct label (it is team traffic, never revenue).
//
// Revenue is decided by event type and counterparty, not by token: only service_payment events with
// team: false are revenue. A swap_result in the same token is trading P&L. isRevenueAsset() says
// whether a token CAN carry revenue; it is not enough on its own.

export type AssetNetwork = 'hedera:testnet' | 'hedera:mainnet';
export type AssetRole = 'payment' | 'swap' | 'native' | 'wrapped';

export interface Asset {
  id: string;
  decimals: number;
  symbol: string;
  label: string;
  roles: readonly AssetRole[];
}

const asset = (a: Asset): Readonly<Asset> => Object.freeze({ ...a, roles: Object.freeze(a.roles) });

export const ASSETS: Readonly<Record<AssetNetwork, Readonly<Record<string, Readonly<Asset>>>>> =
  Object.freeze({
    'hedera:testnet': Object.freeze({
      '0.0.0': asset({
        id: '0.0.0',
        decimals: 8,
        symbol: 'HBAR',
        label: 'HBAR',
        roles: ['native'],
      }),
      '0.0.15058': asset({
        id: '0.0.15058',
        decimals: 8,
        symbol: 'WHBAR',
        label: 'WHBAR (0.0.15058)',
        roles: ['wrapped'],
      }),
      '0.0.429274': asset({
        id: '0.0.429274',
        decimals: 6,
        symbol: 'USDC',
        label: 'Circle USDC (0.0.429274)',
        roles: ['payment', 'swap'],
      }),
      '0.0.5449': asset({
        id: '0.0.5449',
        decimals: 6,
        symbol: 'USDC',
        label: 'SaucerSwap test USDC (0.0.5449)',
        roles: [],
      }),
    }),
    'hedera:mainnet': Object.freeze({
      '0.0.0': asset({
        id: '0.0.0',
        decimals: 8,
        symbol: 'HBAR',
        label: 'HBAR',
        roles: ['native'],
      }),
      '0.0.456858': asset({
        id: '0.0.456858',
        decimals: 6,
        symbol: 'USDC',
        label: 'Circle USDC (0.0.456858)',
        roles: ['payment', 'swap'],
      }),
    }),
  });

/** Accepts the CAIP-2 form and bare `testnet` / `mainnet`. */
function networkKey(network: string): AssetNetwork | undefined {
  const n = network.includes(':') ? network : `hedera:${network}`;
  return n === 'hedera:testnet' || n === 'hedera:mainnet' ? n : undefined;
}

/** The registry entry for a token ID, or undefined. Lookup is by ID only, never by symbol. */
export function getAsset(network: string, id: string): Readonly<Asset> | undefined {
  const key = networkKey(network);
  if (!key) return undefined;
  const table = ASSETS[key];
  return Object.hasOwn(table, id) ? table[id] : undefined;
}

/** The symbol of a known token, or undefined. An unknown ID never gets a guessed symbol. */
export function assetSymbol(network: string, id: string): string | undefined {
  return getAsset(network, id)?.symbol;
}

/** A display label, e.g. `SaucerSwap test USDC (0.0.5449)`; unknown IDs give `Unknown token (id)`. */
export function assetLabel(network: string, id: string): string {
  return getAsset(network, id)?.label ?? `Unknown token (${id})`;
}

/**
 * True only for the payment token: service_payment amounts in it are revenue. Necessary, not
 * sufficient: only service_payment events with team: false are revenue; swap_result is trading.
 */
export function isRevenueAsset(network: string, id: string): boolean {
  return getAsset(network, id)?.roles.includes('payment') ?? false;
}

/**
 * Format raw integer units as a decimal string with integer string math only (no floats).
 * `formatAmount('1500000', 6) === '1.5'`, `formatAmount('-1', 8) === '-0.00000001'`.
 * Throws on anything that is not an integer or on bad decimals.
 */
export function formatAmount(raw: string | bigint, decimals: number): string {
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
    throw new Error(`decimals must be an integer from 0 to 36, got ${decimals}`);
  }
  const str = typeof raw === 'bigint' ? raw.toString() : raw;
  const m = /^(-?)([0-9]+)$/.exec(str);
  if (!m) throw new Error(`"${str}" is not an integer amount`);
  const digits = (m[2] ?? '').replace(/^0+/, '');
  if (digits === '') return '0';
  const sign = m[1] ?? '';
  if (decimals === 0) return `${sign}${digits}`;
  const padded = digits.padStart(decimals + 1, '0');
  const whole = padded.slice(0, padded.length - decimals);
  const frac = padded.slice(padded.length - decimals).replace(/0+$/, '');
  return `${sign}${whole}${frac ? `.${frac}` : ''}`;
}

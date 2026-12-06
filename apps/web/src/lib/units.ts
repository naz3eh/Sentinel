import { ASSETS, assetSymbol, formatAmount, getAsset } from '@sentinel/shared/assets';

/** `1234.5` -> `1,234.5`. Works on formatAmount output (integer string math, no floats). */
export function groupThousands(decimal: string): string {
  const m = /^(-?)(\d+)(\.\d+)?$/.exec(decimal);
  if (!m) return decimal;
  return `${m[1]}${(m[2] ?? '').replace(/\B(?=(\d{3})+(?!\d))/g, ',')}${m[3] ?? ''}`;
}

/** Symbol for a token, or its ID when unknown. Never guessed. */
export function unitOf(network: string, assetId: string): string {
  return assetSymbol(network, assetId) ?? assetId;
}

/** `1.5 USDC` from raw units. */
export function displayAmount(
  network: string,
  raw: string | bigint,
  assetId: string,
  decimals: number,
): string {
  return `${groupThousands(formatAmount(raw, decimals))} ${unitOf(network, assetId)}`;
}

export interface TokenRef {
  id: string;
  decimals: number;
}

/**
 * The output token of an HBAR <-> USDC swap, from its input asset: HBAR (0.0.0) in means the
 * network's swap USDC out (6 decimals); anything else in means HBAR out (8 decimals).
 */
export function outputToken(network: string, inputAsset: string): TokenRef {
  if (inputAsset === '0.0.0') {
    const key = network === 'hedera:mainnet' ? 'hedera:mainnet' : 'hedera:testnet';
    const usdc = Object.values(ASSETS[key]).find((a) => a.roles.includes('swap'));
    return { id: usdc?.id ?? 'unknown', decimals: usdc?.decimals ?? 6 };
  }
  return { id: '0.0.0', decimals: getAsset(network, '0.0.0')?.decimals ?? 8 };
}

/** Received vs expected in basis points, one decimal. Positive = received more than expected. */
export function diffBps(expected: string, received: string): number | null {
  const e = BigInt(expected);
  if (e === 0n) return null;
  return Number(((BigInt(received) - e) * 100_000n) / e) / 10;
}

/** `10.5` (human units) -> raw integer string. Returns null when not a positive decimal. */
export function toRaw(human: string, decimals: number): string | null {
  const m = /^\s*(\d*)(?:\.(\d*))?\s*$/.exec(human);
  if (!m || (!m[1] && !m[2])) return null;
  const frac = m[2] ?? '';
  if (frac.length > decimals) return null;
  const raw = ((m[1] ?? '') + frac.padEnd(decimals, '0')).replace(/^0+/, '');
  return raw === '' ? null : raw;
}

export function formatBps(bps: number): string {
  const sign = bps > 0 ? '+' : '';
  return `${sign}${bps.toFixed(1)} bps`;
}

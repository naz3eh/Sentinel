import { HederaEntityId, Network } from '@sentinel/shared';
import { z } from 'zod';

export const USDC_DECIMALS = 6;
export const DEFAULT_TESTNET_USDC = '0.0.429274';
export const DEFAULT_FACILITATOR_URL = 'https://x402.org/facilitator';

export type HederaNetwork = z.infer<typeof Network>;

export interface Config {
  /** CAIP-2 network, e.g. `hedera:testnet`. */
  network: HederaNetwork;
  /** Hedera account that receives x402 payments. Paid mode is off without it. */
  sellerAccountId: string | undefined;
  usdcTokenId: string;
  /** Price per check as a decimal USDC string, e.g. `0.01`. */
  priceUsdc: string;
  /** The same price in raw USDC units (6 decimals), e.g. `10000`. */
  priceRaw: string;
  facilitatorUrl: string;
}

/**
 * Convert a decimal token amount to raw units with string math only (no floats).
 * `toRawUnits('0.01', 6) === '10000'`. Throws on more than `decimals` places, zero or junk.
 */
export function toRawUnits(decimal: string, decimals: number): string {
  const m = /^([0-9]+)(?:\.([0-9]+))?$/.exec(decimal);
  if (!m) throw new Error(`"${decimal}" is not a plain decimal number`);
  const whole = m[1] ?? '';
  const frac = m[2] ?? '';
  if (frac.length > decimals) {
    throw new Error(`"${decimal}" has more than ${decimals} decimal places`);
  }
  const raw = (whole + frac.padEnd(decimals, '0')).replace(/^0+/, '');
  if (raw === '') throw new Error(`"${decimal}" must be greater than zero`);
  return raw;
}

// Empty strings (as in a copied .env.example) count as unset.
const optional = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (v === '' ? undefined : v), schema.optional());

const EnvSchema = z.object({
  // Accept the CAIP-2 form and the bare `testnet` / `mainnet` that .env.example used before.
  HEDERA_NETWORK: optional(
    z
      .string()
      .transform((v) => (v.includes(':') ? v : `hedera:${v}`))
      .pipe(Network),
  ).transform((v) => v ?? 'hedera:testnet'),
  SELLER_ACCOUNT_ID: optional(HederaEntityId),
  USDC_TOKEN_ID: optional(HederaEntityId),
  X402_PRICE_USDC: optional(z.string()).transform((v) => v ?? '0.01'),
  X402_FACILITATOR_URL: optional(z.string().url()).transform((v) => v ?? DEFAULT_FACILITATOR_URL),
});

/** Read and validate config from an env-like record. Throws with a readable message. */
export function loadConfig(env: Record<string, string | undefined> = process.env): Config {
  const parsed = EnvSchema.safeParse(env);
  if (!parsed.success) {
    const msg = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid API config: ${msg}`);
  }
  const e = parsed.data;
  let priceRaw: string;
  try {
    priceRaw = toRawUnits(e.X402_PRICE_USDC, USDC_DECIMALS);
  } catch (err) {
    throw new Error(`Invalid API config: X402_PRICE_USDC: ${(err as Error).message}`);
  }
  // The default USDC is the testnet token, so mainnet must name its USDC explicitly.
  const usdcTokenId =
    e.USDC_TOKEN_ID ?? (e.HEDERA_NETWORK === 'hedera:testnet' ? DEFAULT_TESTNET_USDC : undefined);
  if (!usdcTokenId) {
    throw new Error(`Invalid API config: USDC_TOKEN_ID is required on ${e.HEDERA_NETWORK}`);
  }
  return {
    network: e.HEDERA_NETWORK,
    sellerAccountId: e.SELLER_ACCOUNT_ID,
    usdcTokenId,
    priceUsdc: e.X402_PRICE_USDC,
    priceRaw,
    facilitatorUrl: e.X402_FACILITATOR_URL,
  };
}

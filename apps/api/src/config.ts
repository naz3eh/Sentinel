import { HederaEntityId, Network, marketNetworks } from '@sentinel/shared';
import { z } from 'zod';

export const USDC_DECIMALS = 6;
/**
 * x402 payment asset on testnet: Circle USDC, the same token the market check quotes and the
 * treasury swaps (SaucerSwap V1 has a WHBAR / 0.0.429274 pool, ~7% off market). Revenue is
 * service_payment events with team: false only; swap_result amounts are trading, never revenue.
 */
export const DEFAULT_TESTNET_PAYMENT_USDC = '0.0.429274';
/** Swap leg on testnet: the same Circle USDC (the market check and treasury require it). */
export const DEFAULT_TESTNET_SWAP_USDC = '0.0.429274';
export const DEFAULT_TESTNET_WHBAR = '0.0.15058';
/** Circle USDC on mainnet. Both the payment and the swap token must be this. */
export const MAINNET_USDC = '0.0.456858';
export const DEFAULT_FACILITATOR_URL = 'https://x402.org/facilitator';
export const DEFAULT_TESTNET_MIRROR_URL = 'https://testnet.mirrornode.hedera.com';
export const DEFAULT_MAINNET_MIRROR_URL = 'https://mainnet.mirrornode.hedera.com';
export const DEFAULT_IDEMPOTENCY_DB_PATH = './data/idempotency.sqlite';
export const MIN_INTERNAL_SECRET_LENGTH = 32;

export type HederaNetwork = z.infer<typeof Network>;

export interface Config {
  /** CAIP-2 network, e.g. `hedera:testnet`. */
  network: HederaNetwork;
  /** Hedera account that receives x402 payments. Paid mode is off without it. */
  sellerAccountId: string | undefined;
  /** x402 payment asset (Circle USDC). Amounts in it are revenue and expenses. */
  paymentUsdcTokenId: string;
  /**
   * USDC used for the swap leg of checks and trades: Circle USDC, asserted equal to the payment
   * token and the market check's USDC. Swap amounts are trading, never revenue.
   */
  swapUsdcTokenId: string;
  /** WHBAR token ID, or undefined when unset on mainnet. */
  whbarTokenId: string | undefined;
  /** Price per check as a decimal USDC string, e.g. `0.01`. */
  priceUsdc: string;
  /** The same price in raw USDC units (6 decimals), e.g. `10000`. */
  priceRaw: string;
  facilitatorUrl: string;
  /** Hedera operator (fee payer and HCS submit key holder). HCS publishing is off without it. */
  operatorId: string | undefined;
  /**
   * Operator private key as given in env (hex or DER). Never log this; config objects must not be
   * printed whole.
   */
  operatorKey: string | undefined;
  /** HCS audit-log topic. HCS publishing is off without it. */
  hcsTopicId: string | undefined;
  mirrorNodeUrl: string;
  /** Extra team accounts besides the operator and seller. */
  teamAccountIds: string[];
  /** Bearer secret for POST /internal/events. The route is 503 without it. */
  internalEventsSecret: string | undefined;
  idempotencyDbPath: string;
  /** Account the MCP tool pays /v1/check with. The MCP tool is sample-only without it and the key. */
  mcpPayerAccountId: string | undefined;
  /** MCP payer private key (hex or DER). Secret: never log it. */
  mcpPayerKey: string | undefined;
  /** Which check the API sells: `live` (default) or the labelled `mock`. */
  checkSource: 'live' | 'mock';
  /** Public base URL of this API. When set, the MCP tool calls /v1/check over real HTTP. */
  selfUrl: string | undefined;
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
  PAYMENT_USDC_TOKEN_ID: optional(HederaEntityId),
  /** Deprecated alias for PAYMENT_USDC_TOKEN_ID. */
  USDC_TOKEN_ID: optional(HederaEntityId),
  SWAP_USDC_TOKEN_ID: optional(HederaEntityId),
  WHBAR_TOKEN_ID: optional(HederaEntityId),
  X402_PRICE_USDC: optional(z.string()).transform((v) => v ?? '0.01'),
  X402_FACILITATOR_URL: optional(z.string().url()).transform((v) => v ?? DEFAULT_FACILITATOR_URL),
  HEDERA_OPERATOR_ID: optional(HederaEntityId),
  // Only presence is checked here; the key is parsed in hedera/client.ts. A custom message keeps
  // zod from echoing the value.
  HEDERA_OPERATOR_KEY: optional(z.string({ invalid_type_error: 'must be a string' })),
  HCS_TOPIC_ID: optional(HederaEntityId),
  MIRROR_NODE_URL: optional(z.string().url()),
  TEAM_ACCOUNT_IDS: optional(z.string()).transform((v, ctx) => {
    const ids = (v ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    for (const id of ids) {
      if (!HederaEntityId.safeParse(id).success) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `"${id}" is not an entity ID 0.0.N` });
      }
    }
    return ids;
  }),
  INTERNAL_EVENTS_SECRET: optional(
    z.string().refine((v) => v.length >= MIN_INTERNAL_SECRET_LENGTH, {
      message: `must be at least ${MIN_INTERNAL_SECRET_LENGTH} characters`,
    }),
  ),
  IDEMPOTENCY_DB_PATH: optional(z.string()).transform((v) => v ?? DEFAULT_IDEMPOTENCY_DB_PATH),
  // live = Viraz's on-chain market check (default); mock = the labelled MOCK check, for tests and a
  // local UI without RPC access.
  CHECK_SOURCE: optional(z.enum(['live', 'mock'])).transform((v) => v ?? 'live'),
  MCP_PAYER_ACCOUNT_ID: optional(HederaEntityId),
  // Presence only; parsed in mcp/server.ts. A custom message keeps zod from echoing the value.
  MCP_PAYER_KEY: optional(z.string({ invalid_type_error: 'must be a string' })),
  SENTINEL_SELF_URL: optional(z.string().url()),
});

/** Read and validate config from an env-like record. Throws with a readable message. */
export function loadConfig(
  env: Record<string, string | undefined> = process.env,
  logger: { warn(msg: string): void } = console,
): Config {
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
  const testnet = e.HEDERA_NETWORK === 'hedera:testnet';
  // The defaults are testnet tokens, so mainnet must name its USDC explicitly.
  if (e.PAYMENT_USDC_TOKEN_ID === undefined && e.USDC_TOKEN_ID !== undefined) {
    logger.warn('config: USDC_TOKEN_ID is deprecated; use PAYMENT_USDC_TOKEN_ID instead.');
  }
  const paymentUsdcTokenId =
    e.PAYMENT_USDC_TOKEN_ID ??
    e.USDC_TOKEN_ID ??
    (testnet ? DEFAULT_TESTNET_PAYMENT_USDC : undefined);
  if (!paymentUsdcTokenId) {
    throw new Error(`Invalid API config: PAYMENT_USDC_TOKEN_ID is required on ${e.HEDERA_NETWORK}`);
  }
  const swapUsdcTokenId = e.SWAP_USDC_TOKEN_ID ?? (testnet ? DEFAULT_TESTNET_SWAP_USDC : undefined);
  if (!swapUsdcTokenId) {
    throw new Error(`Invalid API config: SWAP_USDC_TOKEN_ID is required on ${e.HEDERA_NETWORK}`);
  }
  // Startup assertion: the token we are paid in, the token the check quotes and the token the
  // treasury swaps must be one and the same Circle USDC for this network.
  const marketUsdc = marketNetworks[e.HEDERA_NETWORK].usdc;
  if (paymentUsdcTokenId !== marketUsdc || swapUsdcTokenId !== marketUsdc) {
    throw new Error(
      `Invalid API config: on ${e.HEDERA_NETWORK} PAYMENT_USDC_TOKEN_ID (${paymentUsdcTokenId}) and ` +
        `SWAP_USDC_TOKEN_ID (${swapUsdcTokenId}) must both equal the market check's USDC ` +
        `${marketUsdc} (Circle USDC${e.HEDERA_NETWORK === 'hedera:mainnet' ? ` ${MAINNET_USDC}` : ''})`,
    );
  }
  return {
    network: e.HEDERA_NETWORK,
    // The seller defaults to the operator, so one funded account is enough for a demo.
    sellerAccountId: e.SELLER_ACCOUNT_ID ?? e.HEDERA_OPERATOR_ID,
    paymentUsdcTokenId,
    swapUsdcTokenId,
    whbarTokenId: e.WHBAR_TOKEN_ID ?? (testnet ? DEFAULT_TESTNET_WHBAR : undefined),
    priceUsdc: e.X402_PRICE_USDC,
    priceRaw,
    facilitatorUrl: e.X402_FACILITATOR_URL,
    operatorId: e.HEDERA_OPERATOR_ID,
    operatorKey: e.HEDERA_OPERATOR_KEY,
    hcsTopicId: e.HCS_TOPIC_ID,
    mirrorNodeUrl:
      e.MIRROR_NODE_URL ??
      (e.HEDERA_NETWORK === 'hedera:mainnet'
        ? DEFAULT_MAINNET_MIRROR_URL
        : DEFAULT_TESTNET_MIRROR_URL),
    teamAccountIds: e.TEAM_ACCOUNT_IDS,
    internalEventsSecret: e.INTERNAL_EVENTS_SECRET,
    idempotencyDbPath: e.IDEMPOTENCY_DB_PATH,
    mcpPayerAccountId: e.MCP_PAYER_ACCOUNT_ID,
    mcpPayerKey: e.MCP_PAYER_KEY,
    checkSource: e.CHECK_SOURCE,
    selfUrl: e.SENTINEL_SELF_URL?.replace(/\/+$/, ''),
  };
}

export type TeamConfig = Pick<Config, 'operatorId' | 'sellerAccountId' | 'teamAccountIds'> &
  Partial<Pick<Config, 'mcpPayerAccountId'>>;

/**
 * True for the operator, the seller, the MCP payer and anything in TEAM_ACCOUNT_IDS. Payments from
 * these accounts are our own traffic and never count as revenue.
 */
export function isTeamAccount(config: TeamConfig, id: string): boolean {
  if (id === '') return false;
  return (
    id === config.operatorId ||
    id === config.sellerAccountId ||
    id === config.mcpPayerAccountId ||
    config.teamAccountIds.includes(id)
  );
}

import { config } from './config';

export interface SentinelRecords {
  /** POST endpoint for one check, or null when no API URL is configured. */
  endpoint: string | null;
  mcp: string | null;
  /** Price per check, with units. */
  price: string;
  seller: string | null;
  topic: string;
  source: 'stub' | 'ens';
}

/**
 * Resolve the Sentinel service records for an ENS name.
 * STUB: ENS is not live yet, so this returns values from public env for any name. Step 7 swaps in
 * real Sepolia resolution behind this same signature (and returns source: 'ens').
 */
export async function resolveSentinel(name: string): Promise<SentinelRecords> {
  void name;
  const api = config.apiUrl;
  return {
    endpoint: api ? `${api}/v1/check` : null,
    mcp: api ? `${api}/mcp` : null,
    price: `${config.priceUsdc} USDC per check`,
    seller: config.sellerAccountId ?? null,
    topic: config.topicId,
    source: 'stub',
  };
}

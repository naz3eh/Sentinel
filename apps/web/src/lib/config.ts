// Public runtime config. NEXT_PUBLIC_* values are inlined at build time, so each one must be read
// with its literal name.

export type HederaNetwork = 'hedera:testnet' | 'hedera:mainnet';

function network(v: string | undefined): HederaNetwork {
  if (v === 'hedera:mainnet' || v === 'mainnet') return 'hedera:mainnet';
  return 'hedera:testnet';
}

const trim = (v: string | undefined): string | undefined => {
  const t = v?.trim();
  return t ? t : undefined;
};

export const config = {
  network: network(process.env.NEXT_PUBLIC_HEDERA_NETWORK),
  topicId: trim(process.env.NEXT_PUBLIC_HCS_TOPIC_ID) ?? '0.0.11749094',
  mirrorUrl: trim(process.env.NEXT_PUBLIC_MIRROR_NODE_URL) ?? 'https://testnet.mirrornode.hedera.com',
  ensName: trim(process.env.NEXT_PUBLIC_ENS_NAME)?.toLowerCase() ?? 'sentinel-check.eth',
  /** Sepolia JSON-RPC for ENS reads; lib/ens.ts falls back to a public endpoint when unset. */
  sepoliaRpcUrl: trim(process.env.NEXT_PUBLIC_SEPOLIA_RPC_URL),
  apiUrl: trim(process.env.NEXT_PUBLIC_API_URL)?.replace(/\/+$/, ''),
  sellerAccountId: trim(process.env.NEXT_PUBLIC_SELLER_ACCOUNT_ID),
  priceUsdc: trim(process.env.NEXT_PUBLIC_CHECK_PRICE_USDC) ?? '0.01',
  /** `?fixtures=1` works in development, or anywhere this flag is set. */
  fixturesAllowed:
    process.env.NODE_ENV !== 'production' || process.env.NEXT_PUBLIC_ALLOW_FIXTURES === '1',
};

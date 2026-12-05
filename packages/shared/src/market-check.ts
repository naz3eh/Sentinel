import { z } from 'zod';

export const marketNetworks = {
  'hedera:testnet': { chainId: 296, whbar: '0.0.15058', usdc: '0.0.429274' },
  'hedera:mainnet': { chainId: 295, whbar: '0.0.1456986', usdc: '0.0.456858' },
} as const;

export const marketNetwork = z.enum(['hedera:testnet', 'hedera:mainnet']);
export type MarketNetwork = z.infer<typeof marketNetwork>;
const bps = z.number().int().min(0).max(10_000);

// Native HBAR identifies the wallet asset; the reader substitutes WHBAR only in the router path.
export const marketCheckRequest = z
  .object({
    requestId: z.string().regex(/^[A-Za-z0-9_-]{8,64}$/),
    network: marketNetwork,
    tokenIn: z.string(),
    tokenOut: z.string(),
    amountIn: z.string().regex(/^[1-9][0-9]{0,29}$/),
    limits: z
      .object({
        maxPriceImpactBps: bps.optional(),
        maxSlippageBps: bps.optional(),
        maxOracleDeviationBps: bps.optional(),
        maxSourceAgeSeconds: z.number().int().positive().safe().optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((request) => {
    const { usdc } = marketNetworks[request.network];
    return (
      (request.tokenIn === '0.0.0' && request.tokenOut === usdc) ||
      (request.tokenIn === usdc && request.tokenOut === '0.0.0')
    );
  }, 'Expected native HBAR and Circle USDC from the selected network');

export type MarketCheckRequest = z.infer<typeof marketCheckRequest>;

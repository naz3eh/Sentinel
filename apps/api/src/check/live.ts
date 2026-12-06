import {
  CheckReportWithoutHash,
  marketNetworks,
  oracleDeviationCeilingBps,
  type MarketNetwork,
} from '@sentinel/shared';
import type { CheckService } from './service.js';
import { runMarketCheck } from '../markets/check.js';

export function createMarketService(network: MarketNetwork, read = runMarketCheck): CheckService {
  return {
    async check({ requestId, direction, amountIn, limits, mode }) {
      const usdc = marketNetworks[network].usdc;
      const sellHbar = direction === 'HBAR_TO_USDC';
      const { reportHash, ...report } = await read(
        {
          network,
          requestId,
          tokenIn: sellHbar ? '0.0.0' : usdc,
          tokenOut: sellHbar ? usdc : '0.0.0',
          amountIn: BigInt(amountIn).toString(),
          limits: {
            ...limits,
            maxPriceImpactBps: Math.min(100, limits.maxPriceImpactBps),
            maxSlippageBps: Math.min(50, limits.maxSlippageBps),
            maxOracleDeviationBps: Math.min(
              oracleDeviationCeilingBps(network),
              limits.maxOracleDeviationBps ?? oracleDeviationCeilingBps(network),
            ),
          },
        },
        mode,
      );
      if (!reportHash) throw new Error('Missing market evidence');
      return CheckReportWithoutHash.parse(report);
    },
  };
}

import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { marketNetwork, marketNetworks } from '@sentinel/shared';
import { replayMarketCheck, runMarketCheck } from './check.js';
import { MarketUnavailable } from './policy.js';

async function main() {
  const { values } = parseArgs({
    options: {
      network: { type: 'string', default: 'testnet' },
      direction: { type: 'string', default: 'HBAR_TO_USDC' },
      'amount-in': { type: 'string' },
      'request-id': { type: 'string' },
      'max-age': { type: 'string' },
      block: { type: 'string' },
    },
  });
  const network = marketNetwork.parse('hedera:' + values.network);
  const sell = values.direction === 'HBAR_TO_USDC';
  if (!sell && values.direction !== 'USDC_TO_HBAR')
    throw new Error('Expected HBAR_TO_USDC or USDC_TO_HBAR.');
  if (values.block !== undefined && !/^[0-9]+$/.test(values.block))
    throw new Error('Expected a decimal block number.');
  const usdc = marketNetworks[network].usdc;
  const request = {
    network,
    requestId: values['request-id'] ?? randomUUID(),
    tokenIn: sell ? '0.0.0' : usdc,
    tokenOut: sell ? usdc : '0.0.0',
    amountIn: values['amount-in'],
    limits:
      values['max-age'] === undefined ? {} : { maxSourceAgeSeconds: Number(values['max-age']) },
  };
  try {
    const report =
      values.block === undefined
        ? await runMarketCheck(request, 'sample')
        : await replayMarketCheck(request, BigInt(values.block));
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    if (!(error instanceof MarketUnavailable)) throw error;
    console.log(
      JSON.stringify(
        {
          network,
          requestId: request.requestId,
          mode: 'sample',
          available: false,
          verdict: 'wait',
          reasonCode: error.reasonCode,
          reason: error.message,
        },
        null,
        2,
      ),
    );
    process.exitCode = 2;
  }
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : 'Market check failed.');
  process.exitCode = 1;
});

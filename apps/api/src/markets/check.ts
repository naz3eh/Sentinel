import { createPublicClient, http, parseAbi, zeroAddress, type Address } from 'viem';
import {
  marketCheckRequest,
  marketNetworks,
  type MarketCheckRequest,
  type MarketNetwork,
} from '@sentinel/shared';
import {
  evaluateMarket,
  MarketUnavailable,
  quoteSizes,
  type FeedReading,
  type MarketSnapshot,
} from './policy.js';

const contracts = {
  'hedera:testnet': {
    rpc: 'https://testnet.hashio.io/api',
    factory: '0.0.9959',
    router: '0.0.19264',
    hbar: '0x59bc155eb6c6c415fe43255af66ecf0523c92b4a',
    usdc: '0xb632a7e7e02d76c0ce99d9c62c7a2d1b5f92b6b5',
  },
  'hedera:mainnet': {
    rpc: 'https://mainnet.hashio.io/api',
    factory: '0.0.1062784',
    router: '0.0.3045981',
    hbar: '0xaf685fb45c12b92b5054ccb9313e135525f9b5d5',
    usdc: '0x2b358642c7c37b6e400911e4fe41770424a7349f',
  },
} as const;

export function tokenAddress(id: string): Address {
  // Every configured token and numbered deployment here has shard and realm zero.
  return ('0x' + BigInt(id.slice(4)).toString(16).padStart(40, '0')) as Address;
}
const abi = parseAbi([
  'function getPair(address,address) view returns (address)',
  'function getAmountsOut(uint256,address[]) view returns (uint256[])',
  'function getReserves() view returns (uint112,uint112,uint32)',
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function latestRoundData() view returns (uint80,int256,uint256,uint256,uint80)',
  'function decimals() view returns (uint8)',
]);

async function readSnapshot(
  request: MarketCheckRequest,
  rpcUrl: string | undefined,
  historicBlock?: bigint,
): Promise<MarketSnapshot> {
  const config = contracts[request.network];
  const tokens = marketNetworks[request.network];
  const client = createPublicClient({
    transport: http(rpcUrl ?? configuredRpc(request.network) ?? config.rpc, {
      timeout: 12_000,
      retryCount: 1,
    }),
  });
  const [actualChain, block] = await Promise.all([
    client.getChainId(),
    client.getBlock(
      historicBlock === undefined ? { blockTag: 'latest' } : { blockNumber: historicBlock },
    ),
  ]);
  if (actualChain !== tokens.chainId || block.number === null || !block.hash) {
    throw new MarketUnavailable(
      'QUOTE_FAILED',
      'RPC chain or block does not match the requested network.',
    );
  }
  const blockNumber = block.number;
  const timestamp = Number(block.timestamp);
  const whbar = tokenAddress(tokens.whbar),
    usdc = tokenAddress(tokens.usdc);
  const path = request.tokenIn === '0.0.0' ? [whbar, usdc] : [usdc, whbar];
  const pool = await client.readContract({
    address: tokenAddress(config.factory),
    abi,
    functionName: 'getPair',
    args: [whbar, usdc],
    blockNumber,
  });
  if (pool === zeroAddress) {
    throw new MarketUnavailable(
      'INSUFFICIENT_LIQUIDITY',
      'No direct SaucerSwap V1 pool for ' +
        tokens.whbar +
        ' / ' +
        tokens.usdc +
        ' on ' +
        request.network +
        ' at block ' +
        blockNumber +
        '.',
    );
  }
  const [reserves, token0, token1, whbarDecimals, usdcDecimals] = await Promise.all([
    client.readContract({ address: pool, abi, functionName: 'getReserves', blockNumber }),
    client.readContract({ address: pool, abi, functionName: 'token0', blockNumber }),
    client.readContract({ address: pool, abi, functionName: 'token1', blockNumber }),
    client.readContract({ address: whbar, abi, functionName: 'decimals', blockNumber }),
    client.readContract({ address: usdc, abi, functionName: 'decimals', blockNumber }),
  ]);
  if (
    ![token0.toLowerCase(), token1.toLowerCase()].every((t) => path.some((p) => p === t)) ||
    whbarDecimals !== 8 ||
    usdcDecimals !== 6 ||
    token0 === token1
  ) {
    throw new MarketUnavailable('QUOTE_FAILED', 'Unexpected assets in the reported pool.');
  }
  const inputReserve = token0.toLowerCase() === path[0] ? reserves[0] : reserves[1];
  if (reserves[0] === 0n || reserves[1] === 0n)
    throw new MarketUnavailable('INSUFFICIENT_LIQUIDITY', 'The direct pool is empty.');

  async function readFeed(address: Address): Promise<FeedReading> {
    const [round, decimals] = await Promise.all([
      client.readContract({ address, abi, functionName: 'latestRoundData', blockNumber }),
      client.readContract({ address, abi, functionName: 'decimals', blockNumber }),
    ]);
    const [roundId, answer, , updatedAt, answeredInRound] = round;
    if (
      answer <= 0n ||
      roundId === 0n ||
      answeredInRound < roundId ||
      updatedAt <= 0n ||
      updatedAt > block.timestamp ||
      decimals > 18
    ) {
      throw new MarketUnavailable(
        'ORACLE_STALE',
        'Invalid Chainlink observation for ' + address + '.',
      );
    }
    return { address, decimals, answer, updatedAt: Number(updatedAt), cadence: 86_400 };
  }
  const [hbar, usdcFeed] = await Promise.all([readFeed(config.hbar), readFeed(config.usdc)]);
  const quotes = [];
  for (const input of quoteSizes(request)) {
    const outputs = await client.readContract({
      address: tokenAddress(config.router),
      abi,
      functionName: 'getAmountsOut',
      args: [input, path],
      blockNumber,
    });
    if (outputs.length !== 2 || outputs[0] !== input || outputs[1] === undefined) {
      throw new MarketUnavailable(
        'QUOTE_FAILED',
        'Router response does not match the requested path and size.',
      );
    }
    quotes.push({ input, output: outputs[1] });
  }
  return {
    block: blockNumber,
    blockHash: block.hash,
    timestamp,
    pool,
    inputReserve,
    hbar,
    usdc: usdcFeed,
    quotes,
  };
}

async function snapshotOrUnavailable(request: MarketCheckRequest, rpcUrl?: string, block?: bigint) {
  try {
    return await readSnapshot(request, rpcUrl, block);
  } catch (error) {
    if (error instanceof MarketUnavailable) throw error;
    // Upstream errors may contain authenticated RPC URLs. Keep the caller-facing text clean.
    throw new MarketUnavailable(
      'QUOTE_FAILED',
      'Could not read the pinned pool, router and oracle state.',
    );
  }
}

// Server-side entry point. The payment handler owns mode and supplies it after settlement.
export async function runMarketCheck(input: unknown, mode: 'sample' | 'paid', rpcUrl?: string) {
  const request = marketCheckRequest.parse(input);
  const snapshot = await snapshotOrUnavailable(request, rpcUrl);
  return evaluateMarket(request, snapshot, mode, Math.floor(Date.now() / 1000));
}

// Separate research entry point. Historic reports carry the original block time and expire there.
export async function replayMarketCheck(input: unknown, block: bigint, rpcUrl?: string) {
  const request = marketCheckRequest.parse(input);
  const snapshot = await snapshotOrUnavailable(request, rpcUrl, block);
  return evaluateMarket(request, snapshot, 'sample', snapshot.timestamp);
}

function configuredRpc(network: MarketNetwork) {
  return network === 'hedera:testnet'
    ? process.env.HEDERA_TESTNET_RPC_URL
    : process.env.HEDERA_MAINNET_RPC_URL;
}

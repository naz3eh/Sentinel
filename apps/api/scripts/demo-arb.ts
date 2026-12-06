// Testnet pool maintenance: sell just enough Circle USDC into the SaucerSwap V1 WHBAR/USDC pool to
// bring its price back within --target-bps (default 300) of Chainlink HBAR/USD ÷ USDC/USD.
//
//   pnpm demo:arb [--target-bps 300] [--yes]
//
// The test buyer (examples/.env BUYER_ACCOUNT_ID / BUYER_KEY) trades, NEVER the treasury trader. The
// swap is published on the HCS audit topic as a team swap_result (counterparty = the test buyer,
// team: true), so it is never mistaken for treasury trading or revenue. DRY RUN unless --yes:
// without it, nothing is approved, signed or published. Never prints key material.
//
// Uses the same router, allowance and fill reconciliation as the treasury (src/treasury/chain.ts).
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import { createPublicClient, http, parseAbi } from 'viem';
import { CheckReport, policyVersionFor, serializeHcsEvent } from '@sentinel/shared';
import { hashscanTopicUrl, hashscanTxUrl } from '@sentinel/shared/mirror';
import { createHederaClient } from '../src/hedera/client.js';
import { swapResultEvent } from '../src/hedera/events.js';
import { createPublisher } from '../src/hedera/publisher.js';
import { runMarketCheck, tokenAddress } from '../src/markets/check.js';
import { chainPorts, lookupApproval, lookupFill } from '../src/treasury/chain.js';
import { routerId, tokens } from '../src/treasury/policy.js';
import { fail, flag, loadScriptConfig, option } from './_common.js';

const NETWORK = 'hedera:testnet' as const;
const FACTORY = '0.0.9959';
const FEE_BPS = 30n; // SaucerSwap V1 LP fee
const SLIPPAGE_BPS = 50n;
const FEE_CAP = 300_000_000n; // 3 HBAR per transaction, at most

const config = loadScriptConfig(['operatorId', 'operatorKey', 'hcsTopicId']);
if (config.network !== NETWORK) fail(`testnet only (got ${config.network})`);
const examplesEnv = fileURLToPath(new URL('../../../examples/.env', import.meta.url));
let buyer: Record<string, string | undefined>;
try {
  buyer = parseEnv(readFileSync(examplesEnv, 'utf8'));
} catch {
  fail(`missing ${examplesEnv} (BUYER_ACCOUNT_ID, BUYER_KEY)`);
}
const account = buyer.BUYER_ACCOUNT_ID?.trim();
const key = buyer.BUYER_KEY?.trim();
if (!account || !/^0\.0\.\d+$/.test(account) || !key)
  fail('set BUYER_ACCOUNT_ID and BUYER_KEY in examples/.env');
const traderEnv = (() => {
  try {
    return parseEnv(
      readFileSync(fileURLToPath(new URL('../.env.trader', import.meta.url)), 'utf8'),
    );
  } catch {
    return {} as Record<string, string | undefined>;
  }
})();
if (traderEnv.TRADER_ACCOUNT_ID?.trim() === account)
  fail('the arbitrage must not run from the trader account');
const targetBps = BigInt(option('--target-bps') ?? '300');
if (targetBps < 10n || targetBps > 900n) fail('--target-bps must be between 10 and 900');

// 1. Oracle reference and current deviation, from the real market check (1 HBAR mark, sample mode).
const mark = await runMarketCheck(
  {
    requestId: `arb-mark-${Date.now()}`,
    network: NETWORK,
    tokenIn: '0.0.0',
    tokenOut: tokens.usdc,
    amountIn: '100000000',
  },
  'sample',
);
const feed = (pair: string) => mark.oracle.feeds.find((f) => f.pair === pair)!;
const ref = Number(feed('HBAR/USD').price) / Number(feed('USDC/USD').price);

// 2. Pool reserves (looked up through the factory, never hardcoded).
const rpc = createPublicClient({
  transport: http(process.env.HEDERA_TESTNET_RPC_URL || 'https://testnet.hashio.io/api', {
    timeout: 12_000,
  }),
});
const abi = parseAbi([
  'function getPair(address,address) view returns (address)',
  'function getReserves() view returns (uint112,uint112,uint32)',
  'function token0() view returns (address)',
]);
const usdcAddr = tokenAddress(tokens.usdc);
const pair = await rpc.readContract({
  address: tokenAddress(FACTORY),
  abi,
  functionName: 'getPair',
  args: [tokenAddress(tokens.whbar), usdcAddr],
});
const [[r0, r1], token0] = await Promise.all([
  rpc.readContract({ address: pair, abi, functionName: 'getReserves' }),
  rpc.readContract({ address: pair, abi, functionName: 'token0' }),
]);
const usdcFirst = token0.toLowerCase() === usdcAddr.toLowerCase();
const U = usdcFirst ? r0 : r1; // micro-USDC
const H = usdcFirst ? r1 : r0; // tinybar (WHBAR, 8 dp)

// Deviation as the check measures it: the 1-HBAR quote (fee included) vs the oracle ratio.
const quote1 = (u: bigint, h: bigint) =>
  Number(
    (100_000_000n * (10_000n - FEE_BPS) * u) / (h * 10_000n + 100_000_000n * (10_000n - FEE_BPS)),
  ) / 1e6;
const devBps = (u: bigint, h: bigint) => (1 - quote1(u, h) / ref) * 10_000;
const after = (dU: bigint) => {
  const inFee = dU * (10_000n - FEE_BPS);
  const out = (inFee * H) / (U * 10_000n + inFee);
  return { out, u: U + dU, h: H - out };
};
const now = devBps(U, H);
console.log(
  `pool ${pair}: ${Number(U) / 1e6} USDC / ${Number(H) / 1e8} WHBAR | 1-HBAR quote ${quote1(U, H).toFixed(6)} | ` +
    `oracle ${ref.toFixed(6)} | deviation ${now.toFixed(0)} bps (check says ${mark.oracleDeviationBps})`,
);
if (now <= Number(targetBps)) {
  console.log(`already within ${targetBps} bps: nothing to do`);
  process.exit(0);
}
if (now < 0) fail('the pool is ABOVE the oracle; this script only sells USDC into a cheap pool');
// Smallest dU (micro-USDC) that reaches the target, by bisection.
let lo = 0n,
  hi = U * 2n;
while (hi - lo > 1n) {
  const mid = (lo + hi) / 2n;
  const a = after(mid);
  if (devBps(a.u, a.h) > Number(targetBps)) lo = mid;
  else hi = mid;
}
const dU = ((hi + 9_999n) / 10_000n) * 10_000n; // round up to 0.01 USDC
const plan = after(dU);
const minOut = (plan.out * (10_000n - SLIPPAGE_BPS)) / 10_000n;
console.log(
  `plan: sell ${Number(dU) / 1e6} USDC -> ~${(Number(plan.out) / 1e8).toFixed(4)} HBAR (min ${(Number(minOut) / 1e8).toFixed(4)}); ` +
    `new 1-HBAR quote ${quote1(plan.u, plan.h).toFixed(6)}, deviation ~${devBps(plan.u, plan.h).toFixed(0)} bps; ` +
    `WHBAR reserve after ${(Number(plan.h) / 1e8).toFixed(1)} (1% depth ${(Number(plan.h) / 1e10).toFixed(2)} HBAR)`,
);

// 3. The buyer must hold the USDC.
const mirror = config.mirrorNodeUrl;
const tok = (await (
  await fetch(`${mirror}/api/v1/accounts/${account}/tokens?token.id=${tokens.usdc}`)
).json()) as {
  tokens?: { balance: number }[];
};
const bal = tok.tokens?.[0] ? BigInt(tok.tokens[0].balance) : undefined;
console.log(
  `trader of this swap: test buyer ${account} (team) | Circle USDC ${bal === undefined ? 'NOT ASSOCIATED' : Number(bal) / 1e6}`,
);
if (bal === undefined || bal < dU)
  fail(`${account} needs at least ${Number(dU) / 1e6} Circle USDC (${tokens.usdc})`);
if (!flag('--yes')) {
  console.log(
    'dry run: re-run with --yes to approve the router for exactly this amount, swap, and log a team swap_result',
  );
  process.exit(0);
}

// 4. Execute: exact allowance -> swap -> reconcile from the mirror -> team swap_result on HCS.
const client = createHederaClient({ network: NETWORK, operatorId: account, operatorKey: key });
const ports = chainPorts(account, client, FEE_CAP, process.env.HEDERA_TESTNET_RPC_URL || undefined);
const wait = async <T>(f: () => Promise<T | null>, what: string): Promise<T> => {
  for (let i = 0; i < 40; i++) {
    const r = await f();
    if (r) return r;
    await new Promise((s) => setTimeout(s, 3000));
  }
  return fail(`${what}: no receipt on the mirror after 2 minutes`);
};
const approval = await ports.prepareAllowance(dU);
await approval.send();
const ar = await wait(() => lookupApproval(account, approval.id), 'allowance');
console.log(`allowance ${ar.result}: ${hashscanTxUrl(NETWORK, approval.id)}`);
if (ar.result !== 'SUCCESS') fail('allowance failed');

const swapReport = CheckReport.parse(
  await runMarketCheck(
    {
      requestId: `pool-maint-${Date.now()}`,
      network: NETWORK,
      tokenIn: tokens.usdc,
      tokenOut: '0.0.0',
      amountIn: dU.toString(),
    },
    'sample',
  ),
);
const deadline = Math.floor(Date.now() / 1000) + 120;
const swap = await ports.prepare(swapReport, minOut, deadline);
await swap.send();
const fill = await wait(
  () =>
    lookupFill(account, {
      id: swap.id,
      input: dU.toString(),
      sellHbar: false,
      feeCap: FEE_CAP.toString(),
      minOut: minOut.toString(),
      deadline,
      report: swapReport,
    }),
  'swap',
);
console.log(
  `swap ${fill.result}: ${hashscanTxUrl(NETWORK, swap.id)} | spent ${Number(fill.spent) / 1e6} USDC, received ${Number(fill.received) / 1e8} HBAR, fee ${Number(fill.fee) / 1e8} HBAR`,
);
if (fill.status !== 'filled') fail('swap did not fill; nothing logged');

const event = swapResultEvent(
  {
    requestId: swapReport.requestId,
    tokenIn: { id: tokens.usdc, decimals: 6 },
    amountIn: dU.toString(),
    expectedOut: swapReport.expectedOutput,
    receivedOut: fill.received,
    txId: swap.id,
    reportHash: swapReport.reportHash,
    policyVersion: policyVersionFor(NETWORK),
    counterparty: { id: account, team: true },
    feeTinybars: fill.fee,
    reasonCode: 'OK',
  },
  config,
);
console.log('swap_result (team, pool maintenance):', serializeHcsEvent(event));
const receipt = await createPublisher(config).publish(event);
console.log(
  `published: topic ${receipt.topicId} seq ${receipt.sequenceNumber} ${hashscanTopicUrl(NETWORK, receipt.topicId)}`,
);
void routerId;
client.close();
process.exit(0);

// ENS records for Sentinel on Sepolia. Needs NO key: the name (sentinel-check.eth) is owned and
// edited by Nazeeh in the ENS app (default public resolver). This script only:
//   1. prints the exact text records (key -> value) to paste into the ENS app, and
//   2. with --verify, reads every record back through the Universal Resolver (viem) and validates it,
//      including the HBAR address record (coin type 3030) as the seller.
//
//   pnpm --filter @sentinel/api run script ens-records --api-url https://<api> [--name sentinel-check.eth] [--verify]
//
// Records are untrusted input when read: URLs must be https without credentials, Hedera IDs must be
// exactly 0.0.<digits>, values are length-capped.
import { createPublicClient, http } from 'viem';
import { sepolia } from 'viem/chains';
import { normalize } from 'viem/ens';
import { fail, flag, loadScriptConfig, option } from './_common.js';

const config = loadScriptConfig();
const name = normalize(option('--name') || process.env.ENS_NAME || 'sentinel-check.eth');
const apiArg = option('--api-url');
if (!apiArg) fail('pass --api-url https://<deployed API base URL>');
let api: URL;
try {
  api = new URL(apiArg);
} catch {
  fail(`--api-url is not a URL: ${apiArg}`);
}
if (api.protocol !== 'https:' || api.username || api.password)
  fail('--api-url must be https, without credentials');
const base = api.origin + api.pathname.replace(/\/+$/, '');
const seller = config.sellerAccountId;
if (!seller || !config.hcsTopicId)
  fail('root .env needs the seller (SELLER_ACCOUNT_ID or HEDERA_OPERATOR_ID) and HCS_TOPIC_ID');

const records: [string, string][] = [
  [
    'description',
    'Sentinel: paid pre-trade check for HBAR<->USDC on SaucerSwap (Hedera testnet). Pay 0.01 USDC over x402; every decision and sale is logged on HCS.',
  ],
  [
    'agent-context',
    JSON.stringify({
      service: 'sentinel',
      v: 1,
      desc: 'Paid pre-trade check for HBAR<->USDC on SaucerSwap (Hedera testnet)',
      network: config.network,
      pay: 'x402',
    }),
  ],
  ['agent-endpoint[mcp]', `${base}/mcp`],
  ['agent-endpoint[http]', `${base}/v1/check`],
  ['url', base],
  ['com.sentinel.price', `${config.priceUsdc} USDC (${config.paymentUsdcTokenId})`],
  ['com.sentinel.seller', seller],
  ['com.sentinel.hcs-topic', config.hcsTopicId],
  ['com.sentinel.network', config.network],
];

console.log(`Text records for ${name} (paste into the ENS app, save in one transaction):\n`);
for (const [k, v] of records) console.log(`${k}\n  ${v}\n`);
console.log(
  `Address record: HBAR (coin type 3030) = ${seller}  (already set by Nazeeh; must equal com.sentinel.seller)`,
);

if (!flag('--verify')) process.exit(0);

const rpc = process.env.SEPOLIA_RPC_URL || 'https://ethereum-sepolia-rpc.publicnode.com';
const c = createPublicClient({ chain: sepolia, transport: http(rpc, { timeout: 20_000 }) });
console.log(`\nVerifying ${name} on Sepolia through the Universal Resolver...`);
let bad = 0;
for (const [k, want] of records) {
  const got = await c.getEnsText({ name, key: k });
  const ok = got === want;
  if (!ok) bad++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${k}${ok ? '' : `: got ${JSON.stringify(got)}`}`);
}
const coin = await c.getEnsAddress({ name, coinType: 3030n });
const m = coin && /^0x([0-9a-fA-F]{8})([0-9a-fA-F]{16})([0-9a-fA-F]{16})$/.exec(coin);
const hbar =
  m && BigInt('0x' + m[1]) === 0n && BigInt('0x' + m[2]) === 0n
    ? `0.0.${BigInt('0x' + m[3])}`
    : null;
const hbarOk = hbar !== null && /^0\.0\.\d+$/.test(hbar) && hbar === seller;
if (!hbarOk) bad++;
console.log(
  `${hbarOk ? 'ok  ' : 'FAIL'} HBAR address (3030) = ${hbar ?? coin ?? 'unset'}${hbarOk ? '' : ` (want ${seller})`}`,
);
console.log(bad ? `\n${bad} record(s) missing or different` : '\nall records resolve and match');
process.exit(bad ? 1 : 0);

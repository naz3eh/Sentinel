// Associates TRADER_ACCOUNT_ID with testnet Circle USDC 0.0.429274, signed with TRADER_KEY.
//
//   pnpm demo:associate          # dry run: checks the mirror and prints what it would do
//   pnpm demo:associate --yes    # SUBMITS one TokenAssociateTransaction (costs ~0.05 HBAR)
//
// Reads apps/api/.env.trader (or TRADER_ENV_FILE). A no-op when the mirror already shows the
// association. Never prints the key.
import { TokenAssociateTransaction } from '@hiero-ledger/sdk';
import { HederaEntityId } from '@sentinel/shared';
import { hashscanAccountUrl, hashscanTxUrl } from '@sentinel/shared/mirror';
import { createHederaClient, parseOperatorKey } from '../src/hedera/client.js';
import { loadTraderEnv } from '../src/treasury/env.js';
import { network, tokens } from '../src/treasury/policy.js';

const MIRROR = 'https://testnet.mirrornode.hedera.com/api/v1';

function fail(msg: string): never {
  console.error('error: ' + msg);
  process.exit(1);
}
async function mirror<T>(path: string): Promise<T | null> {
  const res = await fetch(MIRROR + path, { signal: AbortSignal.timeout(10000), redirect: 'error' });
  if (res.status === 404) return null;
  if (!res.ok) fail('mirror returned HTTP ' + res.status);
  return (await res.json()) as T;
}

try {
  loadTraderEnv();
} catch (e) {
  fail((e as Error).message);
}
const account = process.env.TRADER_ACCOUNT_ID;
const key = process.env.TRADER_KEY;
const missing = [!account && 'TRADER_ACCOUNT_ID', !key && 'TRADER_KEY'].filter(Boolean);
if (missing.length) fail('set ' + missing.join(' and ') + ' in apps/api/.env.trader');
if (!HederaEntityId.safeParse(account).success) fail('TRADER_ACCOUNT_ID is not a 0.0.N account ID');
let publicKey: string;
try {
  publicKey = parseOperatorKey(key!, 'TRADER_KEY').publicKey.toStringRaw();
} catch (e) {
  fail((e as Error).message);
}

const info = await mirror<{ key: { _type: string; key: string } | null; deleted: boolean }>(
  '/accounts/' + account,
);
if (!info || info.deleted) fail(account + ' does not exist on testnet');
if (
  info.key &&
  ['ED25519', 'ECDSA_SECP256K1'].includes(info.key._type) &&
  info.key.key.toLowerCase() !== publicKey.toLowerCase()
)
  fail("TRADER_KEY does not match the account's key on the mirror; nothing submitted");

const rows = await mirror<{ tokens: { token_id: string }[] }>(
  '/accounts/' + account + '/tokens?token.id=' + tokens.usdc,
);
console.log('account  ' + hashscanAccountUrl(network, account!));
if (rows?.tokens.some((t) => t.token_id === tokens.usdc)) {
  console.log(account + ' is already associated with ' + tokens.usdc + '; nothing submitted.');
  process.exit(0);
}
if (!process.argv.slice(2).includes('--yes')) {
  console.log(
    'Dry run: ' + account + ' is not associated with ' + tokens.usdc + ' (Circle USDC, testnet).',
  );
  console.log('Re-run with --yes to submit one TokenAssociateTransaction signed by TRADER_KEY.');
  process.exit(0);
}

const client = createHederaClient({ network, operatorId: account, operatorKey: key });
try {
  const response = await new TokenAssociateTransaction()
    .setAccountId(account!)
    .setTokenIds([tokens.usdc])
    .execute(client);
  const receipt = await response.getReceipt(client);
  console.log('associated ' + account + ' with ' + tokens.usdc + ': ' + receipt.status.toString());
  console.log('transaction  ' + hashscanTxUrl(network, response.transactionId.toString()));
} finally {
  client.close();
}

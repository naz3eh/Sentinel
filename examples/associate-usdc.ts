// Associate your testnet account with SaucerSwap test USDC 0.0.5449, so it can hold and pay it.
//
//   npm run associate
//
// COSTS A LITTLE TESTNET HBAR (one TokenAssociateTransaction) unless the association already
// exists: the mirror node is checked first and nothing is submitted if it does.
// Reads ONLY ./.env next to this file (BUYER_ACCOUNT_ID, BUYER_KEY). Never prints the key.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AccountId, Client, TokenAssociateTransaction, type PrivateKey } from '@hiero-ledger/sdk';
import { MIRROR_URL, USDC, hashscanTxUrl, parseKey } from './buy-a-check.js';

const ENV_PATH = fileURLToPath(new URL('./.env', import.meta.url));

function fail(msg: string): never {
  console.error(`error: ${msg}`);
  process.exit(1);
}

if (existsSync(ENV_PATH)) process.loadEnvFile(ENV_PATH);
const accountId = process.env.BUYER_ACCOUNT_ID?.trim() ?? '';
const rawKey = process.env.BUYER_KEY ?? '';
if (!accountId || !rawKey.trim()) {
  fail('BUYER_ACCOUNT_ID and BUYER_KEY must be set. Copy .env.example to .env and fill it in.');
}
if (!/^0\.0\.[0-9]+$/.test(accountId)) fail(`BUYER_ACCOUNT_ID must look like 0.0.1234567`);

let key: PrivateKey;
try {
  key = parseKey(rawKey);
} catch (err) {
  fail((err as Error).message);
}

const res = await fetch(`${MIRROR_URL}/api/v1/accounts/${accountId}/tokens?token.id=${USDC}`, {
  signal: AbortSignal.timeout(10_000),
});
if (res.status === 404) fail(`${accountId} was not found on testnet. Check BUYER_ACCOUNT_ID.`);
if (!res.ok) fail(`the mirror node answered HTTP ${res.status}; try again shortly`);
const { tokens = [] } = (await res.json()) as { tokens?: { token_id: string }[] };
if (tokens.some((t) => t.token_id === USDC)) {
  console.log(`${accountId} is already associated with USDC ${USDC}; nothing submitted.`);
  process.exit(0);
}

const client = Client.forTestnet().setOperator(AccountId.fromString(accountId), key);
try {
  const tx = await new TokenAssociateTransaction()
    .setAccountId(accountId)
    .setTokenIds([USDC])
    .execute(client);
  const receipt = await tx.getReceipt(client);
  console.log(`associated ${accountId} with USDC ${USDC}: ${receipt.status.toString()}`);
  console.log(hashscanTxUrl(tx.transactionId.toString()));
} catch (err) {
  fail(`association failed: ${(err as Error).message}`);
} finally {
  client.close();
}

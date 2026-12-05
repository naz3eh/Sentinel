// Read-only check of the operator account against the mirror node. Submits nothing.
//
//   pnpm --filter @sentinel/api run script verify-operator
//   (or, from apps/api: pnpm exec tsx scripts/verify-operator.ts)
//
// Prints the HBAR balance, whether HEDERA_OPERATOR_KEY matches the account's key on the mirror,
// and whether the account is associated with USDC. Exits 1 on a key mismatch.
import { hashscanAccountUrl } from '@sentinel/shared/mirror';
import { parseOperatorKey } from '../src/hedera/client.js';
import {
  USDC_TESTNET,
  fail,
  isAssociated,
  loadScriptConfig,
  mirrorGet,
  type MirrorAccount,
} from './_common.js';

const config = loadScriptConfig(['operatorId', 'operatorKey']);
const operatorId = config.operatorId!;
const usdc = config.usdcTokenId ?? USDC_TESTNET;

const account = await mirrorGet<MirrorAccount>(config, `/api/v1/accounts/${operatorId}`).catch(
  (err: Error) => fail(err.message),
);
if (!account) fail(`account ${operatorId} not found on ${config.mirrorNodeUrl}`);

let localPub: string;
try {
  localPub = parseOperatorKey(config.operatorKey!).publicKey.toStringRaw();
} catch (err) {
  fail((err as Error).message);
}

const hbar = (account.balance.balance / 1e8).toFixed(8);
const mirrorKey = account.key?.key ?? '';
const keyMatches = mirrorKey.toLowerCase() === localPub.toLowerCase();
const associated = await isAssociated(config, operatorId, usdc);

console.log(`account        ${operatorId} (${config.network})`);
console.log(`HBAR balance   ${hbar} HBAR (${account.balance.balance} tinybars)`);
console.log(`mirror key     ${account.key?._type ?? 'none'} ${mirrorKey}`);
console.log(
  `.env key       ${keyMatches ? 'MATCHES the account key' : 'DOES NOT MATCH the account key'}`,
);
console.log(`USDC ${usdc}  ${associated ? 'associated' : 'NOT associated (run associate-usdc)'}`);
console.log(`HashScan       ${hashscanAccountUrl(config.network, operatorId)}`);
if (!keyMatches) process.exit(1);

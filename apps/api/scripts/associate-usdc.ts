// SUBMITS A TRANSACTION (costs HBAR) unless the association already exists.
//
//   pnpm --filter @sentinel/api run script associate-usdc
//   (or, from apps/api: pnpm exec tsx scripts/associate-usdc.ts)
//
// Associates the operator with the payment USDC (PAYMENT_USDC_TOKEN_ID; 0.0.5449 on testnet). Checks the mirror
// first and exits 0 without submitting if the association is already there.
import { TokenAssociateTransaction } from '@hiero-ledger/sdk';
import { hashscanAccountUrl, hashscanTxUrl } from '@sentinel/shared/mirror';
import { createHederaClient } from '../src/hedera/client.js';
import { isAssociated, loadScriptConfig } from './_common.js';

const config = loadScriptConfig(['operatorId', 'operatorKey']);
const operatorId = config.operatorId!;
const usdc = config.paymentUsdcTokenId;

if (await isAssociated(config, operatorId, usdc)) {
  console.log(`${operatorId} is already associated with ${usdc}; nothing submitted.`);
  console.log(`HashScan  ${hashscanAccountUrl(config.network, operatorId)}`);
  process.exit(0);
}

const client = createHederaClient(config);
try {
  const response = await new TokenAssociateTransaction()
    .setAccountId(operatorId)
    .setTokenIds([usdc])
    .execute(client);
  const receipt = await response.getReceipt(client);
  console.log(`associated ${operatorId} with ${usdc}: ${receipt.status.toString()}`);
  console.log(`transaction  ${hashscanTxUrl(config.network, response.transactionId.toString())}`);
  console.log(`account      ${hashscanAccountUrl(config.network, operatorId)}`);
} finally {
  client.close();
}

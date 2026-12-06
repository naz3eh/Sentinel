// SPENDS 0.003 TESTNET CIRCLE USDC from the operator. One manual paid call to Vouch
// (usevouch.fly.dev, vouch.eth; NOT a team account), to see the real response, and logs exactly one
// input_expense event (team: false, txId from the payment) to HCS_TOPIC_ID.
//
//   pnpm --filter @sentinel/api run script buy-vouch-once [--pair HBAR-USDC] [--yes]
//
// Without --yes it stops after showing the 402 it would pay. Before signing it checks that the
// offer is exactly: hedera:testnet, exact scheme, Circle USDC 0.0.429274, 3000 raw (0.003 USDC),
// payTo 0.0.11726403. Anything else is refused. Never prints key material.
import { x402Client } from '@x402/core/client';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import type { PaymentRequired } from '@x402/core/types';
import { createClientHederaSigner } from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import { serializeHcsEvent } from '@sentinel/shared';
import { hashscanTopicUrl, hashscanTxUrl, toMirrorTxId } from '@sentinel/shared/mirror';
import { parseOperatorKey } from '../src/hedera/client.js';
import { inputExpenseEvent } from '../src/hedera/events.js';
import { createPublisher } from '../src/hedera/publisher.js';
import { fail, flag, loadScriptConfig, option } from './_common.js';

const EXPECTED = {
  network: 'hedera:testnet',
  scheme: 'exact',
  asset: '0.0.429274',
  amount: '3000',
  payTo: '0.0.11726403',
} as const;

const config = loadScriptConfig(['operatorId', 'operatorKey', 'hcsTopicId']);
if (config.network !== EXPECTED.network) fail(`this script is testnet-only (got ${config.network})`);
const pair = option('--pair') ?? 'HBAR-USDC';
if (!/^[A-Z]{2,6}-[A-Z]{2,6}$/.test(pair)) fail(`bad pair ${pair}`);
const url = `https://usevouch.fly.dev/v1/price?pair=${pair}`;

const first = await fetch(url, { signal: AbortSignal.timeout(20_000) });
if (first.status !== 402) fail(`expected 402 from ${url}, got ${first.status}`);
const header = first.headers.get('PAYMENT-REQUIRED');
if (!header) fail('402 without a PAYMENT-REQUIRED header');
const offer: PaymentRequired = decodePaymentRequiredHeader(header);
const match = offer.accepts.filter(
  (a) =>
    a.network === EXPECTED.network &&
    a.scheme === EXPECTED.scheme &&
    a.asset === EXPECTED.asset &&
    a.amount === EXPECTED.amount &&
    a.payTo === EXPECTED.payTo,
);
if (match.length !== 1) {
  console.error('offer:', JSON.stringify(offer.accepts, null, 2));
  fail('the 402 does not match the expected price, asset and payTo; refusing to pay');
}
console.log(`offer ok: 0.003 USDC (${EXPECTED.asset}) to ${EXPECTED.payTo} for ${url}`);
if (!flag('--yes')) {
  console.log('dry run: pass --yes to pay');
  process.exit(0);
}

const signer = createClientHederaSigner(config.operatorId!, parseOperatorKey(config.operatorKey!), {
  network: EXPECTED.network,
});
const client = new x402Client().register(EXPECTED.network, new ExactHederaScheme(signer));
// Only the one validated requirement is offered, so the client cannot pick anything else.
const payload = await client.createPaymentPayload({ ...offer, accepts: match });
const paid = await fetch(url, {
  headers: { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(payload) },
  signal: AbortSignal.timeout(60_000),
});
const text = await paid.text();
console.log(`status ${paid.status}`);
console.log('response body:', text);
const pr = paid.headers.get('PAYMENT-RESPONSE');
if (!pr) fail('no PAYMENT-RESPONSE header: nothing settled, no expense logged');
const settle = decodePaymentResponseHeader(pr);
console.log('settlement:', JSON.stringify(settle));
if (!settle.success || !settle.transaction) fail('settlement not successful: no expense logged');
console.log(`HashScan: ${hashscanTxUrl(EXPECTED.network, settle.transaction)}`);
console.log(`mirror:   ${config.mirrorNodeUrl}/api/v1/transactions/${toMirrorTxId(settle.transaction)}`);

let body: unknown = text;
try {
  body = JSON.parse(text);
} catch {
  // Keep the raw text; it is still hashed into the event.
}
const event = inputExpenseEvent(
  {
    requestId: `input-vouch-${Date.now()}`,
    amount: EXPECTED.amount,
    asset: EXPECTED.asset,
    decimals: 6,
    provider: url,
    txId: settle.transaction,
    settlementId: settle.transaction,
    policyVersion: 'v1-direct-1-testnet',
    providerResponse: body,
    counterparty: { id: EXPECTED.payTo, team: false },
  },
  config,
);
console.log('input_expense:', serializeHcsEvent(event));
const publisher = createPublisher(config);
const receipt = await publisher.publish(event);
console.log(
  `published: topic ${receipt.topicId} seq ${receipt.sequenceNumber} ${hashscanTopicUrl(EXPECTED.network, receipt.topicId)}`,
);
process.exit(0);

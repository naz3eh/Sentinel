// SPENDS 0.01 TEST HBAR. One manual paid call to oracle7.lien.eth, to see the real response.
//
//   pnpm --filter @sentinel/api run script buy-oracle7-once [--pair HBAR-USD] [--yes]
//
// Without --yes it stops after showing the 402 it would pay. Before signing it checks that the
// offer is exactly: hedera:testnet, exact scheme, HBAR (0.0.0), 1,000,000 tinybars, payTo
// 0.0.11716440. Anything else is refused. Prints the response body, the settlement and HashScan
// links. Never prints key material.
import { x402Client } from '@x402/core/client';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import type { PaymentRequired } from '@x402/core/types';
import { createClientHederaSigner } from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import { hashscanTxUrl, toMirrorTxId } from '@sentinel/shared/mirror';
import { parseOperatorKey } from '../src/hedera/client.js';
import { fail, flag, loadScriptConfig, option } from './_common.js';

const EXPECTED = {
  network: 'hedera:testnet',
  scheme: 'exact',
  asset: '0.0.0',
  amount: '1000000',
  payTo: '0.0.11716440',
} as const;

const config = loadScriptConfig(['operatorId', 'operatorKey']);
if (config.network !== EXPECTED.network) fail(`this script is testnet-only (got ${config.network})`);
const pair = option('--pair') ?? 'HBAR-USD';
if (!/^[A-Z]{2,6}-[A-Z]{2,6}$/.test(pair)) fail(`bad pair ${pair}`);
const url = `https://oracle7-production.up.railway.app/quote/${pair}`;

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
console.log(`offer ok: ${EXPECTED.amount} tinybars (0.01 HBAR) to ${EXPECTED.payTo} for ${url}`);
if (!flag('--yes')) {
  console.log('dry run: pass --yes to pay');
  process.exit(0);
}

const signer = createClientHederaSigner(
  config.operatorId!,
  parseOperatorKey(config.operatorKey!),
  { network: EXPECTED.network },
);
const client = new x402Client().register(EXPECTED.network, new ExactHederaScheme(signer));
// Only the one validated requirement is offered to the client, so it cannot pick anything else.
const payload = await client.createPaymentPayload({ ...offer, accepts: match });

const paid = await fetch(url, {
  headers: { 'PAYMENT-SIGNATURE': encodePaymentSignatureHeader(payload) },
  signal: AbortSignal.timeout(60_000),
});
const text = await paid.text();
console.log(`status ${paid.status}`);
console.log('response headers:', Object.fromEntries(paid.headers.entries()));
console.log('response body:', text);
const pr = paid.headers.get('PAYMENT-RESPONSE');
if (pr) {
  const settle = decodePaymentResponseHeader(pr);
  console.log('settlement:', JSON.stringify(settle));
  if (settle.transaction) {
    console.log(`HashScan: ${hashscanTxUrl(EXPECTED.network, settle.transaction)}`);
    console.log(
      `mirror:   ${config.mirrorNodeUrl}/api/v1/transactions/${toMirrorTxId(settle.transaction)}`,
    );
  }
}

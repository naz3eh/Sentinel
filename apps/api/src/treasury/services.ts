import { payTxIdFromPayload } from '../x402/paid-check.js';
import { CheckReport, HcsEvent, serializeHcsEvent, verifyReportHash } from '@sentinel/shared';
import type { PrivateKey } from '@hiero-ledger/sdk';
import { x402Client } from '@x402/core/client';
import {
  decodePaymentRequiredHeader,
  decodePaymentSignatureHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import { createClientHederaSigner } from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import { z } from 'zod';
import { Journal } from './journal.js';
import { network, tokens, type Caps } from './policy.js';
import { checkBody, type Order } from './worker.js';

const opts = { method: 'POST', redirect: 'error' as const };
const json = { 'content-type': 'application/json' };
const txId = z.string().regex(/^0\.0\.[0-9]+@[0-9]+\.[0-9]+$/);
export function serviceUrl(base: string, path: string) {
  const u = new URL(base);
  if (
    u.protocol !== 'https:' &&
    !(u.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname))
  )
    throw new Error('Use HTTPS or loopback HTTP for worker services');
  if (u.username || u.password) throw new Error('Credentials in service URL are unsupported');
  return new URL(path, u).toString();
}
export function paidBuyer(
  base: string,
  seller: string,
  account: string,
  key: PrivateKey,
  priceCeiling: bigint,
  caps: Caps,
  j: Journal,
  stopped: () => boolean,
) {
  const url = serviceUrl(base, '/v1/check');
  const buyer = new x402Client().register(
    network,
    new ExactHederaScheme(createClientHederaSigner(account, key)),
  );
  const post = (body: string, signature?: string) =>
    fetch(url, {
      ...opts,
      signal: AbortSignal.timeout(30000),
      body,
      headers: signature ? { ...json, 'PAYMENT-SIGNATURE': signature } : json,
    });
  return async (o: Order) => {
    const body = JSON.stringify(checkBody(o));
    let payment = j.payment(o.requestId);
    if (!payment) {
      const challenge = await post(body);
      if (challenge.status !== 402) throw new Error('Expected a 402 payment challenge');
      const req = decodePaymentRequiredHeader(challenge.headers.get('PAYMENT-REQUIRED') ?? '');
      const offer = req.accepts.find(
        (a) =>
          a.scheme === 'exact' &&
          a.network === network &&
          a.asset === tokens.usdc &&
          a.payTo === seller &&
          /^\d{1,20}$/.test(a.amount) &&
          BigInt(a.amount) > 0n &&
          BigInt(a.amount) <= priceCeiling &&
          (a.extra?.assetTransferMethod ?? 'cryptoTransfer') === 'cryptoTransfer' &&
          /^0\.0\.\d+$/.test(String(a.extra?.feePayer)) &&
          a.extra?.feePayer !== account,
      );
      if (req.x402Version !== 2 || req.resource?.url !== url || !offer)
        throw new Error('No acceptable testnet seller, asset or price');
      if (j.spent(Date.now()).usdc + BigInt(offer.amount) > caps.usdcPerDay)
        throw new Error('Check exceeds rolling USDC cap');
      if (stopped()) throw new Error('KILL_SWITCH');
      const payload = await buyer.createPaymentPayload({ ...req, accepts: [offer] });
      j.reservePayment({
        requestId: o.requestId,
        body,
        signature: encodePaymentSignatureHeader(payload),
        cost: offer.amount,
        at: Date.now(),
      });
      payment = j.payment(o.requestId)!;
    }
    if (payment.body !== body)
      throw new Error('The reserved payment belongs to a different request');
    if (stopped()) throw new Error('KILL_SWITCH');
    const response = await post(body, payment.signature);
    if (response.status !== 200)
      throw new Error(
        'Paid check returned HTTP ' + response.status + '; original payment retained',
      );
    const { report, settlement } = await response.json();
    if (
      settlement?.network !== network ||
      settlement.asset !== tokens.usdc ||
      settlement.payer !== account ||
      settlement.txId !== payTxIdFromPayload(decodePaymentSignatureHeader(payment.signature)) ||
      settlement.amount !== payment.cost ||
      settlement.settlementId !== settlement.txId ||
      !txId.safeParse(settlement.txId).success
    )
      throw new Error('Unverified check settlement response');
    j.settled(o.requestId, settlement.txId);
    const r = CheckReport.parse(report);
    if (!verifyReportHash(r)) throw new Error('Report hash mismatch');
    return r;
  };
}

export function modelDecision(url: string, name: string, key?: string) {
  const endpoint = serviceUrl(url, new URL(url).pathname);
  return async (observations: object) => {
    const response = await fetch(endpoint, {
      ...opts,
      signal: AbortSignal.timeout(25000),
      headers: { ...json, ...(key ? { Authorization: 'Bearer ' + key } : {}) },
      body: JSON.stringify({
        model: name,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content:
              'Choose one of the permittedIntents using the treasury target, available budget and market evidence. Copy its action and amountIn exactly. Give one short reason. For a market constraint, quote the provided reason sentence exactly. For a treasury constraint, cite one observed balance or the target. Use requestedSize and passingSize for human-readable amounts. Return one JSON object containing action, amountIn and reason. A resize requests a new check.',
          },
          { role: 'user', content: JSON.stringify(observations) },
        ],
      }),
    });
    if (!response.ok) throw new Error('Model endpoint returned HTTP ' + response.status);
    const body = await response.json();
    return JSON.parse(body.choices?.[0]?.message?.content);
  };
}
export function eventPublisher(base: string, secret: string) {
  return async (e: HcsEvent) => {
    const response = await fetch(serviceUrl(base, '/internal/events'), {
      ...opts,
      signal: AbortSignal.timeout(20000),
      headers: { ...json, authorization: 'Bearer ' + secret },
      body: serializeHcsEvent(e),
    });
    if (!response.ok) throw new Error('HCS publication returned HTTP ' + response.status);
    return z
      .object({
        topicId: z.string().regex(/^0\.0\.\d+$/),
        txId,
        sequenceNumber: z.number().int().positive(),
      })
      .parse(await response.json());
  };
}

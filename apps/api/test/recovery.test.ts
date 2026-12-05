import { AccountId, Timestamp, TransactionId, TransferTransaction } from '@hiero-ledger/sdk';
import { CheckReport } from '@sentinel/shared';
import type { MirrorTransaction } from '@sentinel/shared/mirror';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import type { FacilitatorClient } from '@x402/core/server';
import {
  SettleError,
  type PaymentPayload,
  type PaymentRequirements,
  type SettleResponse,
  type SupportedResponse,
  type VerifyResponse,
} from '@x402/core/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createMockCheckService } from '../src/check/mock.js';
import type { CheckService } from '../src/check/service.js';
import { loadConfig } from '../src/config.js';
import { publishPaidChecks } from '../src/hedera/events.js';
import { FakeHcsPublisher } from '../src/hedera/publisher.js';
import {
  canonicalHash,
  payTxIdFromPayload,
  paymentKey,
  STALE_RESERVATION_MS,
} from '../src/x402/paid-check.js';
import { SqliteIdempotencyStore } from '../src/x402/sqlite-store.js';
import { InMemoryIdempotencyStore, type IdempotencyStore } from '../src/x402/store.js';

// Settle-timeout recovery via the mirror node. Everything is fake and offline. The payment
// transaction below is built and frozen locally with EXAMPLE IDs; it is never signed or submitted.
const SELLER = '0.0.1234';
const BUYER = '0.0.7777';
const FEE_PAYER = '0.0.9185802';
const USDC = '0.0.429274';
const PAY_TX = `${FEE_PAYER}@1700000000.123456789`;
const VALID_START = new Timestamp(1700000000, 123456789);

function paymentTxBase64(validStart = VALID_START): string {
  const tx = new TransferTransaction()
    .addTokenTransfer(USDC, BUYER, -10000)
    .addTokenTransfer(USDC, SELLER, 10000)
    .setTransactionId(TransactionId.withValidStart(AccountId.fromString(FEE_PAYER), validStart))
    .setNodeAccountIds([AccountId.fromString('0.0.3')])
    .freeze();
  return Buffer.from(tx.toBytes()).toString('base64');
}

const mirrorTx = (
  result: string,
  sellerAmount = '10000',
  buyerAmount = `-${sellerAmount}`,
): MirrorTransaction => ({
  found: true,
  result,
  consensusTimestamp: '1700000003.000000001',
  chargedFee: '100000',
  tokenTransfers: [
    { tokenId: USDC, account: BUYER, amount: buyerAmount },
    { tokenId: USDC, account: SELLER, amount: sellerAmount },
  ],
  transfers: [{ account: FEE_PAYER, amount: '-100000' }],
});

class FakeFacilitator implements FacilitatorClient {
  calls = { verify: 0, settle: 0 };
  settleImpl: () => Promise<SettleResponse> = async () => {
    throw new Error('ETIMEDOUT (fake)');
  };
  async getSupported(): Promise<SupportedResponse> {
    return {
      kinds: [
        {
          x402Version: 2,
          scheme: 'exact',
          network: 'hedera:testnet',
          extra: { feePayer: FEE_PAYER },
        },
      ],
      extensions: [],
      signers: {},
    };
  }
  async verify(): Promise<VerifyResponse> {
    this.calls.verify++;
    return { isValid: true, payer: BUYER };
  }
  async settle(): Promise<SettleResponse> {
    this.calls.settle++;
    return this.settleImpl();
  }
}

class FakeMirror {
  calls: string[] = [];
  queue: MirrorTransaction[] = [];
  fallback: MirrorTransaction = { found: false };
  async getTransaction(txId: string): Promise<MirrorTransaction> {
    this.calls.push(txId);
    return this.queue.shift() ?? this.fallback;
  }
}

const config = loadConfig({ SELLER_ACCOUNT_ID: SELLER });
const body = {
  direction: 'HBAR_TO_USDC',
  amountIn: '500000000000',
  limits: { maxPriceImpactBps: 100, maxSlippageBps: 50 },
  requestId: 'recover-req-0001',
};

const STORES: [string, (now: () => number) => IdempotencyStore][] = [
  ['memory', (now) => new InMemoryIdempotencyStore({ now })],
  ['sqlite', (now) => new SqliteIdempotencyStore(':memory:', { now })],
];

describe.each(STORES)('settle recovery (%s store)', (_name, makeStore) => {
  let clock: number;
  let facilitator: FakeFacilitator;
  let mirror: FakeMirror;
  let publisher: FakeHcsPublisher;
  let store: IdempotencyStore;
  let sleeps: number[];
  let checks: number;
  let app: ReturnType<typeof createApp>;

  beforeEach(() => {
    clock = Date.parse('2026-12-05T14:00:00Z');
    facilitator = new FakeFacilitator();
    mirror = new FakeMirror();
    publisher = new FakeHcsPublisher();
    store = makeStore(() => clock);
    sleeps = [];
    checks = 0;
    const mock = createMockCheckService(config, { now: () => new Date(clock) });
    const checkService: CheckService = {
      check: async (req) => {
        checks++;
        return mock.check(req);
      },
    };
    app = createApp({
      config,
      checkService,
      facilitator,
      store,
      publisher,
      onPaidCheck: publishPaidChecks(publisher, config, { error: () => {} }),
      mirror,
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      now: () => clock,
      logger: { error: () => {} },
    });
  });

  const post = (b: unknown, sig?: string) =>
    app.request('http://sentinel.test/v1/check', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(sig ? { 'PAYMENT-SIGNATURE': sig } : {}) },
      body: JSON.stringify(b),
    });

  async function signed(
    txB64 = paymentTxBase64(),
  ): Promise<{ sig: string; payload: PaymentPayload }> {
    const res = await post(body);
    const pr = decodePaymentRequiredHeader(res.headers.get('PAYMENT-REQUIRED')!);
    const payload: PaymentPayload = {
      x402Version: 2,
      resource: pr.resource,
      accepted: pr.accepts[0] as PaymentRequirements,
      payload: { transaction: txB64 },
    };
    return { sig: encodePaymentSignatureHeader(payload), payload };
  }

  it('reads the payment txId from the signed transaction bytes', async () => {
    const { payload } = await signed();
    expect(payTxIdFromPayload(payload)).toBe(PAY_TX);
    expect(
      payTxIdFromPayload({ ...payload, payload: { transaction: 'RkFLRQ==' } }),
    ).toBeUndefined();
    expect(payTxIdFromPayload({ ...payload, payload: {} })).toBeUndefined();
  });

  it('settle throws, the mirror says SUCCESS: 200 and the event is published', async () => {
    mirror.queue = [{ found: false }, mirrorTx('SUCCESS')];
    const { sig } = await signed();
    const res = await post(body, sig);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { report: CheckReport; settlement: Record<string, string> };
    expect(CheckReport.safeParse(json.report).success).toBe(true);
    expect(json.settlement).toEqual({
      settlementId: PAY_TX,
      txId: PAY_TX,
      payer: BUYER,
      network: 'hedera:testnet',
      amount: '10000',
      asset: USDC,
    });
    expect(decodePaymentResponseHeader(res.headers.get('PAYMENT-RESPONSE')!)).toMatchObject({
      success: true,
      transaction: PAY_TX,
      payer: BUYER,
    });
    expect(mirror.calls).toEqual([PAY_TX, PAY_TX]);
    expect(sleeps).toEqual([2000]);
    expect(publisher.events).toHaveLength(1);
    expect(publisher.events[0]).toMatchObject({
      type: 'service_payment',
      requestId: body.requestId,
      txId: PAY_TX,
      settlementId: PAY_TX,
      counterparty: { id: BUYER, team: false },
      amount: { raw: '10000', asset: USDC, decimals: 6 },
      reportHash: json.report.reportHash,
    });
    // A replay is served from the store.
    const again = await post(body, sig);
    expect(again.headers.get('X-Sentinel-Replay')).toBe('true');
    expect(facilitator.calls.settle).toBe(1);
  });

  it('settle throws, mirror 404 five times: 502; a retry after SUCCESS returns the stored report', async () => {
    const { sig, payload } = await signed();
    const res = await post(body, sig);
    expect(res.status).toBe(502);
    const err = (await res.json()) as { error: string; message: string };
    expect(err.error).toBe('PAYMENT_STATUS_UNKNOWN');
    expect(err.message).toMatch(/same payment is safe/);
    expect(mirror.calls).toHaveLength(5);
    expect(sleeps).toEqual([2000, 2000, 2000, 2000]);
    const entry = await store.get(paymentKey(payload));
    expect(entry?.state).toBe('uncertain');
    expect(publisher.events).toHaveLength(0);

    // Still unknown on the next retry: 409 PAYMENT_PENDING, entry kept.
    const pending = await post(body, sig);
    expect(pending.status).toBe(409);
    expect(((await pending.json()) as { error: string }).error).toBe('PAYMENT_PENDING');
    expect((await store.get(paymentKey(payload)))?.state).toBe('uncertain');

    clock += 5_000; // the check would now produce a different generatedAt
    mirror.fallback = mirrorTx('SUCCESS');
    const retry = await post(body, sig);
    expect(retry.status).toBe(200);
    const { report } = (await retry.json()) as { report: CheckReport };
    expect(report.generatedAt).toBe('2026-12-05T14:00:00.000Z');
    expect(checks).toBe(1);
    expect(facilitator.calls.settle).toBe(1);
    expect(publisher.events).toHaveLength(1);
    expect(publisher.events[0]?.reportHash).toBe(report.reportHash);
    expect((await store.get(paymentKey(payload)))?.state).toBe('completed');
  });

  it('settle throws, the mirror says the payment failed: 402 and released', async () => {
    mirror.queue = [mirrorTx('INSUFFICIENT_TOKEN_BALANCE')];
    const { sig, payload } = await signed();
    const res = await post(body, sig);
    expect(res.status).toBe(402);
    expect(((await res.json()) as { error: string }).error).toBe('INSUFFICIENT_TOKEN_BALANCE');
    expect(await store.get(paymentKey(payload))).toBeUndefined();
    expect(publisher.events).toHaveLength(0);
  });

  it('a SUCCESS with the wrong transfer amount is not treated as settled', async () => {
    mirror.queue = [mirrorTx('SUCCESS', '9999')];
    const { sig, payload } = await signed();
    const res = await post(body, sig);
    expect(res.status).toBe(402);
    expect(((await res.json()) as { error: string }).error).toBe('payment_transfer_mismatch');
    expect(await store.get(paymentKey(payload))).toBeUndefined();
    expect(publisher.events).toHaveLength(0);
  });

  it('a SettleError (facilitator said no) is a plain 402 without polling the mirror', async () => {
    facilitator.settleImpl = async () => {
      throw new SettleError(400, {
        success: false,
        errorReason: 'invalid_transaction_state',
        transaction: '',
        network: 'hedera:testnet',
      });
    };
    const { sig } = await signed();
    const res = await post(body, sig);
    expect(res.status).toBe(402);
    expect(((await res.json()) as { error: string }).error).toBe('invalid_transaction_state');
    expect(mirror.calls).toHaveLength(0);
  });

  it('a stale reservation is recovered from the mirror without verify or settle', async () => {
    const { sig, payload } = await signed();
    const key = paymentKey(payload);
    expect(await store.reserve(key, canonicalHash(body), PAY_TX)).toBe(true);

    // Fresh: still in progress.
    const busy = await post(body, sig);
    expect(busy.status).toBe(409);
    expect(((await busy.json()) as { error: string }).error).toBe('PAYMENT_IN_PROGRESS');
    expect(mirror.calls).toHaveLength(0);

    clock += STALE_RESERVATION_MS + 1;
    mirror.fallback = mirrorTx('SUCCESS');
    const res = await post(body, sig);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { report: CheckReport; settlement: { txId: string } };
    expect(json.settlement.txId).toBe(PAY_TX);
    expect(CheckReport.safeParse(json.report).success).toBe(true);
    expect(facilitator.calls).toEqual({ verify: 0, settle: 0 });
    expect(publisher.events).toHaveLength(1);
    expect((await store.get(key))?.state).toBe('completed');
  });

  it('a stale reservation whose payment failed is released and handled as a fresh request', async () => {
    const { sig, payload } = await signed();
    await store.reserve(paymentKey(payload), canonicalHash(body), PAY_TX);
    clock += STALE_RESERVATION_MS + 1;
    mirror.fallback = mirrorTx('INVALID_SIGNATURE');
    facilitator.settleImpl = async () => ({
      success: true,
      payer: BUYER,
      transaction: PAY_TX,
      network: 'hedera:testnet',
    });
    const res = await post(body, sig);
    expect(res.status).toBe(200);
    expect(facilitator.calls).toEqual({ verify: 1, settle: 1 });
  });

  it('an uncertain entry with a different body is 409 PAYMENT_REUSED', async () => {
    const { sig } = await signed();
    expect((await post(body, sig)).status).toBe(502);
    const res = await post({ ...body, amountIn: '600000000000' }, sig);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe('PAYMENT_REUSED');
  });
});

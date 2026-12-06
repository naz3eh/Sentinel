import { CheckReport, verifyReportHash } from '@sentinel/shared';
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from '@x402/core/http';
import type { FacilitatorClient } from '@x402/core/server';
import type {
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  SettleResponse,
  SupportedResponse,
  VerifyResponse,
} from '@x402/core/types';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createMockCheckService } from '../src/check/mock.js';
import type { CheckService } from '../src/check/service.js';
import { isTeamAccount, loadConfig, toRawUnits, type Config } from '../src/config.js';
import type { PaidCheckRecord } from '../src/x402/paid-check.js';
import { SqliteIdempotencyStore } from '../src/x402/sqlite-store.js';
import { InMemoryIdempotencyStore, type IdempotencyStore } from '../src/x402/store.js';

// Everything below is a test fake. No network, no funds. IDs marked FAKE/EXAMPLE are not real.
const FAKE_SELLER = '0.0.1234';
const FAKE_BUYER = '0.0.7777';
const FAKE_FEE_PAYER = '0.0.9185802'; // the x402.org facilitator's fee payer, used only as a label
const FAKE_TX_ID = `${FAKE_FEE_PAYER}@1700000000.123456789`; // EXAMPLE tx id, never submitted

class FakeFacilitator implements FacilitatorClient {
  calls = { verify: 0, settle: 0, getSupported: 0 };
  verifyResult: VerifyResponse = { isValid: true, payer: FAKE_BUYER };
  settleResult: SettleResponse = {
    success: true,
    payer: FAKE_BUYER,
    transaction: FAKE_TX_ID,
    network: 'hedera:testnet',
  };

  async getSupported(): Promise<SupportedResponse> {
    this.calls.getSupported++;
    return {
      kinds: [
        {
          x402Version: 2,
          scheme: 'exact',
          network: 'hedera:testnet',
          extra: { feePayer: FAKE_FEE_PAYER },
        },
      ],
      extensions: [],
      signers: {},
    };
  }
  async verify(): Promise<VerifyResponse> {
    this.calls.verify++;
    return this.verifyResult;
  }
  async settle(): Promise<SettleResponse> {
    this.calls.settle++;
    return this.settleResult;
  }
  get networkCalls(): number {
    return this.calls.verify + this.calls.settle;
  }
}

const config: Config = loadConfig({ SELLER_ACCOUNT_ID: FAKE_SELLER });
const FIXED_NOW = new Date('2026-12-05T14:00:00.000Z');

const body = (over: Record<string, unknown> = {}) => ({
  direction: 'HBAR_TO_USDC',
  amountIn: '500000000000', // 5,000 HBAR: accept under the mock at 100 bps
  limits: { maxPriceImpactBps: 100, maxSlippageBps: 50 },
  requestId: 'test-req-0001',
  ...over,
});

// Every x402 test runs against both stores.
const STORES: [string, () => IdempotencyStore][] = [
  ['memory', () => new InMemoryIdempotencyStore()],
  ['sqlite', () => new SqliteIdempotencyStore(':memory:')],
];
let makeStore: () => IdempotencyStore = STORES[0]![1];

let facilitator: FakeFacilitator;
let paidRecords: PaidCheckRecord[];
let checkService: CheckService;
let app: ReturnType<typeof createApp>;
const silent = { error: () => {} };

function build(over: { checkService?: CheckService; onPaidCheck?: () => Promise<void> } = {}) {
  app = createApp({
    config,
    checkService: over.checkService ?? checkService,
    facilitator,
    store: makeStore(),
    onPaidCheck:
      over.onPaidCheck ??
      (async (r) => {
        paidRecords.push(r);
      }),
    logger: silent,
  });
}

beforeEach(() => {
  facilitator = new FakeFacilitator();
  paidRecords = [];
  checkService = createMockCheckService(config, { now: () => FIXED_NOW });
  build();
});

const post = (b: unknown, headers: Record<string, string> = {}, query = '') =>
  app.request(`http://sentinel.test/v1/check${query}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof b === 'string' ? b : JSON.stringify(b),
  });

/** Get the 402 requirements, then build a (fake) signed payment against them. */
async function payment(fakeTxBytes = 'RkFLRS1zaWduZWQtdHgtMQ=='): Promise<string> {
  const res = await post(body());
  const pr = decodePaymentRequiredHeader(res.headers.get('PAYMENT-REQUIRED')!);
  const accepted = pr.accepts[0] as PaymentRequirements;
  const payload: PaymentPayload = {
    x402Version: 2,
    resource: pr.resource,
    accepted,
    payload: { transaction: fakeTxBytes }, // FAKE base64, not a real Hedera transaction
  };
  return encodePaymentSignatureHeader(payload);
}

describe.each(STORES)('POST /v1/check (x402, %s store)', (_name, storeFactory) => {
  beforeEach(() => {
    makeStore = storeFactory;
    build();
  });

  it('1. unpaid POST returns 402 with decodable PAYMENT-REQUIRED requirements', async () => {
    const res = await post(body());
    expect(res.status).toBe(402);
    const header = res.headers.get('PAYMENT-REQUIRED');
    expect(header).toBeTruthy();
    const pr: PaymentRequired = decodePaymentRequiredHeader(header!);
    expect(pr.x402Version).toBe(2);
    expect(pr.accepts).toHaveLength(1);
    expect(pr.accepts[0]).toMatchObject({
      scheme: 'exact',
      network: 'hedera:testnet',
      asset: '0.0.429274',
      amount: '10000',
      payTo: FAKE_SELLER,
    });
    expect(pr.accepts[0]?.extra.feePayer).toBe(FAKE_FEE_PAYER);
    expect(await res.json()).toEqual(pr);
    expect(facilitator.networkCalls).toBe(0);
  });

  it('2. paid POST returns 200 with a valid, hashed report and settlement ids', async () => {
    const res = await post(body(), { 'PAYMENT-SIGNATURE': await payment() });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { report: CheckReport; settlement: Record<string, string> };
    expect(CheckReport.safeParse(json.report).success).toBe(true);
    expect(verifyReportHash(json.report)).toBe(true);
    expect(json.report.mode).toBe('paid');
    expect(json.report.policyVersion).toBe('mock-0');
    expect(json.report.reason.startsWith('MOCK:')).toBe(true);
    // The report quotes the swap USDC; the payment (settlement) is in Circle USDC.
    expect(json.report.tokenOut).toEqual({ id: '0.0.429274', decimals: 6 });
    expect(json.settlement).toEqual({
      settlementId: FAKE_TX_ID,
      txId: FAKE_TX_ID,
      payer: FAKE_BUYER,
      network: 'hedera:testnet',
      amount: '10000',
      asset: '0.0.429274',
    });
    const pr = decodePaymentResponseHeader(res.headers.get('PAYMENT-RESPONSE')!);
    expect(pr.transaction).toBe(FAKE_TX_ID);
    expect(facilitator.calls).toMatchObject({ verify: 1, settle: 1 });
    expect(paidRecords).toHaveLength(1);
    expect(paidRecords[0]).toMatchObject({
      requestId: 'test-req-0001',
      payer: FAKE_BUYER,
      settlementId: FAKE_TX_ID,
      txId: FAKE_TX_ID,
      amount: '10000',
      asset: '0.0.429274',
      network: 'hedera:testnet',
    });
    expect(paidRecords[0]?.report).toEqual(json.report);
  });

  it('also accepts the legacy X-PAYMENT header', async () => {
    const res = await post(body(), { 'X-PAYMENT': await payment() });
    expect(res.status).toBe(200);
  });

  it('3. same payment + same body replays the stored response without settling again', async () => {
    const sig = await payment();
    const first = await post(body(), { 'PAYMENT-SIGNATURE': sig });
    const firstText = await first.text();
    const second = await post(body(), { 'PAYMENT-SIGNATURE': sig });
    expect(second.status).toBe(200);
    expect(await second.text()).toBe(firstText);
    expect(second.headers.get('X-Sentinel-Replay')).toBe('true');
    expect(second.headers.get('PAYMENT-RESPONSE')).toBe(first.headers.get('PAYMENT-RESPONSE'));
    expect(facilitator.calls).toMatchObject({ verify: 1, settle: 1 });
    expect(paidRecords).toHaveLength(1);
  });

  it('3b. key order in the body does not change the body hash (JCS)', async () => {
    const sig = await payment();
    await post(body(), { 'PAYMENT-SIGNATURE': sig });
    const b = body();
    const reordered = {
      requestId: b.requestId,
      limits: b.limits,
      amountIn: b.amountIn,
      direction: b.direction,
    };
    const res = await post(reordered, { 'PAYMENT-SIGNATURE': sig });
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Sentinel-Replay')).toBe('true');
  });

  it('4. same payment + different body returns 409 PAYMENT_REUSED', async () => {
    const sig = await payment();
    await post(body(), { 'PAYMENT-SIGNATURE': sig });
    const res = await post(body({ amountIn: '600000000000' }), { 'PAYMENT-SIGNATURE': sig });
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'PAYMENT_REUSED' });
    expect(facilitator.calls.settle).toBe(1);
  });

  it('4b. a payment still in flight returns 409 PAYMENT_IN_PROGRESS', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow: CheckService = {
      check: async (req) => {
        await gate;
        return checkService.check(req);
      },
    };
    build({ checkService: slow });
    const sig = await payment();
    const firstP = post(body(), { 'PAYMENT-SIGNATURE': sig });
    await new Promise((r) => setTimeout(r, 10));
    const second = await post(body(), { 'PAYMENT-SIGNATURE': sig });
    expect(second.status).toBe(409);
    expect(await second.json()).toEqual({ error: 'PAYMENT_IN_PROGRESS' });
    release();
    expect((await firstP).status).toBe(200);
  });

  it('5. sample mode returns 200 with no facilitator calls and no onPaidCheck', async () => {
    const res = await post(body(), {}, '?mode=sample');
    expect(res.status).toBe(200);
    expect(res.headers.get('X-Sentinel-Mode')).toBe('sample');
    const json = (await res.json()) as { report: CheckReport; sample: boolean };
    expect(json.sample).toBe(true);
    expect(json.report.mode).toBe('sample');
    expect(verifyReportHash(json.report)).toBe(true);
    expect(facilitator.calls).toEqual({ verify: 0, settle: 0, getSupported: 0 });
    expect(paidRecords).toHaveLength(0);
  });

  it('5b. the mock gives resize for a large amount, and it satisfies the verdict mapping', async () => {
    const res = await post(body({ amountIn: '5000000000000' }), {}, '?mode=sample');
    const { report } = (await res.json()) as { report: CheckReport };
    expect(CheckReport.safeParse(report).success).toBe(true);
    expect(report.verdict).toBe('resize');
    expect(report.reasonCode).toBe('PRICE_IMPACT_EXCEEDED');
    expect(report.largestPassingSize).toBe('1000000000000');
    const accept = await post(body(), {}, '?mode=sample');
    expect(((await accept.json()) as { report: CheckReport }).report.verdict).toBe('accept');
    const usdc = await post(
      body({ direction: 'USDC_TO_HBAR', amountIn: '1000000' }),
      {},
      '?mode=sample',
    );
    const u = ((await usdc.json()) as { report: CheckReport }).report;
    expect(u.tokenIn).toEqual({ id: '0.0.429274', decimals: 6 });
    expect(u.tokenOut).toEqual({ id: '0.0.0', decimals: 8 });
    expect(CheckReport.safeParse(u).success).toBe(true);
  });

  it('6. verify fails: 402, no settle, key released so a fresh payment works', async () => {
    facilitator.verifyResult = { isValid: false, invalidReason: 'insufficient_funds' };
    const sig = await payment();
    const res = await post(body(), { 'PAYMENT-SIGNATURE': sig });
    expect(res.status).toBe(402);
    expect(((await res.json()) as PaymentRequired).error).toBe('insufficient_funds');
    expect(res.headers.get('PAYMENT-REQUIRED')).toBeTruthy();
    expect(facilitator.calls.settle).toBe(0);
    expect(paidRecords).toHaveLength(0);

    facilitator.verifyResult = { isValid: true, payer: FAKE_BUYER };
    // The same payment is no longer locked...
    expect((await post(body(), { 'PAYMENT-SIGNATURE': sig })).status).toBe(200);
    // ...and a fresh one works too.
    const fresh = await payment('RkFLRS1zaWduZWQtdHgtMg==');
    expect((await post(body(), { 'PAYMENT-SIGNATURE': fresh })).status).toBe(200);
  });

  it('7. settle fails: 402, key released, no onPaidCheck', async () => {
    facilitator.settleResult = {
      success: false,
      errorReason: 'transaction_failed',
      transaction: '',
      network: 'hedera:testnet',
    };
    const sig = await payment();
    const res = await post(body(), { 'PAYMENT-SIGNATURE': sig });
    expect(res.status).toBe(402);
    expect(((await res.json()) as PaymentRequired).error).toBe('transaction_failed');
    expect(paidRecords).toHaveLength(0);

    facilitator.settleResult = {
      success: true,
      payer: FAKE_BUYER,
      transaction: FAKE_TX_ID,
      network: 'hedera:testnet',
    };
    const retry = await post(body(), { 'PAYMENT-SIGNATURE': sig });
    expect(retry.status).toBe(200);
    expect(retry.headers.get('X-Sentinel-Replay')).toBeNull();
    expect(paidRecords).toHaveLength(1);
  });

  it('8. the check throws: 502 and no settle', async () => {
    build({ checkService: { check: async () => Promise.reject(new Error('boom')) } });
    const res = await post(body(), { 'PAYMENT-SIGNATURE': await payment() });
    expect(res.status).toBe(502);
    expect(facilitator.calls.verify).toBe(1);
    expect(facilitator.calls.settle).toBe(0);
    expect(paidRecords).toHaveLength(0);
  });

  it('8b. the check returns an invalid report: 502 and no settle', async () => {
    build({
      checkService: {
        check: async (req) => ({
          ...(await checkService.check(req)),
          verdict: 'accept',
          reasonCode: 'ORACLE_STALE',
        }),
      },
    });
    const res = await post(body(), { 'PAYMENT-SIGNATURE': await payment() });
    expect(res.status).toBe(502);
    expect(facilitator.calls.settle).toBe(0);
  });

  it('9. invalid body returns 400 before any facilitator call', async () => {
    const sig = await payment();
    const calls = { ...facilitator.calls };
    for (const bad of [
      body({ amountIn: '1.5' }),
      body({ direction: 'SIDEWAYS' }),
      { ...body(), extra: 1 },
      'not json',
    ]) {
      const res = await post(bad, { 'PAYMENT-SIGNATURE': sig });
      expect(res.status).toBe(400);
      const j = (await res.json()) as { error: string; message: string };
      expect(j.error).toBe('INVALID_REQUEST');
      expect(j.message.length).toBeGreaterThan(0);
    }
    const res = await post(body({ amountIn: '1.5' }));
    expect(((await res.json()) as { message: string }).message).toMatch(
      /^amountIn: .*whole number/,
    );
    expect(facilitator.calls).toEqual(calls);
  });

  it('an undecodable payment header returns 400', async () => {
    const res = await post(body(), { 'PAYMENT-SIGNATURE': '%%%not-base64%%%' });
    expect(res.status).toBe(400);
    expect(facilitator.networkCalls).toBe(0);
  });

  it('a payment for different requirements returns 402 without verify', async () => {
    const res0 = await post(body());
    const pr = decodePaymentRequiredHeader(res0.headers.get('PAYMENT-REQUIRED')!);
    const accepted = { ...(pr.accepts[0] as PaymentRequirements), amount: '1' };
    const sig = encodePaymentSignatureHeader({
      x402Version: 2,
      accepted,
      payload: { transaction: 'RkFLRQ==' },
    });
    const res = await post(body(), { 'PAYMENT-SIGNATURE': sig });
    expect(res.status).toBe(402);
    expect(facilitator.calls.verify).toBe(0);
  });

  it('onPaidCheck failure is logged and the buyer still gets 200', async () => {
    build({ onPaidCheck: async () => Promise.reject(new Error('hcs down')) });
    const res = await post(body(), { 'PAYMENT-SIGNATURE': await payment() });
    expect(res.status).toBe(200);
  });

  it('GET /v1/check returns 405 with a hint', async () => {
    const res = await app.request('/v1/check');
    expect(res.status).toBe(405);
    expect(((await res.json()) as { message: string }).message).toMatch(/POST/);
  });

  it('without SELLER_ACCOUNT_ID, paid mode is 503 but sample and health work', async () => {
    const noSeller = createApp({
      config: loadConfig({}),
      checkService,
      facilitator,
      store: makeStore(),
      logger: silent,
    });
    const req = (q = '') =>
      noSeller.request(`/v1/check${q}`, { method: 'POST', body: JSON.stringify(body()) });
    const paid = await req();
    expect(paid.status).toBe(503);
    expect(((await paid.json()) as { message: string }).message).toMatch(/SELLER_ACCOUNT_ID/);
    expect((await req('?mode=sample')).status).toBe(200);
    expect((await noSeller.request('/health')).status).toBe(200);
    expect(facilitator.calls.getSupported).toBe(0);
  });
});

describe('config', () => {
  it('10. converts the USDC price with string math', () => {
    expect(toRawUnits('0.01', 6)).toBe('10000');
    expect(toRawUnits('1', 6)).toBe('1000000');
    expect(toRawUnits('0.000001', 6)).toBe('1');
    expect(toRawUnits('12.5', 6)).toBe('12500000');
    expect(() => toRawUnits('0.0000001', 6)).toThrow(/more than 6 decimal places/);
    expect(() => toRawUnits('0', 6)).toThrow();
    expect(() => toRawUnits('1e-2', 6)).toThrow();
    expect(() => toRawUnits('-1', 6)).toThrow();
  });

  it('reads env with defaults', () => {
    expect(loadConfig({})).toEqual({
      network: 'hedera:testnet',
      sellerAccountId: undefined,
      paymentUsdcTokenId: '0.0.429274',
      swapUsdcTokenId: '0.0.429274',
      whbarTokenId: '0.0.15058',
      priceUsdc: '0.01',
      priceRaw: '10000',
      facilitatorUrl: 'https://x402.org/facilitator',
      operatorId: undefined,
      operatorKey: undefined,
      hcsTopicId: undefined,
      mirrorNodeUrl: 'https://testnet.mirrornode.hedera.com',
      teamAccountIds: [],
      internalEventsSecret: undefined,
      idempotencyDbPath: './data/idempotency.sqlite',
      checkSource: 'live',
      corsOrigins: [],
    });
    expect(
      loadConfig({ CORS_ORIGINS: 'https://a.example, https://b.example' }).corsOrigins,
    ).toEqual(['https://a.example', 'https://b.example']);
    expect(loadConfig({ CHECK_SOURCE: 'mock' }).checkSource).toBe('mock');
    expect(loadConfig({ CHECK_SOURCE: '' }).checkSource).toBe('live');
    expect(() => loadConfig({ CHECK_SOURCE: 'fake' })).toThrow(/CHECK_SOURCE/);
    // Empty values from a copied .env.example count as unset; bare `testnet` still works.
    expect(
      loadConfig({
        HEDERA_NETWORK: 'testnet',
        PAYMENT_USDC_TOKEN_ID: '',
        SWAP_USDC_TOKEN_ID: '',
        SELLER_ACCOUNT_ID: '',
      }),
    ).toMatchObject({
      network: 'hedera:testnet',
      paymentUsdcTokenId: '0.0.429274',
      swapUsdcTokenId: '0.0.429274',
      sellerAccountId: undefined,
    });
    expect(loadConfig({ X402_PRICE_USDC: '1' }).priceRaw).toBe('1000000');
    expect(() => loadConfig({ X402_PRICE_USDC: '0.0000001' })).toThrow(/X402_PRICE_USDC/);
    expect(() => loadConfig({ SELLER_ACCOUNT_ID: 'alice' })).toThrow(/SELLER_ACCOUNT_ID/);
    expect(() => loadConfig({ HEDERA_NETWORK: 'mainnet' })).toThrow(/PAYMENT_USDC_TOKEN_ID/);
  });
});

describe('config: one Circle USDC for payment, check and swap', () => {
  const MAINNET_USDC = '0.0.456858';
  const quiet = { warn: () => undefined };

  it('defaults payment and swap USDC to Circle 0.0.429274 on testnet', () => {
    const c = loadConfig({}, quiet);
    expect(c.paymentUsdcTokenId).toBe('0.0.429274');
    expect(c.swapUsdcTokenId).toBe('0.0.429274');
    expect(c.whbarTokenId).toBe('0.0.15058');
    expect(() => loadConfig({ SWAP_USDC_TOKEN_ID: 'usdc' }, quiet)).toThrow(/SWAP_USDC_TOKEN_ID/);
  });

  it('asserts at startup that the payment token is the market check USDC', () => {
    for (const env of [
      { PAYMENT_USDC_TOKEN_ID: '0.0.5449' },
      { SWAP_USDC_TOKEN_ID: '0.0.5449' },
      { PAYMENT_USDC_TOKEN_ID: '0.0.5449', SWAP_USDC_TOKEN_ID: '0.0.5449' },
    ]) {
      expect(() => loadConfig(env, quiet)).toThrow(
        /must both equal the market check's USDC 0\.0\.429274/,
      );
    }
  });

  it('accepts the deprecated USDC_TOKEN_ID as a fallback, with one deprecation note', () => {
    const warnings: string[] = [];
    const logger = { warn: (m: string) => warnings.push(m) };
    expect(loadConfig({ USDC_TOKEN_ID: '0.0.429274' }, logger).paymentUsdcTokenId).toBe(
      '0.0.429274',
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/USDC_TOKEN_ID is deprecated; use PAYMENT_USDC_TOKEN_ID/);
    warnings.length = 0;
    // PAYMENT_USDC_TOKEN_ID wins and no note is logged; a wrong fallback still fails the assertion.
    expect(
      loadConfig({ USDC_TOKEN_ID: '0.0.777', PAYMENT_USDC_TOKEN_ID: '0.0.429274' }, logger)
        .paymentUsdcTokenId,
    ).toBe('0.0.429274');
    expect(warnings).toHaveLength(0);
    expect(() => loadConfig({ USDC_TOKEN_ID: '0.0.777' }, quiet)).toThrow(/market check's USDC/);
  });

  it('requires both USDC IDs on mainnet, and both must be Circle USDC 0.0.456858', () => {
    const ok = loadConfig(
      {
        HEDERA_NETWORK: 'mainnet',
        PAYMENT_USDC_TOKEN_ID: MAINNET_USDC,
        SWAP_USDC_TOKEN_ID: MAINNET_USDC,
      },
      quiet,
    );
    expect(ok.paymentUsdcTokenId).toBe(MAINNET_USDC);
    expect(ok.swapUsdcTokenId).toBe(MAINNET_USDC);
    expect(ok.whbarTokenId).toBeUndefined();
    expect(() =>
      loadConfig({ HEDERA_NETWORK: 'mainnet', PAYMENT_USDC_TOKEN_ID: MAINNET_USDC }, quiet),
    ).toThrow(/SWAP_USDC_TOKEN_ID is required on hedera:mainnet/);
    expect(() =>
      loadConfig(
        {
          HEDERA_NETWORK: 'mainnet',
          PAYMENT_USDC_TOKEN_ID: MAINNET_USDC,
          SWAP_USDC_TOKEN_ID: '0.0.5449',
        },
        quiet,
      ),
    ).toThrow(/Circle USDC 0\.0\.456858/);
    expect(() =>
      loadConfig(
        {
          HEDERA_NETWORK: 'mainnet',
          PAYMENT_USDC_TOKEN_ID: '0.0.429274',
          SWAP_USDC_TOKEN_ID: '0.0.429274',
        },
        quiet,
      ),
    ).toThrow(/Circle USDC 0\.0\.456858/);
  });
});

describe('config (step 3 additions)', () => {
  it('defaults the seller to the operator and knows team accounts', () => {
    const c = loadConfig({
      HEDERA_OPERATOR_ID: '0.0.100',
      TEAM_ACCOUNT_IDS: ' 0.0.200, 0.0.300 ,',
    });
    expect(c.sellerAccountId).toBe('0.0.100');
    expect(c.teamAccountIds).toEqual(['0.0.200', '0.0.300']);
    for (const id of ['0.0.100', '0.0.200', '0.0.300']) expect(isTeamAccount(c, id)).toBe(true);
    expect(isTeamAccount(c, '0.0.400')).toBe(false);
    const s = loadConfig({ HEDERA_OPERATOR_ID: '0.0.100', SELLER_ACCOUNT_ID: '0.0.500' });
    expect(s.sellerAccountId).toBe('0.0.500');
    expect(isTeamAccount(s, '0.0.500')).toBe(true);
    expect(isTeamAccount(s, '0.0.100')).toBe(true);
  });

  it('validates the new fields without echoing secrets', () => {
    expect(() => loadConfig({ TEAM_ACCOUNT_IDS: '0.0.1,bob' })).toThrow(/TEAM_ACCOUNT_IDS/);
    expect(() => loadConfig({ HCS_TOPIC_ID: 'topic' })).toThrow(/HCS_TOPIC_ID/);
    expect(() => loadConfig({ MIRROR_NODE_URL: 'not a url' })).toThrow(/MIRROR_NODE_URL/);
    let msg = '';
    try {
      loadConfig({ INTERNAL_EVENTS_SECRET: 'short-secret-value' });
    } catch (err) {
      msg = (err as Error).message;
    }
    expect(msg).toMatch(/INTERNAL_EVENTS_SECRET: must be at least 32/);
    expect(msg).not.toContain('short-secret-value');
    expect(
      loadConfig({
        HEDERA_NETWORK: 'mainnet',
        PAYMENT_USDC_TOKEN_ID: '0.0.456858',
        SWAP_USDC_TOKEN_ID: '0.0.456858',
      }).mirrorNodeUrl,
    ).toBe('https://mainnet.mirrornode.hedera.com');
  });
});

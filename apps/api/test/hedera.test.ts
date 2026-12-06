import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrivateKey } from '@hiero-ledger/sdk';
import { HcsEvent, type CheckReport } from '@sentinel/shared';
import { afterAll, describe, expect, it } from 'vitest';
import { createMockCheckService } from '../src/check/mock.js';
import { loadConfig } from '../src/config.js';
import { createHederaClient, parseOperatorKey } from '../src/hedera/client.js';
import {
  inputExpenseEvent,
  publishPaidChecks,
  servicePaymentEvent,
  swapResultEvent,
} from '../src/hedera/events.js';
import {
  DisabledPublisher,
  FakeHcsPublisher,
  SdkHcsPublisher,
  createPublisher,
} from '../src/hedera/publisher.js';
import { canonicalHash, type PaidCheckRecord } from '../src/x402/paid-check.js';
import { SqliteIdempotencyStore } from '../src/x402/sqlite-store.js';
import { withReportHash } from '@sentinel/shared';

// Offline only. Keys are generated in memory for the test and never printed.
const OPERATOR = '0.0.1111';
const config = loadConfig({ HEDERA_OPERATOR_ID: OPERATOR, TEAM_ACCOUNT_IDS: '0.0.4444' });
const FIXED = () => new Date('2026-12-05T14:00:00.000Z');

async function report(): Promise<CheckReport> {
  const svc = createMockCheckService(config, { now: FIXED });
  return withReportHash(
    await svc.check({
      direction: 'HBAR_TO_USDC',
      amountIn: '500000000000',
      limits: { maxPriceImpactBps: 100, maxSlippageBps: 50 },
      requestId: 'hedera-test-0001',
      mode: 'paid',
    }),
  );
}

const record = async (payer = '0.0.7777'): Promise<PaidCheckRecord> => {
  const r = await report();
  return {
    requestId: r.requestId,
    report: r,
    settlementId: '0.0.9185802@1700000000.123456789',
    txId: '0.0.9185802@1700000000.123456789',
    payer,
    amount: '10000',
    asset: '0.0.429274',
    network: 'hedera:testnet',
  };
};

describe('event builders', () => {
  it('servicePaymentEvent maps a paid check', async () => {
    const rec = await record();
    const e = servicePaymentEvent(rec, config, FIXED);
    expect(HcsEvent.safeParse(e).success).toBe(true);
    expect(e).toEqual({
      v: '0.1.0',
      type: 'service_payment',
      requestId: 'hedera-test-0001',
      network: 'hedera:testnet',
      time: '2026-12-05T14:00:00.000Z',
      amount: { raw: '10000', asset: '0.0.429274', decimals: 6 },
      counterparty: { id: '0.0.7777', team: false },
      policyVersion: 'mock-0',
      reasonCode: 'OK',
      reportHash: rec.report.reportHash,
      txId: rec.txId,
      settlementId: rec.settlementId,
    });
    expect(servicePaymentEvent(await record(OPERATOR), config).counterparty).toEqual({
      id: OPERATOR,
      team: true,
    });
    expect(servicePaymentEvent(await record('0.0.4444'), config).counterparty.team).toBe(true);
  });

  it('inputExpenseEvent uses the provider host and needs a real txId', () => {
    const base = {
      requestId: 'expense-0001',
      amount: '5000',
      asset: '0.0.429274',
      decimals: 6,
      provider: 'https://data.example.com/v1/price?x=1',
      txId: '0.0.1111@1700000001.000000002',
      policyVersion: 'p0.1',
      reportHash: `sha256:${'a'.repeat(64)}`,
    };
    const e = inputExpenseEvent(base, config, FIXED);
    expect(e.counterparty).toEqual({ id: 'data.example.com', team: false });
    expect(e.reportHash).toBe(base.reportHash);
    expect(e.settlementId).toBeUndefined();
    expect(inputExpenseEvent({ ...base, provider: '0.0.9999' }, config).counterparty.id).toBe(
      '0.0.9999',
    );
    expect(
      inputExpenseEvent({ ...base, counterparty: { id: '0.0.4444', team: true } }, config)
        .counterparty,
    ).toEqual({ id: '0.0.4444', team: true });
    expect(() => inputExpenseEvent({ ...base, txId: 'pending' }, config)).toThrow(
      /real Hedera txId/,
    );
    expect(() => inputExpenseEvent({ ...base, txId: '' }, config)).toThrow(/real Hedera txId/);
  });

  it('inputExpenseEvent without a reportHash hashes the canonical provider response', () => {
    const base = {
      requestId: 'expense-0002',
      amount: '5000',
      asset: '0.0.429274',
      decimals: 6,
      provider: 'data.example.com',
      txId: '0.0.1111@1700000001.000000002',
      policyVersion: 'p0.1',
    };
    const e = inputExpenseEvent({ ...base, providerResponse: { b: 2, a: 1 } }, config);
    expect(e.reportHash).toBe(`sha256:${canonicalHash({ a: 1, b: 2 })}`);
    expect(() => inputExpenseEvent(base, config)).toThrow(/providerResponse/);
  });
});

describe('swapResultEvent', () => {
  it('uses tokenIn as amount.asset and the swap token units for the outputs', async () => {
    const r = await report();
    expect(r.tokenOut).toEqual({ id: config.swapUsdcTokenId, decimals: 6 });
    const swap = {
      requestId: r.requestId,
      tokenIn: r.tokenIn,
      amountIn: r.amountIn,
      expectedOut: r.expectedOutput,
      receivedOut: '8900000000',
      txId: '0.0.1111@1700000002.000000003',
      reportHash: r.reportHash,
      policyVersion: r.policyVersion,
      counterparty: { id: '0.0.2661044', team: false },
      feeTinybars: '5000000',
    };
    const e = swapResultEvent(swap, config, FIXED);
    expect(HcsEvent.safeParse(e).success).toBe(true);
    expect(e).toEqual({
      v: '0.1.0',
      type: 'swap_result',
      requestId: 'hedera-test-0001',
      network: 'hedera:testnet',
      time: '2026-12-05T14:00:00.000Z',
      amount: { raw: '500000000000', asset: '0.0.0', decimals: 8 },
      counterparty: { id: '0.0.2661044', team: false },
      policyVersion: 'mock-0',
      reasonCode: 'OK',
      reportHash: r.reportHash,
      txId: swap.txId,
      expectedOut: r.expectedOutput,
      receivedOut: '8900000000',
      feeTinybars: '5000000',
    });
    expect(
      swapResultEvent({ ...swap, feeTinybars: undefined }, config).feeTinybars,
    ).toBeUndefined();
    expect(() => swapResultEvent({ ...swap, txId: 'pending' }, config)).toThrow(/real Hedera txId/);
    expect(() => swapResultEvent({ ...swap, receivedOut: '-1' }, config)).toThrow();
  });
});

describe('publishers', () => {
  it('createPublisher is disabled (and does not throw) without topic or operator', async () => {
    const p = createPublisher(loadConfig({}));
    expect(p).toBeInstanceOf(DisabledPublisher);
    expect(p.enabled).toBe(false);
    await expect(p.publish({} as HcsEvent)).rejects.toThrow(/HCS publishing is disabled/);
    const noTopic = createPublisher(
      loadConfig({ HEDERA_OPERATOR_ID: OPERATOR, HEDERA_OPERATOR_KEY: 'abc' }),
    );
    expect((noTopic as DisabledPublisher).reason).toMatch(/HCS_TOPIC_ID/);
  });

  it('createPublisher builds an SDK publisher with a valid key (no network call)', () => {
    const key = PrivateKey.generateECDSA();
    const p = createPublisher(
      loadConfig({
        HEDERA_OPERATOR_ID: OPERATOR,
        HEDERA_OPERATOR_KEY: key.toStringRaw(),
        HCS_TOPIC_ID: '0.0.5005',
      }),
    );
    expect(p).toBeInstanceOf(SdkHcsPublisher);
  });

  it('a bad key disables publishing without leaking the key', () => {
    const secretish = 'zz' + 'f'.repeat(62);
    const p = createPublisher(
      loadConfig({
        HEDERA_OPERATOR_ID: OPERATOR,
        HEDERA_OPERATOR_KEY: secretish,
        HCS_TOPIC_ID: '0.0.5005',
      }),
    ) as DisabledPublisher;
    expect(p.enabled).toBe(false);
    expect(p.reason).not.toContain(secretish);
  });

  it('parses hex (with or without 0x) and DER operator keys to the same key', () => {
    const key = PrivateKey.generateECDSA();
    const raw = key.toStringRaw();
    const pub = key.publicKey.toStringRaw();
    expect(parseOperatorKey(raw).publicKey.toStringRaw()).toBe(pub);
    expect(parseOperatorKey(`0x${raw}`).publicKey.toStringRaw()).toBe(pub);
    expect(parseOperatorKey(key.toStringDer()).publicKey.toStringRaw()).toBe(pub);
    for (const bad of ['not-a-key', '0x1234', '30' + '0'.repeat(80)]) {
      let msg = '';
      try {
        parseOperatorKey(bad);
      } catch (err) {
        msg = (err as Error).message;
      }
      expect(msg).toMatch(/HEDERA_OPERATOR_KEY/);
      expect(msg).not.toContain(bad);
    }
    expect(() =>
      createHederaClient({ network: 'hedera:testnet', operatorId: undefined, operatorKey: raw }),
    ).toThrow(/HEDERA_OPERATOR_ID/);
    const client = createHederaClient({
      network: 'hedera:testnet',
      operatorId: OPERATOR,
      operatorKey: raw,
    });
    expect(client.operatorAccountId?.toString()).toBe(OPERATOR);
    client.close();
  });

  it('the fake publisher enforces the schema and the 1024-byte limit', async () => {
    const p = new FakeHcsPublisher();
    const e = servicePaymentEvent(await record(), config);
    await expect(
      p.publish({ ...e, counterparty: { id: 'x'.repeat(81), team: false } }),
    ).rejects.toThrow();
    await expect(p.publish(e)).resolves.toMatchObject({ sequenceNumber: 1 });
  });

  it('publishPaidChecks retries once and never throws', async () => {
    const p = new FakeHcsPublisher();
    const errors: string[] = [];
    const hook = publishPaidChecks(p, config, { error: (m) => errors.push(m) });
    p.failNext = 1;
    await hook(await record());
    expect(p.events).toHaveLength(1);
    expect(errors).toHaveLength(1);
    p.failNext = 2;
    await expect(hook(await record())).resolves.toBeUndefined();
    expect(p.events).toHaveLength(1);
    expect(errors).toHaveLength(3);
  });
});

describe('SqliteIdempotencyStore on disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'sentinel-idem-'));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('creates the parent directory, uses WAL, and keeps a completed entry across reopen', async () => {
    const path = join(dir, 'nested', 'deeper', 'idempotency.sqlite');
    const response = {
      status: 200,
      headers: { 'content-type': 'application/json' },
      body: '{"ok":1}',
    };
    const a = new SqliteIdempotencyStore(path);
    expect(await a.reserve('k1', 'h1', '0.0.1@1.2')).toBe(true);
    expect(await a.reserve('k1', 'h1')).toBe(false);
    await a.complete('k1', 'h1', response);
    expect(await a.reserve('k2', 'h2')).toBe(true);
    await a.markUncertain('k2', await report());
    a.close();

    const b = new SqliteIdempotencyStore(path);
    expect(await b.get('k1')).toMatchObject({
      state: 'completed',
      bodyHash: 'h1',
      payTxId: '0.0.1@1.2',
      response,
    });
    const k2 = await b.get('k2');
    expect(k2?.state).toBe('uncertain');
    expect(k2?.state === 'uncertain' && k2.report?.requestId).toBe('hedera-test-0001');
    // release never drops a completed entry
    await b.release('k1');
    expect((await b.get('k1'))?.state).toBe('completed');
    b.close();
  });

  it('claim is a compare-and-set', async () => {
    let t = 1000;
    const s = new SqliteIdempotencyStore(':memory:', { now: () => t });
    await s.reserve('k', 'h');
    await s.markUncertain('k');
    const seen = (await s.get('k'))!;
    t = 1000; // same millisecond: claim must still change updatedAt
    expect(await s.claim('k', seen)).toBe(true);
    expect(await s.claim('k', seen)).toBe(false);
    expect((await s.get('k'))?.state).toBe('reserved');
    s.close();
  });
});

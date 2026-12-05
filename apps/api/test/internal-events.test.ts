import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { HcsEvent } from '@sentinel/shared';
import type { FacilitatorClient } from '@x402/core/server';
import { beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createMockCheckService } from '../src/check/mock.js';
import { loadConfig } from '../src/config.js';
import { DisabledPublisher, FakeHcsPublisher } from '../src/hedera/publisher.js';
import { InMemoryIdempotencyStore } from '../src/x402/store.js';

// EXAMPLE secret and IDs only.
const SECRET = 'example-internal-secret-0123456789abcdef';
const OPERATOR = '0.0.1111';
const TEAM = '0.0.4444';
const examples = JSON.parse(
  readFileSync(
    fileURLToPath(new URL('../../../shared/examples/hcs-events.example.json', import.meta.url)),
    'utf8',
  ),
) as HcsEvent[];
const decision = examples.find((e) => e.type === 'decision')!;
const swapResult = examples.find((e) => e.type === 'swap_result')!;
const servicePayment = examples.find((e) => e.type === 'service_payment')!;
const inputExpense: HcsEvent = {
  ...servicePayment,
  type: 'input_expense',
  txId: '0.0.1111@1764943300.000000000',
};

const noFacilitator = {} as FacilitatorClient; // never called by these routes

function build(env: Record<string, string>, publisher = new FakeHcsPublisher()) {
  const config = loadConfig({ HEDERA_OPERATOR_ID: OPERATOR, TEAM_ACCOUNT_IDS: TEAM, ...env });
  const app = createApp({
    config,
    checkService: createMockCheckService(config),
    facilitator: noFacilitator,
    store: new InMemoryIdempotencyStore(),
    publisher,
    logger: { error: () => {} },
  });
  return { app, publisher };
}

let app: ReturnType<typeof createApp>;
let publisher: FakeHcsPublisher;
beforeEach(() => {
  ({ app, publisher } = build({ INTERNAL_EVENTS_SECRET: SECRET }));
});

const send = (
  b: unknown,
  auth: string | undefined = `Bearer ${SECRET}`,
  a: ReturnType<typeof createApp> = app,
) =>
  a.request('http://sentinel.test/internal/events', {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(auth ? { Authorization: auth } : {}) },
    body: typeof b === 'string' ? b : JSON.stringify(b),
  });

describe('POST /internal/events', () => {
  it('is 503 when no secret is configured', async () => {
    const off = build({}).app;
    const res = await send(decision, `Bearer ${SECRET}`, off);
    expect(res.status).toBe(503);
  });

  it('is 401 with the same body for a missing, wrong or wrong-length token', async () => {
    const bodies: string[] = [];
    for (const auth of [
      '', // no Authorization header at all
      `Bearer ${SECRET.slice(0, -1)}x`, // same length, wrong
      `Bearer ${SECRET}extra`, // longer
      'Bearer x', // shorter
      SECRET, // no Bearer prefix
    ]) {
      const res = await send(decision, auth);
      expect(res.status).toBe(401);
      bodies.push(await res.text());
    }
    expect(new Set(bodies).size).toBe(1);
    expect(publisher.events).toHaveLength(0);
  });

  it('refuses service_payment and input_expense with 403', async () => {
    for (const e of [servicePayment, inputExpense]) {
      const res = await send(e);
      expect(res.status).toBe(403);
      expect(((await res.json()) as { error: string }).error).toBe('EVENT_TYPE_FORBIDDEN');
    }
    expect(publisher.events).toHaveLength(0);
  });

  it('is 400 with field errors for an invalid event or non-JSON', async () => {
    const res = await send({ ...decision, verdict: undefined, amount: { raw: 'x' } });
    expect(res.status).toBe(400);
    const j = (await res.json()) as { fields: { field: string }[] };
    const fields = j.fields.map((f) => f.field);
    expect(fields).toContain('amount.raw');
    const missing = await send({ ...decision, verdict: undefined });
    expect(missing.status).toBe(400);
    expect(((await missing.json()) as { fields: { field: string }[] }).fields).toEqual([
      { field: 'verdict', message: 'verdict is required when type is decision' },
    ]);
    expect((await send('{nope')).status).toBe(400);
  });

  it('is 422 when a team account is marked team: false', async () => {
    for (const id of [OPERATOR, TEAM]) {
      const res = await send({ ...decision, counterparty: { id, team: false } });
      expect(res.status).toBe(422);
      expect(((await res.json()) as { error: string }).error).toBe('TEAM_MISMATCH');
    }
  });

  it('is 422 on a network mismatch', async () => {
    const res = await send({ ...decision, network: 'hedera:mainnet' });
    expect(res.status).toBe(422);
    expect(((await res.json()) as { error: string }).error).toBe('NETWORK_MISMATCH');
  });

  it('is 413 for a body over 4 KB', async () => {
    const big = JSON.stringify({ ...decision, pad: 'x'.repeat(5000) });
    const res = await send(big);
    expect(res.status).toBe(413);
    expect(publisher.events).toHaveLength(0);
  });

  it('publishes decision and swap_result events and returns 201', async () => {
    const d = { ...decision, counterparty: { id: OPERATOR, team: true } };
    const r1 = await send(d);
    expect(r1.status).toBe(201);
    expect(await r1.json()).toEqual({
      topicId: '0.0.5005',
      sequenceNumber: 1,
      txId: '0.0.1111@1700000000.000000001',
    });
    const r2 = await send(swapResult);
    expect(r2.status).toBe(201);
    expect(((await r2.json()) as { sequenceNumber: number }).sequenceNumber).toBe(2);
    expect(publisher.events).toEqual([d, swapResult]);
  });

  it('is 502 when the publisher fails', async () => {
    publisher.failNext = 1;
    expect((await send(decision)).status).toBe(502);
    const disabled = build(
      { INTERNAL_EVENTS_SECRET: SECRET },
      new DisabledPublisher('HCS_TOPIC_ID not set') as unknown as FakeHcsPublisher,
    ).app;
    expect((await send(decision, `Bearer ${SECRET}`, disabled)).status).toBe(502);
  });
});

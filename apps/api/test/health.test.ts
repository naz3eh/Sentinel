import { describe, expect, it } from 'vitest';
import { buildAppFromEnv } from '../src/app.js';

describe('GET /health', () => {
  it('returns ok', async () => {
    const { app } = buildAppFromEnv({ IDEMPOTENCY_DB_PATH: ':memory:' });
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, service: 'sentinel-api' });
  });

  it('starts with no operator or topic: HCS off, sample mode works', async () => {
    const { app, publisher } = buildAppFromEnv({ IDEMPOTENCY_DB_PATH: ':memory:' });
    expect(publisher.enabled).toBe(false);
    const res = await app.request('/v1/check?mode=sample', {
      method: 'POST',
      body: JSON.stringify({
        direction: 'HBAR_TO_USDC',
        amountIn: '100000000',
        limits: { maxPriceImpactBps: 100, maxSlippageBps: 50 },
      }),
    });
    expect(res.status).toBe(200);
  });
});

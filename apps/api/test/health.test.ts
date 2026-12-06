import { readFileSync } from 'node:fs';
import { CheckReport } from '@sentinel/shared';
import * as markets from '../src/markets/check.js';
import { describe, expect, it, vi, afterEach } from 'vitest';
import { buildAppFromEnv } from '../src/app.js';

afterEach(() => vi.restoreAllMocks());

describe('GET /health', () => {
  it('returns ok', async () => {
    const { app } = buildAppFromEnv({ IDEMPOTENCY_DB_PATH: ':memory:' });
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, service: 'sentinel-api' });
  });

  it('starts with no operator or topic: HCS off, sample mode works', async () => {
    const recorded = CheckReport.parse(
      JSON.parse(readFileSync(new URL('../evidence/testnet-wait.json', import.meta.url), 'utf8')),
    );
    const read = vi.spyOn(markets, 'runMarketCheck').mockResolvedValue(recorded);
    const { app, publisher } = buildAppFromEnv({ IDEMPOTENCY_DB_PATH: ':memory:' });
    expect(publisher.enabled).toBe(false);
    const res = await app.request('/v1/check?mode=sample', {
      method: 'POST',
      body: JSON.stringify({
        requestId: recorded.requestId,
        direction: 'HBAR_TO_USDC',
        amountIn: '100000000',
        limits: { maxPriceImpactBps: 100, maxSlippageBps: 50 },
      }),
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ report: { reportHash: recorded.reportHash } });
    expect(read).toHaveBeenCalledOnce();
  });
});

describe('CORS for the demo web app', () => {
  it('answers a preflight for /v1/check and exposes the x402 headers, but not for /internal', async () => {
    const { app } = buildAppFromEnv({ IDEMPOTENCY_DB_PATH: ':memory:' });
    const pre = await app.request('/v1/check', {
      method: 'OPTIONS',
      headers: {
        Origin: 'https://web.example',
        'Access-Control-Request-Method': 'POST',
        'Access-Control-Request-Headers': 'content-type,payment-signature',
      },
    });
    expect(pre.headers.get('access-control-allow-origin')).toBe('*');
    const get = await app.request('/health', { headers: { Origin: 'https://web.example' } });
    expect(get.headers.get('access-control-expose-headers')).toMatch(/PAYMENT-REQUIRED/);
    const internal = await app.request('/internal/events', {
      method: 'OPTIONS',
      headers: { Origin: 'https://web.example', 'Access-Control-Request-Method': 'POST' },
    });
    expect(internal.headers.get('access-control-allow-origin')).toBeNull();
  });
});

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

import { describe, expect, it, vi, afterEach } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PrivateKey } from '@hiero-ledger/sdk';
import { CheckReport, verifyReportHash } from '@sentinel/shared';
import type { FacilitatorClient } from '@x402/core/server';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { payTxIdFromPayload } from '../src/x402/paid-check.js';
import { InMemoryIdempotencyStore } from '../src/x402/store.js';
import { createMarketService } from '../src/check/live.js';
import { Journal } from '../src/treasury/journal.js';
import { modelDecision, paidBuyer } from '../src/treasury/services.js';
import type { Caps } from '../src/treasury/policy.js';
import { withReportHash } from '@sentinel/shared';

afterEach(() => vi.unstubAllGlobals());
const account = '0.0.4444',
  seller = '0.0.3333',
  host = 'https://test.example';
const order = {
  requestId: 'offline-paid-test',
  amountIn: '100000000',
  direction: 'HBAR_TO_USDC' as const,
};
const caps = { usdcPerDay: 20000n } as Caps;
const testnet = CheckReport.parse(
  JSON.parse(readFileSync(new URL('../evidence/testnet-wait.json', import.meta.url), 'utf8')),
);
function localServer() {
  const settle = vi.fn<FacilitatorClient['settle']>(async (p) => ({
    success: true,
    payer: account,
    network: 'hedera:testnet',
    transaction: payTxIdFromPayload(p)!,
  }));
  const facilitator: FacilitatorClient = {
    settle,
    verify: async () => ({ isValid: true, payer: account }),
    getSupported: async () => ({
      kinds: [
        {
          x402Version: 2,
          scheme: 'exact',
          network: 'hedera:testnet',
          extra: { feePayer: '0.0.7777' },
        },
      ],
      signers: {},
      extensions: [],
    }),
  };
  const path = join(mkdtempSync(join(tmpdir(), 'sentinel-payment-')), 'wallet.sqlite');
  const j = new Journal(path, account);
  const key = PrivateKey.generateECDSA();
  const service = createMarketService('hedera:testnet', async (_, mode) =>
    withReportHash({ ...testnet, mode, requestId: order.requestId }),
  );
  const app = createApp({
    config: loadConfig({ SELLER_ACCOUNT_ID: seller }),
    checkService: service,
    facilitator,
    store: new InMemoryIdempotencyStore(),
  });
  return { path, j, key, app, settle };
}
describe('treasury service adapters', () => {
  it('uses the production 402 flow and replays the same signed bytes after a lost response', async () => {
    const { path, j, key, app, settle } = localServer();
    let lost = true;
    const signatures: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      const signature = new Headers(init.headers).get('PAYMENT-SIGNATURE');
      if (signature) signatures.push(signature);
      const response = await app.request(url, init);
      if (signature && response.status === 200 && lost) {
        lost = false;
        throw new Error('dropped response');
      }
      return response;
    });
    await expect(
      paidBuyer(host, seller, account, key, 10000n, caps, j, () => false)(order),
    ).rejects.toThrow('dropped response');
    expect(j.spent(Date.now()).usdc).toBe(10000n);
    j.close();
    const reopened = new Journal(path, account);
    const r = await paidBuyer(
      host,
      seller,
      account,
      key,
      10000n,
      caps,
      reopened,
      () => false,
    )(order);
    expect(verifyReportHash(r)).toBe(true);
    expect(r.verdict).toBe('wait');
    expect(r.mode).toBe('paid');
    expect(signatures[0]).toBe(signatures[1]);
    expect(settle).toHaveBeenCalledOnce();
    expect(reopened.payment(order.requestId)?.settlement).toMatch(/^0\.0\.7777@/);
    reopened.close();
  });
  it('rejects a different seller and excessive price before signing', async () => {
    const { j, key, app, settle } = localServer();
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => app.request(url, init));
    for (const [s, price] of [
      [seller, 10n],
      ['0.0.8888', 10000n],
    ] as const) {
      await expect(
        paidBuyer(host, s, account, key, price, caps, j, () => false)(order),
      ).rejects.toThrow('No acceptable');
    }
    expect(j.payment(order.requestId)).toBeUndefined();
    expect(settle).not.toHaveBeenCalled();
    j.close();
  });
  it('passes treasury observations to a model endpoint and reads the structured choice', async () => {
    const f = vi.fn(async () =>
      Response.json({
        choices: [
          {
            message: {
              content:
                '{"action":"wait","amountIn":"0","reason":"The pool diverges from the oracle."}',
            },
          },
        ],
      }),
    );
    vi.stubGlobal('fetch', f);
    const observation = { oracleDeviationBps: 699, targetUsdcBps: 5000 };
    const result = await modelDecision(
      'http://localhost:11434/v1/chat/completions',
      'local-model',
    )(observation);
    expect(result.action).toBe('wait');
    expect(f).toHaveBeenCalledWith(
      'http://localhost:11434/v1/chat/completions',
      expect.objectContaining({ body: expect.stringContaining('oracleDeviationBps') }),
    );
  });
});

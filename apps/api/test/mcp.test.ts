import { PrivateKey, Transaction, TransferTransaction } from '@hiero-ledger/sdk';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { CheckReport, verifyReportHash, type HcsEvent } from '@sentinel/shared';
import type { FacilitatorClient } from '@x402/core/server';
import type {
  PaymentPayload,
  PaymentRequirements,
  SettleResponse,
  SupportedResponse,
  VerifyResponse,
} from '@x402/core/types';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createMockCheckService } from '../src/check/mock.js';
import type { CheckService } from '../src/check/service.js';
import { isTeamAccount, loadConfig, type Config } from '../src/config.js';
import { publishPaidChecks } from '../src/hedera/events.js';
import { FakeHcsPublisher } from '../src/hedera/publisher.js';
import {
  MCP_TOOL_NAME,
  SAMPLE_NO_PAYER_LINE,
  describeMcpPayer,
  resolveMcpPayer,
} from '../src/mcp/server.js';
import type { PaidCheckRecord } from '../src/x402/paid-check.js';
import { InMemoryIdempotencyStore } from '../src/x402/store.js';

// Everything here is a test fake: no network, no funds. The payer key is generated per run and
// never printed. IDs marked FAKE/EXAMPLE are not real accounts.
const FAKE_SELLER = '0.0.1234';
const FAKE_MCP_PAYER = '0.0.4321';
const FAKE_FEE_PAYER = '0.0.9185802';
const FAKE_TX_ID = `${FAKE_FEE_PAYER}@1700000000.123456789`; // EXAMPLE tx id, never submitted
const USDC = '0.0.429274';

interface SeenPayment {
  payload: PaymentPayload;
  requirements: PaymentRequirements;
}

class FakeFacilitator implements FacilitatorClient {
  calls = { verify: 0, settle: 0, getSupported: 0 };
  verified: SeenPayment[] = [];
  settleResult: SettleResponse = {
    success: true,
    payer: FAKE_MCP_PAYER,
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
  async verify(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<VerifyResponse> {
    this.calls.verify++;
    this.verified.push({ payload, requirements });
    return { isValid: true, payer: FAKE_MCP_PAYER };
  }
  async settle(): Promise<SettleResponse> {
    this.calls.settle++;
    return this.settleResult;
  }
}

const silent = { error: () => {} };
const FIXED_NOW = new Date('2026-12-05T14:00:00.000Z');

let facilitator: FakeFacilitator;
let paidRecords: PaidCheckRecord[];
let publisher: FakeHcsPublisher;
let checkHits: { paymentHeader: string | null; url: string }[];
let payerKey: PrivateKey;
let clients: Client[];

function appConfig(over: Record<string, string> = {}): Config {
  return loadConfig({ SELLER_ACCOUNT_ID: FAKE_SELLER, ...over });
}

function withPayer(c: Config): Config {
  return { ...c, mcpPayerAccountId: FAKE_MCP_PAYER, mcpPayerKey: payerKey.toStringRaw() };
}

function buildApp(
  opts: {
    config?: Config;
    mcpConfig?: Config;
    checkService?: CheckService;
  } = {},
) {
  const config = opts.config ?? withPayer(appConfig());
  const mcpConfig = opts.mcpConfig ?? config;
  const hook = publishPaidChecks(publisher, mcpConfig, silent, () => FIXED_NOW);
  const app = createApp({
    config,
    checkService: opts.checkService ?? createMockCheckService(config, { now: () => FIXED_NOW }),
    facilitator,
    store: new InMemoryIdempotencyStore(),
    onPaidCheck: async (r) => {
      paidRecords.push(r);
      await hook(r);
    },
    logger: silent,
    mcp: { config: mcpConfig },
  });
  // The MCP client talks to the app in-process; the tool reaches /v1/check via app.fetch itself.
  const appFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
    app.fetch(new Request(input, init));
  return { app, appFetch };
}

/** An MCP client connected to the app in-process (custom fetch into app.fetch). */
async function connect(appFetch: (i: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
  const client = new Client({ name: 'sentinel-test', version: '0.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL('http://sentinel.test/mcp'), {
    fetch: (input, init) => appFetch(input, init),
  });
  await client.connect(transport);
  clients.push(client);
  return client;
}

const args = (over: Record<string, unknown> = {}) => ({
  direction: 'HBAR_TO_USDC',
  amountIn: '5000000000000', // 50,000 HBAR: resize under the mock at 100 bps
  limits: { maxPriceImpactBps: 100, maxSlippageBps: 50 },
  requestId: 'mcp-test-0001',
  ...over,
});

interface Structured {
  report: CheckReport;
  settlement: Record<string, string> | null;
  sample: boolean;
}

const textOf = (r: { content?: unknown }): string => {
  const c = (r.content as { type: string; text: string }[] | undefined) ?? [];
  return c
    .filter((b) => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
};

beforeEach(() => {
  facilitator = new FakeFacilitator();
  paidRecords = [];
  publisher = new FakeHcsPublisher();
  checkHits = [];
  payerKey = PrivateKey.generateECDSA();
  clients = [];
});

afterEach(async () => {
  for (const c of clients) await c.close().catch(() => {});
});

// To observe each /v1/check hit, these apps set SENTINEL_SELF_URL to the app's own test origin and
// inject an httpFetch that records the request and then calls app.fetch (still no network).
function buildObserved(opts: Parameters<typeof buildApp>[0] = {}) {
  const config = { ...(opts.config ?? withPayer(appConfig())), selfUrl: 'http://sentinel.test' };
  const mcpConfig = opts.mcpConfig
    ? { ...opts.mcpConfig, selfUrl: 'http://sentinel.test' }
    : config;
  const hook = publishPaidChecks(publisher, mcpConfig, silent, () => FIXED_NOW);
  // Called only after `app` below is assigned.
  const appFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    if (new URL(req.url).pathname === '/v1/check') {
      checkHits.push({ paymentHeader: req.headers.get('PAYMENT-SIGNATURE'), url: req.url });
    }
    return app.fetch(req);
  };
  const app = createApp({
    config,
    checkService: opts.checkService ?? createMockCheckService(config, { now: () => FIXED_NOW }),
    facilitator,
    store: new InMemoryIdempotencyStore(),
    onPaidCheck: async (r) => {
      paidRecords.push(r);
      await hook(r);
    },
    logger: silent,
    mcp: { config: mcpConfig, httpFetch: (i, init) => appFetch(i, init) },
  });
  return { app, appFetch };
}

describe('MCP /mcp (sentinel_check)', () => {
  it('1. tools/list returns exactly sentinel_check with the input schema fields', async () => {
    const { appFetch } = buildApp();
    const client = await connect(appFetch);
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual([MCP_TOOL_NAME]);
    const schema = tools[0]!.inputSchema as {
      properties: Record<string, { properties?: Record<string, unknown>; description?: string }>;
      required: string[];
    };
    expect(Object.keys(schema.properties).sort()).toEqual(
      ['amountIn', 'direction', 'limits', 'mode', 'requestId'].sort(),
    );
    expect(schema.required.sort()).toEqual(['amountIn', 'direction', 'limits']);
    expect(Object.keys(schema.properties.limits!.properties!).sort()).toEqual(
      [
        'maxOracleDeviationBps',
        'maxPriceImpactBps',
        'maxSlippageBps',
        'maxSourceAgeSeconds',
      ].sort(),
    );
    expect(schema.properties.amountIn!.description).toMatch(/100 HBAR = "10000000000"/);
    expect(tools[0]!.outputSchema).toBeTruthy();
  });

  it('2a. mode "sample": SAMPLE MODE line, sample: true, zero facilitator calls', async () => {
    const { appFetch } = buildObserved();
    const client = await connect(appFetch);
    const r = await client.callTool({ name: MCP_TOOL_NAME, arguments: args({ mode: 'sample' }) });
    expect(r.isError).toBeFalsy();
    const text = textOf(r);
    expect(text.split('\n')[0]).toMatch(/^SAMPLE MODE:/);
    expect(text).toContain('settlementId: none (sample)');
    const sc = r.structuredContent as unknown as Structured;
    expect(sc.sample).toBe(true);
    expect(sc.settlement).toBeNull();
    expect(sc.report.mode).toBe('sample');
    expect(facilitator.calls).toEqual({ verify: 0, settle: 0, getSupported: 0 });
    expect(checkHits).toHaveLength(1);
    expect(checkHits[0]!.url).toMatch(/\?mode=sample$/);
    expect(paidRecords).toHaveLength(0);
  });

  it('2b. no payer configured: the same, with the "no payer account configured" wording', async () => {
    const { appFetch } = buildObserved({ config: appConfig() });
    const client = await connect(appFetch);
    const r = await client.callTool({ name: MCP_TOOL_NAME, arguments: args() });
    expect(r.isError).toBeFalsy();
    const lines = textOf(r).split('\n');
    expect(lines[0]).toBe(SAMPLE_NO_PAYER_LINE);
    expect(lines[0]).toContain('no payer account configured');
    expect(lines[1]).toMatch(/^RESIZE \(PRICE_IMPACT_EXCEEDED\): MOCK:/);
    expect((r.structuredContent as unknown as Structured).sample).toBe(true);
    expect(facilitator.calls).toEqual({ verify: 0, settle: 0, getSupported: 0 });
  });

  it('3. paid: pays through /v1/check, report is valid, service_payment is team', async () => {
    const { appFetch } = buildObserved();
    const client = await connect(appFetch);
    const r = await client.callTool({ name: MCP_TOOL_NAME, arguments: args() });
    expect(r.isError).toBeFalsy();

    // 402 first, then the paid retry carrying PAYMENT-SIGNATURE.
    expect(checkHits.map((h) => h.paymentHeader !== null)).toEqual([false, true]);
    expect(facilitator.calls.verify).toBe(1);
    expect(facilitator.calls.settle).toBe(1);

    // The signed transfer moves exactly the price in USDC from the MCP payer to the seller.
    const { payload, requirements } = facilitator.verified[0]!;
    expect(requirements).toMatchObject({ payTo: FAKE_SELLER, amount: '10000', asset: USDC });
    const tx = Transaction.fromBytes(Buffer.from(String(payload.payload.transaction), 'base64'));
    expect(tx).toBeInstanceOf(TransferTransaction);
    const transfers = (tx as TransferTransaction).tokenTransfers.get(USDC)!;
    expect(transfers.get(FAKE_MCP_PAYER)?.toString()).toBe('-10000');
    expect(transfers.get(FAKE_SELLER)?.toString()).toBe('10000');

    const text = textOf(r);
    const lines = text.split('\n');
    expect(lines[0]).toMatch(/^RESIZE \(PRICE_IMPACT_EXCEEDED\): MOCK: /);
    expect(text).toContain('amountIn: 50000 HBAR');
    expect(text).toContain('largestPassingSize: 10000 HBAR');
    // The report's USDC leg is the swap token (0.0.5449); it still shows as USDC.
    expect(text).toMatch(/expectedOutput: [0-9.]+ USDC \(minOutput [0-9.]+ USDC/);
    expect(text).toContain('priceImpact: 5% (limit 1%)');
    expect(text).toContain(
      `settlementId: ${FAKE_TX_ID} (https://hashscan.io/testnet/transaction/0.0.9185802-1700000000-123456789)`,
    );
    expect(text).not.toMatch(/SAMPLE MODE/);

    const sc = r.structuredContent as unknown as Structured;
    expect(sc.sample).toBe(false);
    expect(CheckReport.safeParse(sc.report).success).toBe(true);
    expect(verifyReportHash(sc.report)).toBe(true);
    expect(sc.report.mode).toBe('paid');
    expect(text).toContain(`reportHash: ${sc.report.reportHash}`);
    expect(sc.settlement).toMatchObject({ settlementId: FAKE_TX_ID, payer: FAKE_MCP_PAYER });

    expect(paidRecords).toHaveLength(1);
    expect(paidRecords[0]!.payer).toBe(FAKE_MCP_PAYER);
    expect(publisher.events).toHaveLength(1);
    const ev = publisher.events[0] as HcsEvent & { counterparty: { id: string; team: boolean } };
    expect(ev.type).toBe('service_payment');
    expect(ev.counterparty).toEqual({ id: FAKE_MCP_PAYER, team: true });
  });

  it('3b. the default in-process path (no SENTINEL_SELF_URL) also pays through /v1/check', async () => {
    const { appFetch } = buildApp();
    const client = await connect(appFetch);
    const r = await client.callTool({ name: MCP_TOOL_NAME, arguments: args() });
    expect(r.isError).toBeFalsy();
    expect(facilitator.calls).toMatchObject({ verify: 1, settle: 1 });
    expect(paidRecords).toHaveLength(1);
    expect(textOf(r)).toContain(`settlementId: ${FAKE_TX_ID}`);
  });

  for (const [name, gatewayOver] of [
    ['payTo', { SELLER_ACCOUNT_ID: '0.0.6666' }],
    ['price', { X402_PRICE_USDC: '0.02' }],
  ] as const) {
    it(`4. guard: a different ${name} at the gateway is refused, nothing signed or settled`, async () => {
      const mcpConfig = withPayer(appConfig());
      const gateway = withPayer(appConfig(gatewayOver));
      const { appFetch } = buildObserved({ config: gateway, mcpConfig });
      const client = await connect(appFetch);
      const r = await client.callTool({ name: MCP_TOOL_NAME, arguments: args() });
      expect(r.isError).toBe(true);
      expect(textOf(r)).toMatch(/^Refused to pay: .*Nothing was signed or paid\.$/);
      expect(textOf(r)).toContain(name === 'payTo' ? 'payTo' : 'amount');
      // Only the unpaid request reached /v1/check: no PAYMENT-SIGNATURE was ever sent.
      expect(checkHits.map((h) => h.paymentHeader)).toEqual([null]);
      expect(facilitator.calls.verify).toBe(0);
      expect(facilitator.calls.settle).toBe(0);
      expect(paidRecords).toHaveLength(0);
    });
  }

  it('5. a decimal amountIn is a tool error before any /v1/check call', async () => {
    const { appFetch } = buildObserved();
    const client = await connect(appFetch);
    const r = await client.callTool({ name: MCP_TOOL_NAME, arguments: args({ amountIn: '1.5' }) });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/amountIn/);
    expect(textOf(r)).not.toMatch(/\n\s+at /); // no stack trace
    expect(checkHits).toHaveLength(0);
    expect(facilitator.calls).toEqual({ verify: 0, settle: 0, getSupported: 0 });
  });

  it('6. the check throws (502): a plain-language tool error, nothing settled', async () => {
    const { appFetch } = buildObserved({
      checkService: { check: async () => Promise.reject(new Error('boom at secret/path.ts:1')) },
    });
    const client = await connect(appFetch);
    const r = await client.callTool({ name: MCP_TOOL_NAME, arguments: args() });
    expect(r.isError).toBe(true);
    const text = textOf(r);
    expect(text).toMatch(/could not be completed/);
    expect(text).toMatch(/not been charged/);
    expect(text).toContain('HTTP 502');
    expect(text).not.toContain('boom');
    expect(text).not.toMatch(/\n\s+at /);
    expect(facilitator.calls.settle).toBe(0);
  });

  it('GET and DELETE /mcp answer as stateless mode specifies (405)', async () => {
    const { app } = buildApp();
    for (const method of ['GET', 'DELETE']) {
      const res = await app.request('http://sentinel.test/mcp', {
        method,
        headers: { accept: 'application/json, text/event-stream' },
      });
      expect(res.status).toBe(405);
    }
  });
});

describe('MCP payer config and team marking', () => {
  it('the MCP payer is a team account; payer status never shows the key', () => {
    const key = PrivateKey.generateECDSA().toStringRaw();
    const c = loadConfig({ MCP_PAYER_ACCOUNT_ID: FAKE_MCP_PAYER, MCP_PAYER_KEY: key });
    expect(isTeamAccount(c, FAKE_MCP_PAYER)).toBe(true);
    expect(isTeamAccount(c, '0.0.999')).toBe(false);
    expect(describeMcpPayer(resolveMcpPayer(c))).toBe(`MCP: paid as ${FAKE_MCP_PAYER}`);
    expect(describeMcpPayer(resolveMcpPayer(loadConfig({})))).toBe('MCP: sample-only (no payer)');
    const bad = resolveMcpPayer({ mcpPayerAccountId: FAKE_MCP_PAYER, mcpPayerKey: 'zz-not-a-key' });
    expect(bad.kind).toBe('sample-only');
    expect(describeMcpPayer(bad)).toMatch(/MCP_PAYER_KEY/);
    expect(describeMcpPayer(bad)).not.toContain('zz-not-a-key');
    expect(
      describeMcpPayer(
        resolveMcpPayer({ mcpPayerAccountId: FAKE_MCP_PAYER, mcpPayerKey: undefined }),
      ),
    ).toMatch(/MCP_PAYER_KEY is not set/);
  });

  it('service_payment counterparty.team is true for TEAM_ACCOUNT_IDS, operator, seller and MCP payer', async () => {
    const c = loadConfig({
      HEDERA_OPERATOR_ID: '0.0.100',
      SELLER_ACCOUNT_ID: '0.0.200',
      TEAM_ACCOUNT_IDS: '0.0.300',
      MCP_PAYER_ACCOUNT_ID: '0.0.400',
    });
    const p = new FakeHcsPublisher();
    const hook = publishPaidChecks(p, c, silent, () => FIXED_NOW);
    const report = (
      (await (
        await createApp({
          config: c,
          checkService: createMockCheckService(c, { now: () => FIXED_NOW }),
          facilitator,
          store: new InMemoryIdempotencyStore(),
          logger: silent,
        }).request('/v1/check?mode=sample', {
          method: 'POST',
          body: JSON.stringify(args()),
        })
      ).json()) as { report: CheckReport }
    ).report;
    for (const payer of ['0.0.100', '0.0.200', '0.0.300', '0.0.400', '0.0.500']) {
      await hook({
        requestId: report.requestId,
        report,
        settlementId: FAKE_TX_ID,
        txId: FAKE_TX_ID,
        payer,
        amount: '10000',
        asset: USDC,
        network: 'hedera:testnet',
      });
    }
    const team = p.events.map((e) => (e as { counterparty: { team: boolean } }).counterparty.team);
    expect(team).toEqual([true, true, true, true, false]);
  });
});

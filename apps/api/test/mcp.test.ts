import { PrivateKey, Transaction, TransferTransaction } from '@hiero-ledger/sdk';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
// The official x402 MCP client (@x402/mcp) is built on the v1 MCP SDK client and transport.
import { StreamableHTTPClientTransport as V1Transport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CheckReport, verifyReportHash, type HcsEvent } from '@sentinel/shared';
import type { FacilitatorClient } from '@x402/core/server';
import type {
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
  SettleResponse,
  SupportedResponse,
  VerifyResponse,
} from '@x402/core/types';
import { createClientHederaSigner } from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import { createx402MCPClient, type x402MCPClient } from '@x402/mcp';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createMockCheckService } from '../src/check/mock.js';
import type { CheckService } from '../src/check/service.js';
import { isTeamAccount, loadConfig, type Config } from '../src/config.js';
import { publishPaidChecks } from '../src/hedera/events.js';
import { FakeHcsPublisher } from '../src/hedera/publisher.js';
import {
  MCP_PAYMENT_META_KEY,
  MCP_PAYMENT_RESPONSE_META_KEY,
  MCP_TOOL_NAME,
} from '../src/mcp/server.js';
import type { PaidCheckRecord } from '../src/x402/paid-check.js';
import { InMemoryIdempotencyStore } from '../src/x402/store.js';

// Everything here is a test fake: no network, no funds. The buyer key is generated per run and
// never printed. IDs marked FAKE/EXAMPLE are not real accounts. The server holds no key at all.
const FAKE_SELLER = '0.0.1234';
const FAKE_BUYER = '0.0.4321';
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
  async verify(
    payload: PaymentPayload,
    requirements: PaymentRequirements,
  ): Promise<VerifyResponse> {
    this.calls.verify++;
    this.verified.push({ payload, requirements });
    return { isValid: true, payer: FAKE_BUYER };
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
let buyerKey: PrivateKey;
let clients: { close(): Promise<void> }[];

function appConfig(over: Record<string, string> = {}): Config {
  return loadConfig({ SELLER_ACCOUNT_ID: FAKE_SELLER, ...over });
}

function buildApp(
  opts: {
    config?: Config;
    mcpConfig?: Config;
    checkService?: CheckService;
  } = {},
) {
  const config = opts.config ?? appConfig();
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

/**
 * A buyer: the official x402 MCP client (@x402/mcp) around an MCP client, paying with its own
 * locally generated test key. It refuses anything but USDC to our seller, at most `maxRaw`.
 */
async function connectBuyer(
  appFetch: (i: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  maxRaw = '10000',
): Promise<x402MCPClient> {
  const signer = createClientHederaSigner(FAKE_BUYER, buyerKey, { network: 'hedera:testnet' });
  const buyer = createx402MCPClient({
    name: 'sentinel-test-buyer',
    version: '0.0.0',
    schemes: [{ network: 'hedera:testnet', client: new ExactHederaScheme(signer) }],
    spendControls: {
      maxAmountPerPayment: false,
      allowedAssets: [{ network: 'hedera:testnet', asset: USDC, maxAmountPerPayment: maxRaw }],
    },
    autoPayment: true,
  });
  await buyer.connect(
    new V1Transport(new URL('http://sentinel.test/mcp'), {
      fetch: (input, init) => appFetch(input, init),
    }),
  );
  clients.push(buyer);
  return buyer;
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
  buyerKey = PrivateKey.generateECDSA();
  clients = [];
});

afterEach(async () => {
  for (const c of clients) await c.close().catch(() => {});
});

// To observe each /v1/check hit, these apps set SENTINEL_SELF_URL to the app's own test origin and
// inject an httpFetch that records the request and then calls app.fetch (still no network).
function buildObserved(opts: Parameters<typeof buildApp>[0] = {}) {
  const config = { ...(opts.config ?? appConfig()), selfUrl: 'http://sentinel.test' };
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

  it('2b. a hosted call without payment returns the x402 terms and never verifies, settles or signs', async () => {
    const { app, appFetch } = buildObserved();
    const client = await connect(appFetch);
    const r = await client.callTool({ name: MCP_TOOL_NAME, arguments: args() });

    // Transport step 1: isError, PaymentRequired in structuredContent and as JSON text.
    expect(r.isError).toBe(true);
    const pr = r.structuredContent as unknown as PaymentRequired;
    expect(pr.x402Version).toBe(2);
    expect(pr.accepts).toHaveLength(1);
    expect(pr.accepts[0]).toMatchObject({
      scheme: 'exact',
      network: 'hedera:testnet',
      asset: USDC,
      payTo: FAKE_SELLER,
      amount: '10000',
    });
    expect(JSON.parse(textOf(r))).toEqual(pr);

    // The same terms as the REST 402.
    const rest = await app.request('http://sentinel.test/v1/check', {
      method: 'POST',
      body: JSON.stringify(args()),
    });
    expect(rest.status).toBe(402);
    expect(((await rest.json()) as PaymentRequired).accepts).toEqual(pr.accepts);

    // Nothing was verified, settled or signed on our side: the tool's one /v1/check call carried no
    // PAYMENT-SIGNATURE, and the facilitator only answered /supported (to build the terms).
    expect(facilitator.calls.verify).toBe(0);
    expect(facilitator.calls.settle).toBe(0);
    expect(checkHits.map((h) => h.paymentHeader)).toEqual([null]);
    expect(paidRecords).toHaveLength(0);
    expect(publisher.events).toHaveLength(0);
  });

  it('3. a buyer with its own key gets the terms, signs, pays over _meta and gets the report', async () => {
    const { appFetch } = buildObserved();
    const buyer = await connectBuyer(appFetch);
    const r = await buyer.callTool(MCP_TOOL_NAME, args());
    expect(r.isError).toBeFalsy();
    expect(r.paymentMade).toBe(true);

    // 402 first, then the paid retry: the tool forwarded _meta["x402/payment"] as PAYMENT-SIGNATURE.
    expect(checkHits.map((h) => h.paymentHeader !== null)).toEqual([false, true]);
    expect(facilitator.calls.verify).toBe(1);
    expect(facilitator.calls.settle).toBe(1);

    // The buyer signed a transfer of exactly the price in USDC from its own account to the seller.
    const { payload, requirements } = facilitator.verified[0]!;
    expect(requirements).toMatchObject({ payTo: FAKE_SELLER, amount: '10000', asset: USDC });
    const tx = Transaction.fromBytes(Buffer.from(String(payload.payload.transaction), 'base64'));
    expect(tx).toBeInstanceOf(TransferTransaction);
    const transfers = (tx as TransferTransaction).tokenTransfers.get(USDC)!;
    expect(transfers.get(FAKE_BUYER)?.toString()).toBe('-10000');
    expect(transfers.get(FAKE_SELLER)?.toString()).toBe('10000');

    // _meta["x402/payment-response"] carries the SettleResponse.
    expect(r.paymentResponse).toMatchObject({
      success: true,
      transaction: FAKE_TX_ID,
      network: 'hedera:testnet',
      payer: FAKE_BUYER,
    });

    const text = textOf(r);
    expect(text.split('\n')[0]).toMatch(/^RESIZE \(PRICE_IMPACT_EXCEEDED\): MOCK: /);
    expect(text).toContain('amountIn: 50000 HBAR');
    expect(text).toContain('largestPassingSize: 10000 HBAR');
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
    expect(sc.settlement).toMatchObject({ settlementId: FAKE_TX_ID, payer: FAKE_BUYER });

    // Books as for REST: one service_payment from an outside buyer (team: false).
    expect(paidRecords).toHaveLength(1);
    expect(paidRecords[0]!.payer).toBe(FAKE_BUYER);
    expect(publisher.events).toHaveLength(1);
    const ev = publisher.events[0] as HcsEvent & { counterparty: { id: string; team: boolean } };
    expect(ev.type).toBe('service_payment');
    expect(ev.counterparty).toEqual({ id: FAKE_BUYER, team: false });
  });

  it('3b. the default in-process path (no SENTINEL_SELF_URL) also pays through /v1/check', async () => {
    const { appFetch } = buildApp();
    const buyer = await connectBuyer(appFetch);
    const r = await buyer.callTool(MCP_TOOL_NAME, args());
    expect(r.isError).toBeFalsy();
    expect(facilitator.calls).toMatchObject({ verify: 1, settle: 1 });
    expect(paidRecords).toHaveLength(1);
    expect(r.paymentResponse?.transaction).toBe(FAKE_TX_ID);
    expect(textOf(r)).toContain(`settlementId: ${FAKE_TX_ID}`);
  });

  it('4. the same payment for a different request is a tool error (409); the same request replays', async () => {
    const { appFetch } = buildObserved();
    const buyer = await connectBuyer(appFetch);
    expect((await buyer.callTool(MCP_TOOL_NAME, args())).isError).toBeFalsy();
    const payment = facilitator.verified[0]!.payload;

    const client = await connect(appFetch);
    const reused = await client.callTool({
      name: MCP_TOOL_NAME,
      arguments: args({ amountIn: '10000000000' }),
      _meta: { [MCP_PAYMENT_META_KEY]: payment },
    });
    expect(reused.isError).toBe(true);
    expect(textOf(reused)).toContain('payment already used for a different request');
    expect(textOf(reused)).toContain('HTTP 409 PAYMENT_REUSED');

    // The same payment with the same request: the stored result, no second settlement.
    const replay = await client.callTool({
      name: MCP_TOOL_NAME,
      arguments: args(),
      _meta: { [MCP_PAYMENT_META_KEY]: payment },
    });
    expect(replay.isError).toBeFalsy();
    expect(replay._meta?.[MCP_PAYMENT_RESPONSE_META_KEY]).toMatchObject({
      success: true,
      transaction: FAKE_TX_ID,
    });

    expect(facilitator.calls.settle).toBe(1);
    expect(paidRecords).toHaveLength(1);
  });

  it('4b. a malformed _meta payment is a tool error and reaches neither /v1/check nor the facilitator', async () => {
    const { appFetch } = buildObserved();
    const client = await connect(appFetch);
    const r = await client.callTool({
      name: MCP_TOOL_NAME,
      arguments: args(),
      _meta: { [MCP_PAYMENT_META_KEY]: { hello: 'world' } },
    });
    expect(r.isError).toBe(true);
    expect(textOf(r)).toMatch(/not a valid x402 PaymentPayload/);
    expect(checkHits).toHaveLength(0);
    expect(facilitator.calls).toEqual({ verify: 0, settle: 0, getSupported: 0 });
  });

  it('4c. a buyer that refuses the terms signs nothing and the server settles nothing', async () => {
    const { appFetch } = buildObserved({ config: appConfig({ X402_PRICE_USDC: '0.02' }) });
    const buyer = await connectBuyer(appFetch, '10000'); // will pay at most 0.01 USDC
    await expect(buyer.callTool(MCP_TOOL_NAME, args())).rejects.toThrow();
    expect(checkHits.map((h) => h.paymentHeader)).toEqual([null]);
    expect(facilitator.calls.verify).toBe(0);
    expect(facilitator.calls.settle).toBe(0);
  });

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
    const buyer = await connectBuyer(appFetch);
    const r = await buyer.callTool(MCP_TOOL_NAME, args());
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

describe('team marking', () => {
  it('service_payment counterparty.team is true for TEAM_ACCOUNT_IDS, operator and seller only', async () => {
    const c = loadConfig({
      HEDERA_OPERATOR_ID: '0.0.100',
      SELLER_ACCOUNT_ID: '0.0.200',
      TEAM_ACCOUNT_IDS: '0.0.300',
    });
    expect(isTeamAccount(c, '0.0.400')).toBe(false);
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
    for (const payer of ['0.0.100', '0.0.200', '0.0.300', '0.0.400']) {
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
    expect(team).toEqual([true, true, true, false]);
  });
});

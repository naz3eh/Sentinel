import type { PrivateKey } from '@hiero-ledger/sdk';
import {
  createMcpHandler,
  fromJsonSchema,
  McpServer,
  type CallToolResult,
  type McpHttpHandler,
} from '@modelcontextprotocol/server';
import { CheckReport, CheckRequest, type CheckReport as CheckReportT } from '@sentinel/shared';
import { hashscanTxUrl } from '@sentinel/shared/mirror';
import { x402Client } from '@x402/core/client';
import type { PaymentRequirements } from '@x402/core/types';
import { wrapFetchWithPayment } from '@x402/fetch';
import { createClientHederaSigner } from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import { z } from 'zod';
import type { Config } from '../config.js';
import { parseOperatorKey } from '../hedera/client.js';
import type { Logger } from '../x402/paid-check.js';

// The MCP adapter: one tool, `sentinel_check`, that buys a check through POST /v1/check with the
// real x402 flow (402 -> sign -> verify -> settle). It never calls the CheckService directly.
//
// Everything /v1/check returns is treated as data: the report is parsed with the shared schema and
// only numbers, codes and the schema-capped `reason` are put into the tool's text.

export const MCP_TOOL_NAME = 'sentinel_check';

export const SAMPLE_NO_PAYER_LINE =
  'SAMPLE MODE: this server has no payer account configured, so this report is a free sample and was not paid for.';
export const SAMPLE_REQUESTED_LINE =
  'SAMPLE MODE: you asked for a free sample, so this report was not paid for.';

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** The MCP payer, parsed once. */
export interface McpPayer {
  accountId: string;
  key: PrivateKey;
}

export type McpPayerStatus =
  { kind: 'paid'; payer: McpPayer } | { kind: 'sample-only'; reason: string };

/** Resolve the MCP payer from config. Never throws and never includes the key in a reason. */
export function resolveMcpPayer(
  config: Pick<Config, 'mcpPayerAccountId' | 'mcpPayerKey'>,
): McpPayerStatus {
  const { mcpPayerAccountId: accountId, mcpPayerKey: key } = config;
  if (!accountId && !key) return { kind: 'sample-only', reason: 'no payer' };
  if (!accountId) return { kind: 'sample-only', reason: 'MCP_PAYER_ACCOUNT_ID is not set' };
  if (!key) return { kind: 'sample-only', reason: 'MCP_PAYER_KEY is not set' };
  try {
    return { kind: 'paid', payer: { accountId, key: parseOperatorKey(key, 'MCP_PAYER_KEY') } };
  } catch (err) {
    return { kind: 'sample-only', reason: (err as Error).message };
  }
}

/** One line for the startup log. */
export function describeMcpPayer(status: McpPayerStatus): string {
  return status.kind === 'paid'
    ? `MCP: paid as ${status.payer.accountId}`
    : `MCP: sample-only (${status.reason})`;
}

/** What the MCP payer will sign for. Anything else is refused before signing. */
export interface ExpectedPayment {
  network: string;
  scheme: 'exact';
  asset: string;
  payTo: string;
  amount: string;
}

export function expectedPayment(
  config: Pick<Config, 'network' | 'paymentUsdcTokenId' | 'sellerAccountId' | 'priceRaw'>,
): ExpectedPayment | undefined {
  if (!config.sellerAccountId) return undefined;
  return {
    network: config.network,
    scheme: 'exact',
    asset: config.paymentUsdcTokenId,
    payTo: config.sellerAccountId,
    amount: config.priceRaw,
  };
}

/** Why a requirement is refused, or undefined if it is exactly the expected payment. */
export function requirementMismatch(
  r: Pick<PaymentRequirements, 'network' | 'scheme' | 'asset' | 'payTo' | 'amount'>,
  expected: ExpectedPayment,
): string | undefined {
  if (r.network !== expected.network) return `network is not ${expected.network}`;
  if (r.scheme !== expected.scheme) return `scheme is not ${expected.scheme}`;
  if (r.asset !== expected.asset) return `asset is not USDC ${expected.asset}`;
  if (r.payTo !== expected.payTo) return `payTo is not Sentinel's seller ${expected.payTo}`;
  if (r.amount !== expected.amount) return `amount is not the configured price`;
  return undefined;
}

class PaymentRefusedError extends Error {}

export interface SentinelMcpOptions {
  /** Expected payment (network, asset, seller, price) and the payer. */
  config: Config;
  /** Payer status from resolveMcpPayer(config). */
  payer: McpPayerStatus;
  /** Reaches /v1/check. In-process this is the app's own fetch; with SENTINEL_SELF_URL, real HTTP. */
  fetch: FetchLike;
  /** Base URL that /v1/check is resolved against (no trailing slash). */
  baseUrl: string;
  logger?: Logger;
}

// Zod 3 schemas for what /v1/check returns. The report uses the shared schema.
const Settlement = z.object({
  settlementId: z.string().regex(/^0\.0\.[0-9]+@[0-9]+\.[0-9]+$/),
  txId: z.string().regex(/^0\.0\.[0-9]+@[0-9]+\.[0-9]+$/),
  payer: z.string().regex(/^(0\.0\.[0-9]+)?$/),
  network: z.string().regex(/^hedera:(testnet|mainnet)$/),
  amount: z.string().regex(/^[0-9]{1,30}$/),
  asset: z.string().regex(/^0\.0\.[0-9]+$/),
});
type Settlement = z.infer<typeof Settlement>;
const PaidBody = z.object({ report: CheckReport, settlement: Settlement });
const SampleBody = z.object({ report: CheckReport, sample: z.literal(true) });
const ErrorCode = z.object({ error: z.string().regex(/^[A-Za-z0-9_]{1,64}$/) });

const HBAR_ID = '0.0.0';

const INPUT_SCHEMA = {
  type: 'object',
  properties: {
    direction: {
      type: 'string',
      enum: ['HBAR_TO_USDC', 'USDC_TO_HBAR'],
      description:
        'Which way the trade goes on SaucerSwap. HBAR_TO_USDC sells HBAR for USDC; USDC_TO_HBAR sells USDC for HBAR.',
    },
    amountIn: {
      type: 'string',
      pattern: '^[0-9]{1,30}$',
      description:
        'Trade size as a whole-number string in tokenIn\'s smallest unit. HBAR has 8 decimals, so 100 HBAR = "10000000000". USDC has 6 decimals, so 25 USDC = "25000000". No decimal point.',
    },
    limits: {
      type: 'object',
      description: 'Your risk limits in basis points (1 bps = 0.01%, 100 bps = 1%).',
      properties: {
        maxPriceImpactBps: {
          type: 'integer',
          minimum: 0,
          maximum: 100000,
          description: 'Largest acceptable price impact, e.g. 100 = 1%.',
        },
        maxSlippageBps: {
          type: 'integer',
          minimum: 0,
          maximum: 100000,
          description: 'Slippage tolerance used to compute minOutput, e.g. 50 = 0.5%.',
        },
        maxOracleDeviationBps: {
          type: 'integer',
          minimum: 0,
          maximum: 100000,
          description: 'Optional. Largest acceptable gap between pool price and oracle price.',
        },
        maxSourceAgeSeconds: {
          type: 'integer',
          minimum: 1,
          description: 'Optional. Oldest acceptable oracle or pool data, in seconds.',
        },
      },
      required: ['maxPriceImpactBps', 'maxSlippageBps'],
      additionalProperties: false,
    },
    requestId: {
      type: 'string',
      pattern: '^[A-Za-z0-9_-]{8,64}$',
      description: 'Optional. Your own ID for this check (8-64 letters, digits, _ or -).',
    },
    mode: {
      type: 'string',
      enum: ['sample'],
      description:
        'Optional. Set to "sample" for a free, unpaid sample report. Omit to buy a paid check.',
    },
  },
  required: ['direction', 'amountIn', 'limits'],
  additionalProperties: false,
} as const;

const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    report: {
      type: 'object',
      description: 'The full check report (sentinel.check-report/0.1.0), including reportHash.',
    },
    settlement: {
      type: ['object', 'null'],
      description:
        'The x402 settlement (settlementId, txId, payer, network, amount, asset), or null for a sample.',
    },
    sample: { type: 'boolean', description: 'True when the report is a free, unpaid sample.' },
  },
  required: ['report', 'settlement', 'sample'],
} as const;

interface ToolArgs {
  direction: string;
  amountIn: string;
  limits: Record<string, unknown>;
  requestId?: string;
  mode?: 'sample';
}

/** Raw integer string -> whole tokens, string math only. */
export function formatUnits(raw: string, decimals: number): string {
  const s = BigInt(raw)
    .toString()
    .padStart(decimals + 1, '0');
  const whole = s.slice(0, s.length - decimals);
  const frac = s.slice(s.length - decimals).replace(/0+$/, '');
  return frac ? `${whole}.${frac}` : whole;
}

const bpsPct = (bps: number): string => `${formatUnits(String(bps), 2)}%`;

function symbol(tokenId: string, usdcTokenIds: readonly string[]): string {
  if (tokenId === HBAR_ID) return 'HBAR';
  if (usdcTokenIds.includes(tokenId)) return 'USDC';
  return tokenId;
}

/** Collapse control characters so the reason stays on one line. */
const oneLine = (s: string): string => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();

/** The tool's text: verdict line first, then the key numbers, reportHash and settlement. */
export function formatReportText(
  report: CheckReportT,
  settlement: Settlement | null,
  /** Token IDs shown as USDC: the swap USDC (what reports quote) and the payment USDC. */
  usdcTokenIds: readonly string[],
): string {
  const tin = symbol(report.tokenIn.id, usdcTokenIds);
  const tout = symbol(report.tokenOut.id, usdcTokenIds);
  const amt = (raw: string, d: number, sym: string) => `${formatUnits(raw, d)} ${sym}`;
  const lines = [
    `${report.verdict.toUpperCase()} (${report.reasonCode}): ${oneLine(report.reason)}`,
    `amountIn: ${amt(report.amountIn, report.tokenIn.decimals, tin)}`,
    `expectedOutput: ${amt(report.expectedOutput, report.tokenOut.decimals, tout)} (minOutput ${amt(report.minOutput, report.tokenOut.decimals, tout)} at ${bpsPct(report.limits.maxSlippageBps)} slippage)`,
    `priceImpact: ${bpsPct(report.priceImpactBps)} (limit ${bpsPct(report.limits.maxPriceImpactBps)})`,
    `oracleDeviation: ${report.oracleDeviationBps} bps (${bpsPct(report.oracleDeviationBps)})`,
    `largestPassingSize: ${
      report.largestPassingSize === null
        ? 'none'
        : amt(report.largestPassingSize, report.tokenIn.decimals, tin)
    }`,
    ...report.oracle.feeds.map(
      (f) =>
        `oracle ${f.pair}: ${f.price}, ${f.ageSeconds}s old (${f.stale ? 'STALE' : 'fresh'}, expected every ${f.expectedCadenceSeconds}s, updated ${f.updatedAt})`,
    ),
    `expiresAt: ${report.expiresAt}`,
    `reportHash: ${report.reportHash}`,
    settlement
      ? `settlementId: ${settlement.settlementId} (${hashscanTxUrl(report.network, settlement.settlementId)})`
      : 'settlementId: none (sample)',
  ];
  return lines.join('\n');
}

const toolError = (text: string): CallToolResult => ({
  content: [{ type: 'text', text }],
  isError: true,
});

/** Plain-language messages for the error codes /v1/check returns. Unknown codes get a generic one. */
const ERROR_MESSAGES: Record<string, string> = {
  INVALID_REQUEST:
    'Sentinel rejected the request as invalid. Check direction, amountIn and limits.',
  INVALID_MODE: 'Sentinel rejected the request mode.',
  CHECK_FAILED: 'The check could not be completed. You have not been charged. Try again shortly.',
  PAYMENTS_UNAVAILABLE:
    'The payment facilitator could not be reached, so no paid check was made. Try again shortly, or use mode "sample".',
  PAID_MODE_DISABLED:
    'Paid checks are not configured on this Sentinel server. Use mode "sample" for a free sample.',
  PAYMENT_PROCESSING_FAILED: 'The payment could not be processed. Try again.',
  PAYMENT_STATUS_UNKNOWN:
    'Sentinel could not confirm whether the payment settled. Try again shortly.',
  PAYMENT_PENDING: 'The network has not confirmed the payment yet. Try again shortly.',
  PAYMENT_IN_PROGRESS: 'This payment is already being processed. Try again shortly.',
  PAYMENT_REUSED: 'This payment was already used for a different request.',
  INVALID_PAYMENT_HEADER: 'Sentinel could not read the payment.',
};

async function errorFromResponse(res: Response): Promise<string> {
  let code: string | undefined;
  try {
    const parsed = ErrorCode.safeParse(await res.json());
    if (parsed.success) code = parsed.data.error;
  } catch {
    // Not JSON: fall through to the status-only message.
  }
  if (res.status === 402) {
    // The facilitator's reason (e.g. insufficient_funds) is a short code; anything else is dropped.
    const reason = code && /^[a-z0-9_]{1,64}$/.test(code) ? ` (${code})` : '';
    return `The payment was not accepted${reason}. No check was charged.`;
  }
  const known = code ? ERROR_MESSAGES[code] : undefined;
  if (known) return `${known} [HTTP ${res.status} ${code}]`;
  return `Sentinel's /v1/check answered HTTP ${res.status}${code ? ` ${code}` : ''}. The check was not completed.`;
}

/** Build the x402 client for the MCP payer, locked to exactly one acceptable payment. */
function payingFetch(
  base: FetchLike,
  payer: McpPayer,
  expected: ExpectedPayment,
  refusals: string[],
): FetchLike {
  const signer = createClientHederaSigner(payer.accountId, payer.key, {
    network: expected.network,
  });
  const client = new x402Client()
    .register(expected.network as `${string}:${string}`, new ExactHederaScheme(signer))
    // Spend controls first: only our USDC, capped at our price (atomic units).
    .setSpendControls({
      maxAmountPerPayment: false,
      allowedAssets: [
        {
          network: expected.network as `${string}:${string}`,
          asset: expected.asset,
          maxAmountPerPayment: expected.amount,
        },
      ],
    })
    // Then the exact guard: network, scheme, asset, payTo and amount must all match.
    .registerPolicy((_v, reqs) =>
      reqs.filter((r) => {
        const why = requirementMismatch(r, expected);
        if (why) refusals.push(why);
        return why === undefined;
      }),
    )
    .onBeforePaymentCreation(async ({ selectedRequirements }) => {
      // Belt and braces: re-check the one requirement about to be signed.
      const why = requirementMismatch(selectedRequirements, expected);
      if (why) {
        refusals.push(why);
        return { abort: true, reason: why };
      }
      return undefined;
    });
  return wrapFetchWithPayment(base as typeof globalThis.fetch, client);
}

/** One McpServer with the sentinel_check tool. A new one is built for every HTTP request. */
export function createSentinelMcpServer(opts: SentinelMcpOptions): McpServer {
  const { config, payer, baseUrl } = opts;
  const logger = opts.logger ?? console;
  const server = new McpServer({ name: 'sentinel', version: '0.1.0' });

  server.registerTool(
    MCP_TOOL_NAME,
    {
      title: 'Sentinel pre-trade check (HBAR/USDC on SaucerSwap)',
      description:
        'Buys one Sentinel pre-trade check for an HBAR/USDC swap on SaucerSwap (Hedera) and returns a verdict: ' +
        'accept, resize (with the largest size that passes) or wait. Each paid call costs ' +
        `${config.priceUsdc} USDC, paid over x402 by this server's own account. ` +
        'Pass mode "sample" for a free, unpaid sample.',
      inputSchema: fromJsonSchema<ToolArgs>(INPUT_SCHEMA),
      outputSchema: fromJsonSchema(OUTPUT_SCHEMA),
      annotations: { readOnlyHint: false, openWorldHint: true, idempotentHint: false },
    },
    async (args): Promise<CallToolResult> => {
      try {
        const { mode, ...rest } = args;
        const parsed = CheckRequest.safeParse(rest);
        if (!parsed.success) {
          const msg = parsed.error.issues
            .map((i) => `${i.path.join('.') || '(input)'}: ${i.message}`)
            .join('; ');
          return toolError(`Invalid input, nothing was bought: ${msg}`);
        }

        const sampleLine =
          mode === 'sample'
            ? SAMPLE_REQUESTED_LINE
            : payer.kind === 'sample-only'
              ? SAMPLE_NO_PAYER_LINE
              : undefined;
        const init: RequestInit = {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(parsed.data),
          signal: AbortSignal.timeout(90_000),
        };

        let res: Response;
        const refusals: string[] = [];
        if (sampleLine !== undefined || payer.kind !== 'paid') {
          res = await opts.fetch(`${baseUrl}/v1/check?mode=sample`, init);
        } else {
          const expected = expectedPayment(config);
          if (!expected) {
            return toolError(
              'Paid checks are not configured on this Sentinel server (no seller account). Use mode "sample".',
            );
          }
          try {
            res = await payingFetch(
              opts.fetch,
              payer.payer,
              expected,
              refusals,
            )(`${baseUrl}/v1/check`, init);
          } catch (err) {
            const msg = String(err);
            if (refusals.length > 0) throw new PaymentRefusedError(refusals[0]!);
            if (/spendControls/.test(msg)) {
              // Spend controls run before the policy: only our USDC, at most our price.
              throw new PaymentRefusedError('amount or asset is not the configured price in USDC');
            }
            if (/filtered out|aborted/.test(msg)) {
              throw new PaymentRefusedError('it is not the expected payment');
            }
            throw err;
          }
        }

        if (res.status !== 200) return toolError(await errorFromResponse(res));

        const body: unknown = await res.json();
        let report: CheckReportT;
        let settlement: Settlement | null = null;
        if (sampleLine !== undefined) {
          const p = SampleBody.safeParse(body);
          if (!p.success) return toolError('Sentinel returned a report that failed validation.');
          report = p.data.report;
        } else {
          const p = PaidBody.safeParse(body);
          if (!p.success) return toolError('Sentinel returned a report that failed validation.');
          report = p.data.report;
          settlement = p.data.settlement;
        }

        const text = formatReportText(report, settlement, [
          config.swapUsdcTokenId,
          config.paymentUsdcTokenId,
        ]);
        return {
          content: [{ type: 'text', text: sampleLine ? `${sampleLine}\n${text}` : text }],
          structuredContent: { report, settlement, sample: sampleLine !== undefined },
        };
      } catch (err) {
        if (err instanceof PaymentRefusedError) {
          return toolError(
            `Refused to pay: the payment /v1/check asked for does not match this server's configuration (${err.message}). Nothing was signed or paid.`,
          );
        }
        logger.error('sentinel_check tool failed', err);
        return toolError('The check could not be completed because Sentinel could not be reached.');
      }
    },
  );
  return server;
}

export interface McpHandlerOptions {
  config: Config;
  /**
   * In-process fetch into the app (default), used with the origin of each incoming /mcp request.
   * With config.selfUrl set, `httpFetch` (default: global fetch) is used against selfUrl instead.
   */
  appFetch: FetchLike;
  httpFetch?: FetchLike;
  /** Pre-resolved payer; defaults to resolveMcpPayer(config). */
  payer?: McpPayerStatus;
  logger?: Logger;
}

/** Stateless Streamable HTTP: a fresh server per request, no session state. */
export function createSentinelMcpHandler(opts: McpHandlerOptions): McpHttpHandler {
  const { config } = opts;
  const payer = opts.payer ?? resolveMcpPayer(config);
  const logger = opts.logger ?? console;
  return createMcpHandler(
    ({ requestInfo }) => {
      let baseUrl = config.selfUrl;
      let fetchFn = opts.httpFetch ?? ((i, init) => globalThis.fetch(i, init));
      if (!baseUrl) {
        fetchFn = opts.appFetch;
        try {
          baseUrl = requestInfo ? new URL(requestInfo.url).origin : 'http://localhost';
        } catch {
          baseUrl = 'http://localhost';
        }
      }
      return createSentinelMcpServer({ config, payer, fetch: fetchFn, baseUrl, logger });
    },
    {
      onerror: (err) => logger.error('MCP transport error', err),
    },
  );
}

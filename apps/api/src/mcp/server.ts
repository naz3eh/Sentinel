import {
  createMcpHandler,
  fromJsonSchema,
  McpServer,
  type CallToolResult,
  type McpHttpHandler,
} from '@modelcontextprotocol/server';
import { CheckReport, CheckRequest, type CheckReport as CheckReportT } from '@sentinel/shared';
import { hashscanTxUrl } from '@sentinel/shared/mirror';
import { decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { PaymentPayloadV2Schema, PaymentRequiredV2Schema } from '@x402/core/schemas';
import type { PaymentPayload, PaymentRequired, SettleResponse } from '@x402/core/types';
import { z } from 'zod';
import type { Config } from '../config.js';
import type { Logger } from '../x402/paid-check.js';

// The MCP adapter: one tool, `sentinel_check`, that sells the same paid check as POST /v1/check
// using the official x402 MCP transport (x402 specs/transports-v2/mcp.md). The CALLER pays:
//
//   1. No payment in `_meta`: the tool result is `isError: true` with the PaymentRequired terms in
//      `structuredContent` and the same JSON as text in `content[0]` (the REST 402, unchanged).
//   2. The client signs and retries with the PaymentPayload in `params._meta["x402/payment"]`.
//   3. The server forwards it as the PAYMENT-SIGNATURE header to its own POST /v1/check, which does
//      verify, settle, idempotency (409 on reuse) and the HCS service_payment, exactly as for REST.
//      On success the result carries `_meta["x402/payment-response"]` (the SettleResponse).
//
// This server holds no payer key and never signs anything. `mode: "sample"` stays free.
//
// Everything /v1/check returns is treated as data: the report is parsed with the shared schema and
// only numbers, codes and the schema-capped `reason` are put into the tool's text.

export const MCP_TOOL_NAME = 'sentinel_check';
/** Request `_meta` key carrying the client's PaymentPayload (x402 MCP transport). */
export const MCP_PAYMENT_META_KEY = 'x402/payment';
/** Result `_meta` key carrying the SettleResponse (x402 MCP transport). */
export const MCP_PAYMENT_RESPONSE_META_KEY = 'x402/payment-response';

export const SAMPLE_REQUESTED_LINE =
  'SAMPLE MODE: you asked for a free sample, so this report was not paid for.';
export const PAYMENT_REUSED_MESSAGE =
  'Refused: payment already used for a different request. Nothing was charged again. Sign a new payment for this request.';

export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export interface SentinelMcpOptions {
  /** Token IDs and price, for the tool description and the report text. */
  config: Config;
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
  PAYMENT_REUSED: PAYMENT_REUSED_MESSAGE,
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
  const known = code ? ERROR_MESSAGES[code] : undefined;
  if (known) return `${known} [HTTP ${res.status} ${code}]`;
  return `Sentinel's /v1/check answered HTTP ${res.status}${code ? ` ${code}` : ''}. The check was not completed.`;
}

/** The x402 payment the client put in `params._meta["x402/payment"]`, if any. */
type PaymentFromMeta =
  { kind: 'none' } | { kind: 'invalid' } | { kind: 'payment'; payload: PaymentPayload };

export function paymentFromMeta(meta: Record<string, unknown> | undefined): PaymentFromMeta {
  const raw = meta?.[MCP_PAYMENT_META_KEY];
  if (raw === undefined || raw === null) return { kind: 'none' };
  // Validate as an x402 v2 payload, then forward the client's object unchanged.
  return PaymentPayloadV2Schema.safeParse(raw).success
    ? { kind: 'payment', payload: raw as PaymentPayload }
    : { kind: 'invalid' };
}

/** Transport step 1: the PaymentRequired object as structuredContent and as JSON text. */
export function paymentRequiredResult(pr: PaymentRequired): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(pr) }],
    structuredContent: pr as unknown as Record<string, unknown>,
    isError: true,
  };
}

/** The SettleResponse from /v1/check's PAYMENT-RESPONSE header, or undefined if absent or bad. */
function settleResponseFrom(res: Response): SettleResponse | undefined {
  const header = res.headers.get('PAYMENT-RESPONSE');
  if (!header) return undefined;
  try {
    const s = decodePaymentResponseHeader(header);
    return typeof s === 'object' && s !== null && typeof s.success === 'boolean' ? s : undefined;
  } catch {
    return undefined;
  }
}

/** One McpServer with the sentinel_check tool. A new one is built for every HTTP request. */
export function createSentinelMcpServer(opts: SentinelMcpOptions): McpServer {
  const { config, baseUrl } = opts;
  const logger = opts.logger ?? console;
  const server = new McpServer({ name: 'sentinel', version: '0.1.0' });

  server.registerTool(
    MCP_TOOL_NAME,
    {
      title: 'Sentinel pre-trade check (HBAR/USDC on SaucerSwap)',
      description:
        'Buys one Sentinel pre-trade check for an HBAR/USDC swap on SaucerSwap (Hedera) and returns a verdict: ' +
        'accept, resize (with the largest size that passes) or wait. Each paid call costs ' +
        `${config.priceUsdc} USDC, paid by the caller over x402 (MCP transport): a call without payment ` +
        'returns the payment terms (isError, PaymentRequired in structuredContent); sign them and call ' +
        'again with the PaymentPayload in _meta["x402/payment"]. Pass mode "sample" for a free, unpaid sample.',
      inputSchema: fromJsonSchema<ToolArgs>(INPUT_SCHEMA),
      outputSchema: fromJsonSchema(OUTPUT_SCHEMA),
      annotations: { readOnlyHint: false, openWorldHint: true, idempotentHint: false },
    },
    async (args, ctx): Promise<CallToolResult> => {
      try {
        const { mode, ...rest } = args;
        const parsed = CheckRequest.safeParse(rest);
        if (!parsed.success) {
          const msg = parsed.error.issues
            .map((i) => `${i.path.join('.') || '(input)'}: ${i.message}`)
            .join('; ');
          return toolError(`Invalid input, nothing was bought: ${msg}`);
        }
        const sample = mode === 'sample';
        const headers: Record<string, string> = { 'content-type': 'application/json' };
        if (!sample) {
          const payment = paymentFromMeta(ctx.mcpReq._meta as Record<string, unknown> | undefined);
          if (payment.kind === 'invalid') {
            return toolError(
              `_meta["${MCP_PAYMENT_META_KEY}"] is not a valid x402 PaymentPayload. Nothing was charged.`,
            );
          }
          if (payment.kind === 'payment') {
            headers['PAYMENT-SIGNATURE'] = encodePaymentSignatureHeader(payment.payload);
          }
        }

        const res = await opts.fetch(`${baseUrl}/v1/check${sample ? '?mode=sample' : ''}`, {
          method: 'POST',
          headers,
          body: JSON.stringify(parsed.data),
          signal: AbortSignal.timeout(90_000),
        });

        if (res.status === 402) {
          let body: unknown;
          try {
            body = await res.json();
          } catch {
            body = undefined;
          }
          if (!PaymentRequiredV2Schema.safeParse(body).success) {
            return toolError('Sentinel asked for payment but its terms could not be read.');
          }
          // The same PaymentRequired object REST puts in its 402 body.
          return paymentRequiredResult(body as PaymentRequired);
        }
        if (res.status !== 200) return toolError(await errorFromResponse(res));

        const body: unknown = await res.json();
        let report: CheckReportT;
        let settlement: Settlement | null = null;
        let paymentResponse: SettleResponse | undefined;
        if (sample) {
          const p = SampleBody.safeParse(body);
          if (!p.success) return toolError('Sentinel returned a report that failed validation.');
          report = p.data.report;
        } else {
          const p = PaidBody.safeParse(body);
          if (!p.success) return toolError('Sentinel returned a report that failed validation.');
          report = p.data.report;
          settlement = p.data.settlement;
          paymentResponse = settleResponseFrom(res);
        }

        const text = formatReportText(report, settlement, [
          config.swapUsdcTokenId,
          config.paymentUsdcTokenId,
        ]);
        return {
          content: [{ type: 'text', text: sample ? `${SAMPLE_REQUESTED_LINE}\n${text}` : text }],
          structuredContent: { report, settlement, sample },
          ...(paymentResponse
            ? { _meta: { [MCP_PAYMENT_RESPONSE_META_KEY]: paymentResponse } }
            : {}),
        };
      } catch (err) {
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
  logger?: Logger;
}

/** Stateless Streamable HTTP: a fresh server per request, no session state. */
export function createSentinelMcpHandler(opts: McpHandlerOptions): McpHttpHandler {
  const { config } = opts;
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
      return createSentinelMcpServer({ config, fetch: fetchFn, baseUrl, logger });
    },
    {
      onerror: (err) => logger.error('MCP transport error', err),
    },
  );
}

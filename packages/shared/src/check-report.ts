import { z } from 'zod';
import {
  Bps,
  DateTime,
  Decimal,
  HederaEntityId,
  Network,
  PolicyVersion,
  RawAmount,
  ReportHashString,
  RequestId,
  TokenDecimals,
  Verdict,
} from './common.js';

// Mirror of shared/check-report.schema.json (0.1.0). Keep in lockstep with the JSON schema.

export const CHECK_REPORT_SCHEMA_VERSION = 'sentinel.check-report/0.1.0';

export const Token = z
  .object({
    id: HederaEntityId,
    decimals: TokenDecimals,
  })
  .strict();

export const Limits = z
  .object({
    maxPriceImpactBps: Bps,
    maxSlippageBps: Bps,
    maxOracleDeviationBps: Bps.optional(),
    maxSourceAgeSeconds: z.number().int().min(1).optional(),
  })
  .strict();

export const Quote = z
  .object({
    amountIn: RawAmount,
    amountOut: RawAmount,
    priceImpactBps: Bps,
    source: z.literal('saucerswap-v1'),
    poolId: z.string().optional(),
    quotedAt: DateTime,
    stateRef: z.string().optional(),
  })
  .strict();

export const OracleFeed = z
  .object({
    pair: z.enum(['HBAR/USD', 'USDC/USD']),
    price: Decimal,
    source: z.literal('chainlink'),
    feedAddress: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
    updatedAt: DateTime,
    ageSeconds: z.number().int().min(0),
    expectedCadenceSeconds: z.number().int().min(1),
    stale: z.boolean(),
  })
  .strict();

export const ReasonCode = z.enum([
  'OK',
  'PRICE_IMPACT_EXCEEDED',
  'SLIPPAGE_EXCEEDED',
  'INSUFFICIENT_LIQUIDITY',
  'ORACLE_STALE',
  'POOL_STALE',
  'ORACLE_DEVIATION',
  'QUOTE_FAILED',
  'KILL_SWITCH',
]);

const CheckReportObject = z
  .object({
    schemaVersion: z.literal(CHECK_REPORT_SCHEMA_VERSION),
    requestId: RequestId,
    network: Network,
    mode: z.enum(['paid', 'sample']),
    direction: z.enum(['HBAR_TO_USDC', 'USDC_TO_HBAR']),
    tokenIn: Token,
    tokenOut: Token,
    amountIn: RawAmount,
    limits: Limits,
    quotes: z.array(Quote).min(1).max(16),
    expectedOutput: RawAmount,
    minOutput: RawAmount,
    priceImpactBps: Bps,
    oracle: z
      .object({
        feeds: z.array(OracleFeed).min(1),
      })
      .strict(),
    poolPrice: Decimal,
    oracleDeviationBps: Bps,
    largestPassingSize: RawAmount.nullable(),
    verdict: Verdict,
    reasonCode: ReasonCode,
    reason: z.string().max(280),
    generatedAt: DateTime,
    expiresAt: DateTime,
    policyVersion: PolicyVersion,
    reportHash: ReportHashString,
  })
  .strict();

/** Allowed reasonCodes per verdict. Mirrors the JSON schema's allOf/if/then rules. */
export const REASON_CODES_BY_VERDICT = {
  accept: ['OK'],
  resize: ['PRICE_IMPACT_EXCEEDED', 'SLIPPAGE_EXCEEDED', 'INSUFFICIENT_LIQUIDITY'],
  wait: ['ORACLE_STALE', 'POOL_STALE', 'ORACLE_DEVIATION', 'QUOTE_FAILED', 'KILL_SWITCH'],
} as const satisfies Record<z.infer<typeof Verdict>, readonly ReasonCode[]>;

function checkVerdictMapping(
  r: Pick<z.infer<typeof CheckReportObject>, 'verdict' | 'reasonCode' | 'largestPassingSize'>,
  ctx: z.RefinementCtx,
): void {
  const allowed: readonly ReasonCode[] = REASON_CODES_BY_VERDICT[r.verdict];
  if (!allowed.includes(r.reasonCode)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['reasonCode'],
      message: `reasonCode must be one of ${allowed.join(', ')} when verdict is ${r.verdict}`,
    });
  }
  if (r.verdict === 'resize' && r.largestPassingSize === null) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['largestPassingSize'],
      message: 'largestPassingSize must be a raw amount when verdict is resize',
    });
  }
}

export const CheckReport = CheckReportObject.superRefine(checkVerdictMapping);

/** What the upstream check returns: the report before the Sentinel x402 layer adds reportHash. */
export const CheckReportWithoutHash = CheckReportObject.omit({ reportHash: true }).superRefine(
  checkVerdictMapping,
);

export type CheckReport = z.infer<typeof CheckReport>;
export type CheckReportWithoutHash = z.infer<typeof CheckReportWithoutHash>;
export type Token = z.infer<typeof Token>;
export type Limits = z.infer<typeof Limits>;
export type Quote = z.infer<typeof Quote>;
export type OracleFeed = z.infer<typeof OracleFeed>;
export type ReasonCode = z.infer<typeof ReasonCode>;

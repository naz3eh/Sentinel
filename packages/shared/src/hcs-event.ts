import { z } from 'zod';
import {
  DateTime,
  HederaEntityId,
  Network,
  PolicyVersion,
  ReportHashString,
  RequestId,
  TokenDecimals,
  Verdict,
} from './common.js';

// Mirror of shared/hcs-event.schema.json (0.1.0). Keep in lockstep with the JSON schema.

export const HCS_EVENT_VERSION = '0.1.0';
/** One HCS chunk. A serialized event must fit in this many UTF-8 bytes. */
export const HCS_MAX_BYTES = 1024;

export const HcsEventType = z.enum(['decision', 'service_payment', 'input_expense', 'swap_result']);

// The JSON schema's allOf/if/then conditional requirements.
const REQUIRED_BY_TYPE = {
  decision: ['verdict', 'action'],
  service_payment: ['settlementId', 'txId'],
  input_expense: ['txId'],
  swap_result: ['txId', 'expectedOut', 'receivedOut'],
} as const;

export const HcsEvent = z
  .object({
    v: z.literal(HCS_EVENT_VERSION),
    type: HcsEventType,
    requestId: RequestId,
    network: Network,
    time: DateTime,
    amount: z
      .object({
        raw: z.string().regex(/^-?[0-9]{1,30}$/),
        asset: HederaEntityId,
        decimals: TokenDecimals,
      })
      .strict(),
    counterparty: z
      .object({
        id: z.string().max(80),
        team: z.boolean(),
      })
      .strict(),
    policyVersion: PolicyVersion,
    reasonCode: z.string().regex(/^[A-Z_]{2,40}$/),
    reportHash: ReportHashString,
    txId: z
      .string()
      .regex(/^0\.0\.[0-9]{1,10}@[0-9]{1,12}\.[0-9]{1,9}$/)
      .optional(),
    verdict: Verdict.optional(),
    action: z.enum(['none', 'swap', 'refuse']).optional(),
    settlementId: z.string().max(100).optional(),
    expectedOut: z
      .string()
      .regex(/^[0-9]{1,30}$/)
      .optional(),
    receivedOut: z
      .string()
      .regex(/^[0-9]{1,30}$/)
      .optional(),
    feeTinybars: z
      .string()
      .regex(/^[0-9]{1,20}$/)
      .optional(),
  })
  .strict()
  .superRefine((e, ctx) => {
    for (const key of REQUIRED_BY_TYPE[e.type]) {
      if (e[key] === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [key],
          message: `${key} is required when type is ${e.type}`,
        });
      }
    }
  });

export type HcsEvent = z.infer<typeof HcsEvent>;
export type HcsEventType = z.infer<typeof HcsEventType>;

/** Validate, JSON-stringify, and enforce the single-chunk HCS size limit. */
export function serializeHcsEvent(e: HcsEvent): string {
  const parsed = HcsEvent.parse(e);
  const json = JSON.stringify(parsed);
  // TextEncoder, not Buffer, so this module stays browser-safe (it is imported by ./mirror).
  const bytes = new TextEncoder().encode(json).length;
  if (bytes > HCS_MAX_BYTES) {
    throw new Error(`HCS event is ${bytes} bytes, over the ${HCS_MAX_BYTES}-byte limit`);
  }
  return json;
}

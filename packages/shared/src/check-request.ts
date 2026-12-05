import { z } from 'zod';
import { Limits } from './check-report.js';

/**
 * Body of POST /v1/check: what a buyer sends to get one pre-trade check.
 * amountIn and requestId use the same patterns as the report's RawAmount and RequestId
 * (see common.ts), restated here only to give plain-language error messages.
 */
export const CheckRequest = z
  .object({
    direction: z.enum(['HBAR_TO_USDC', 'USDC_TO_HBAR'], {
      errorMap: () => ({ message: 'must be HBAR_TO_USDC or USDC_TO_HBAR' }),
    }),
    /** Raw amount in tokenIn's smallest unit (tinybars for HBAR, micro-USDC for USDC). */
    amountIn: z
      .string({ invalid_type_error: 'must be a string of digits' })
      .regex(/^[0-9]{1,30}$/, "must be a whole number of tokenIn's smallest unit, as 1-30 digits")
      .refine((v) => /[1-9]/.test(v), 'must be greater than zero'),
    limits: Limits,
    requestId: z
      .string({ invalid_type_error: 'must be a string' })
      .regex(/^[A-Za-z0-9_-]{8,64}$/, 'must be 8-64 letters, digits, _ or -')
      .optional(),
  })
  .strict();

export type CheckRequest = z.infer<typeof CheckRequest>;

import type { CheckReportWithoutHash, CheckRequest } from '@sentinel/shared';

export type CheckMode = 'paid' | 'sample';

/** Input to one check: the buyer's request with a resolved requestId and the mode. */
export type CheckInput = CheckRequest & { requestId: string; mode: CheckMode };

/**
 * Produces a pre-trade check report (without reportHash; the x402 layer adds it).
 * The mock in ./mock.ts stands in until the real check lands in step 4.
 */
export interface CheckService {
  check(req: CheckInput): Promise<CheckReportWithoutHash>;
}

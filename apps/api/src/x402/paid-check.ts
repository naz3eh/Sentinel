import { createHash, randomUUID } from 'node:crypto';
import {
  CheckReportWithoutHash,
  withReportHash,
  type CheckReport,
  type CheckRequest,
} from '@sentinel/shared';
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from '@x402/core/http';
import { x402ResourceServer, type FacilitatorClient } from '@x402/core/server';
import type { PaymentPayload, PaymentRequirements, ResourceInfo } from '@x402/core/types';
import { ExactHederaScheme } from '@x402/hedera/exact/server';
import canonicalize from 'canonicalize';
import type { Config } from '../config.js';
import { USDC_DECIMALS } from '../config.js';
import type { CheckService } from '../check/service.js';
import type { IdempotencyStore, StoredResponse } from './store.js';

/** What step 3 publishes to HCS after a paid check settles. */
export interface PaidCheckRecord {
  requestId: string;
  report: CheckReport;
  /** The facilitator's settlement transaction (the Hedera transaction ID). Same as txId. */
  settlementId: string;
  /** Hedera transaction ID. Its account is the facilitator (fee payer), not the buyer. */
  txId: string;
  /** The buyer's account, from settle (or verify). */
  payer: string;
  /** Raw USDC units paid. */
  amount: string;
  asset: string;
  network: string;
}

export type OnPaidCheck = (record: PaidCheckRecord) => Promise<void>;

/** A response as plain data, so the same shape can be stored and replayed. */
export type HttpResult = StoredResponse;

export interface Logger {
  error(msg: string, err?: unknown): void;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): HttpResult => ({
  status,
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});

const sha256 = (s: string): string => createHash('sha256').update(s, 'utf8').digest('hex');

/** sha256 of the JCS (RFC 8785) canonical JSON of a value. */
export function canonicalHash(v: unknown): string {
  const c = canonicalize(v);
  if (c === undefined) throw new Error('value could not be canonicalized');
  return sha256(c);
}

/**
 * Key that identifies one payment: sha256 of the signed transaction bytes the buyer sent
 * (`payload.payload.transaction`), or of the canonical JSON of `payload.payload` if absent.
 */
export function paymentKey(payload: PaymentPayload): string {
  const tx = payload.payload.transaction;
  return typeof tx === 'string' && tx.length > 0 ? sha256(tx) : canonicalHash(payload.payload);
}

/**
 * Wraps x402ResourceServer for one priced resource. initialize() fetches /supported from the
 * facilitator, so it runs lazily on the first request that needs payment requirements, and is
 * retried on the next request if it fails.
 */
export class X402Gateway {
  readonly server: x402ResourceServer;
  private requirementsPromise: Promise<PaymentRequirements[]> | undefined;

  constructor(
    private readonly config: Config,
    facilitator: FacilitatorClient,
  ) {
    this.server = new x402ResourceServer(facilitator).register(
      config.network,
      new ExactHederaScheme({
        defaultAssets: {
          [config.network]: { asset: config.usdcTokenId, decimals: USDC_DECIMALS },
        },
      }),
    );
  }

  /** Payment requirements for one check. Initializes the resource server on first use. */
  requirements(): Promise<PaymentRequirements[]> {
    if (!this.requirementsPromise) {
      const seller = this.config.sellerAccountId;
      if (!seller) return Promise.reject(new Error('SELLER_ACCOUNT_ID is not set'));
      this.requirementsPromise = (async () => {
        await this.server.initialize();
        return this.server.buildPaymentRequirements({
          scheme: 'exact',
          network: this.config.network,
          payTo: seller,
          // An explicit raw amount, so no float conversion happens inside the SDK.
          price: { asset: this.config.usdcTokenId, amount: this.config.priceRaw },
        });
      })();
      this.requirementsPromise.catch(() => {
        this.requirementsPromise = undefined;
      });
    }
    return this.requirementsPromise;
  }

  async paymentRequired(
    requirements: PaymentRequirements[],
    resource: ResourceInfo,
    error?: string,
  ): Promise<HttpResult> {
    const pr = await this.server.createPaymentRequiredResponse(requirements, resource, error);
    return json(402, pr, { 'PAYMENT-REQUIRED': encodePaymentRequiredHeader(pr) });
  }
}

export interface PaidCheckDeps {
  checkService: CheckService;
  gateway: X402Gateway;
  store: IdempotencyStore;
  onPaidCheck?: OnPaidCheck;
  logger?: Logger;
}

export interface PaidCheckInput {
  request: CheckRequest;
  /** Raw PAYMENT-SIGNATURE (or legacy X-PAYMENT) header value, if any. */
  paymentHeader: string | undefined;
  resource: ResourceInfo;
}

/** Run the check and validate its output. Throws on any failure. */
async function runCheck(
  checkService: CheckService,
  request: CheckRequest,
  mode: 'paid' | 'sample',
): Promise<CheckReport> {
  const requestId = request.requestId ?? randomUUID();
  const out = await checkService.check({ ...request, requestId, mode });
  const parsed = CheckReportWithoutHash.safeParse(out);
  if (!parsed.success) {
    throw new Error(`check returned an invalid report: ${parsed.error.message}`);
  }
  return withReportHash(parsed.data);
}

/** Sample mode: no payment, no settlement, no onPaidCheck. */
export async function handleSampleCheck(
  checkService: CheckService,
  request: CheckRequest,
  logger: Logger = console,
): Promise<HttpResult> {
  try {
    const report = await runCheck(checkService, request, 'sample');
    return json(200, { report, sample: true }, { 'X-Sentinel-Mode': 'sample' });
  } catch (err) {
    logger.error('sample check failed', err);
    return json(502, { error: 'CHECK_FAILED', message: 'The check could not be completed.' });
  }
}

function decodePayment(header: string): PaymentPayload | undefined {
  try {
    const p = decodePaymentSignatureHeader(header);
    const ok =
      typeof p.x402Version === 'number' &&
      typeof p.payload === 'object' &&
      p.payload !== null &&
      !Array.isArray(p.payload);
    return ok ? p : undefined;
  } catch {
    return undefined;
  }
}

/** POST /v1/check in paid mode. See prompts/02-x402-endpoint.md for the full behaviour. */
export async function handlePaidCheck(
  deps: PaidCheckDeps,
  input: PaidCheckInput,
): Promise<HttpResult> {
  const { checkService, gateway, store, onPaidCheck } = deps;
  const logger = deps.logger ?? console;
  const { request, paymentHeader, resource } = input;

  const requirementsOr503 = async (): Promise<PaymentRequirements[] | HttpResult> => {
    try {
      return await gateway.requirements();
    } catch (err) {
      logger.error('x402 facilitator setup failed', err);
      return json(503, {
        error: 'PAYMENTS_UNAVAILABLE',
        message: 'The payment facilitator could not be reached. Try again shortly.',
      });
    }
  };

  // 3. No payment: quote the price.
  if (!paymentHeader) {
    const reqs = await requirementsOr503();
    if (!Array.isArray(reqs)) return reqs;
    return gateway.paymentRequired(reqs, resource, 'Payment required');
  }

  // 4.1 Decode.
  const payload = decodePayment(paymentHeader);
  if (!payload) {
    return json(400, {
      error: 'INVALID_PAYMENT_HEADER',
      message: 'The PAYMENT-SIGNATURE header is not a valid base64 x402 payment payload.',
    });
  }

  // 4.2-4.4 Idempotency.
  const key = paymentKey(payload);
  const bodyHash = canonicalHash(request);
  const existing = await store.get(key);
  if (existing?.state === 'completed') {
    if (existing.bodyHash !== bodyHash) {
      return json(409, { error: 'PAYMENT_REUSED' });
    }
    const r = existing.response;
    return { ...r, headers: { ...r.headers, 'X-Sentinel-Replay': 'true' } };
  }
  if (existing?.state === 'reserved' || !(await store.reserve(key, bodyHash))) {
    return json(409, { error: 'PAYMENT_IN_PROGRESS' });
  }

  // 4.5 We hold the reservation. Every failure before settlement releases it.
  let settled = false;
  try {
    const reqs = await requirementsOr503();
    if (!Array.isArray(reqs)) {
      await store.release(key);
      return reqs;
    }

    const matched = gateway.server.findMatchingRequirements(reqs, payload);
    if (!matched) {
      await store.release(key);
      return gateway.paymentRequired(
        reqs,
        resource,
        'The payment does not match the requirements for this resource',
      );
    }

    const verify = await gateway.server.verifyPayment(payload, matched);
    if (!verify.isValid) {
      await store.release(key);
      return gateway.paymentRequired(reqs, resource, verify.invalidReason ?? 'Payment is invalid');
    }

    let report: CheckReport;
    try {
      report = await runCheck(checkService, request, 'paid');
    } catch (err) {
      // Do not settle: the buyer is never charged for a failed check.
      logger.error('paid check failed; not settling', err);
      await store.release(key);
      return json(502, {
        error: 'CHECK_FAILED',
        message: 'The check could not be completed. You have not been charged.',
      });
    }

    const settle = await gateway.server.settlePayment(payload, matched);
    if (!settle.success) {
      await store.release(key);
      return gateway.paymentRequired(reqs, resource, settle.errorReason ?? 'Settlement failed');
    }
    settled = true;

    const settlement = {
      settlementId: settle.transaction,
      txId: settle.transaction,
      payer: settle.payer ?? verify.payer ?? '',
      network: settle.network,
      amount: settle.amount ?? matched.amount,
      asset: matched.asset,
    };
    const response = json(
      200,
      { report, settlement },
      { 'PAYMENT-RESPONSE': encodePaymentResponseHeader(settle) },
    );

    try {
      await store.complete(key, bodyHash, response);
    } catch (err) {
      logger.error('idempotency store complete failed after settlement', err);
    }
    if (onPaidCheck) {
      try {
        await onPaidCheck({ requestId: report.requestId, report, ...settlement });
      } catch (err) {
        // The buyer paid, so they still get the report.
        logger.error('onPaidCheck failed', err);
      }
    }
    return response;
  } catch (err) {
    logger.error('paid check: facilitator or internal error', err);
    if (!settled) await store.release(key);
    return json(502, {
      error: 'PAYMENT_PROCESSING_FAILED',
      message: 'The payment could not be processed. Try again with a fresh payment.',
    });
  }
}

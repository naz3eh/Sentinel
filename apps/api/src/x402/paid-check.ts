import { createHash, randomUUID } from 'node:crypto';
import { Transaction } from '@hiero-ledger/sdk';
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
import {
  SettleError,
  type PaymentPayload,
  type PaymentRequirements,
  type ResourceInfo,
  type SettleResponse,
} from '@x402/core/types';
import { ExactHederaScheme } from '@x402/hedera/exact/server';
import type { MirrorTransaction } from '@sentinel/shared/mirror';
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
    readonly config: Config,
    facilitator: FacilitatorClient,
  ) {
    this.server = new x402ResourceServer(facilitator).register(
      config.network,
      new ExactHederaScheme({
        defaultAssets: {
          [config.network]: { asset: config.paymentUsdcTokenId, decimals: USDC_DECIMALS },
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
          price: { asset: this.config.paymentUsdcTokenId, amount: this.config.priceRaw },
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

/** Looks up a transaction on the mirror node. `getTransaction` from @sentinel/shared/mirror. */
export interface MirrorLookup {
  getTransaction(txId: string): Promise<MirrorTransaction>;
}

/** How long a `reserved` entry may sit before a retry treats it as abandoned (process died). */
export const STALE_RESERVATION_MS = 120_000;
export const SETTLE_POLL_ATTEMPTS = 5;
export const SETTLE_POLL_DELAY_MS = 2_000;

export interface PaidCheckDeps {
  checkService: CheckService;
  gateway: X402Gateway;
  store: IdempotencyStore;
  onPaidCheck?: OnPaidCheck;
  logger?: Logger;
  /** Used to recover payments whose settle call threw. Without it, those are left uncertain. */
  mirror?: MirrorLookup;
  /** Delay between mirror polls. Tests inject an instant one. */
  sleep?: (ms: number) => Promise<void>;
  /** Clock in epoch ms, for stale reservations. */
  now?: () => number;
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

const PLAIN_TX_ID = /^0\.0\.[0-9]+@[0-9]+\.[0-9]+$/;

/**
 * The buyer's payment transaction ID (`0.0.X@s.n`), read from the signed bytes in
 * `payload.payload.transaction`. The facilitator submits exactly these bytes, so this is the ID
 * the mirror will show. Undefined if the bytes do not parse.
 */
export function payTxIdFromPayload(payload: PaymentPayload): string | undefined {
  const tx = payload.payload.transaction;
  if (typeof tx !== 'string' || tx.length === 0) return undefined;
  try {
    const id = Transaction.fromBytes(Buffer.from(tx, 'base64')).transactionId?.toString();
    return id && PLAIN_TX_ID.test(id) ? id : undefined;
  } catch {
    return undefined;
  }
}

interface ExpectedTransfer {
  asset: string;
  payTo: string;
  amount: string;
}

type MirrorOutcome =
  { kind: 'settled'; payer: string } | { kind: 'failed'; reason: string } | { kind: 'unknown' };

/** SUCCESS alone is not enough: the transfer must credit payTo with exactly the price. */
export function classifyPayment(tx: MirrorTransaction, expected: ExpectedTransfer): MirrorOutcome {
  if (!tx.found) return { kind: 'unknown' };
  if (tx.result !== 'SUCCESS') return { kind: 'failed', reason: tx.result || 'payment_failed' };
  const ofAsset = tx.tokenTransfers.filter((t) => t.tokenId === expected.asset);
  const credited = ofAsset.some(
    (t) => t.account === expected.payTo && t.amount === expected.amount,
  );
  if (!credited) return { kind: 'failed', reason: 'payment_transfer_mismatch' };
  const debit = ofAsset.find(
    (t) => t.account !== expected.payTo && t.amount === `-${expected.amount}`,
  );
  return { kind: 'settled', payer: debit?.account ?? '' };
}

/** POST /v1/check in paid mode. See prompts/02 and prompts/03 for the full behaviour. */
export async function handlePaidCheck(
  deps: PaidCheckDeps,
  input: PaidCheckInput,
): Promise<HttpResult> {
  const { checkService, gateway, store, onPaidCheck, mirror } = deps;
  const logger = deps.logger ?? console;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const { request, paymentHeader, resource } = input;
  const config = gateway.config;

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

  /** One mirror lookup. Errors (timeouts, 5xx) count as "not known yet". */
  const lookup = async (txId: string): Promise<MirrorTransaction> => {
    if (!mirror) return { found: false };
    try {
      return await mirror.getTransaction(txId);
    } catch (err) {
      logger.error('mirror lookup failed', err);
      return { found: false };
    }
  };

  /** Complete the entry, publish, and return the 200. Shared by normal and recovered settles. */
  const finishPaid = async (
    key: string,
    bodyHash: string,
    report: CheckReport,
    settlement: Omit<PaidCheckRecord, 'requestId' | 'report'>,
    settle: SettleResponse,
  ): Promise<HttpResult> => {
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
  };

  const settledViaMirror = (
    payTxId: string,
    payer: string,
    expected: ExpectedTransfer,
    network: string,
  ) => ({
    settlement: {
      settlementId: payTxId,
      txId: payTxId,
      payer,
      network,
      amount: expected.amount,
      asset: expected.asset,
    },
    settle: {
      success: true,
      transaction: payTxId,
      network: network as SettleResponse['network'],
      payer,
    } satisfies SettleResponse,
  });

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
  const payTxId = payTxIdFromPayload(payload);
  const existing = await store.get(key);
  if (existing?.state === 'completed') {
    if (existing.bodyHash !== bodyHash) {
      return json(409, { error: 'PAYMENT_REUSED' });
    }
    const r = existing.response;
    return { ...r, headers: { ...r.headers, 'X-Sentinel-Replay': 'true' } };
  }
  if (existing) {
    const stale =
      existing.state === 'reserved' && now() - existing.updatedAt > STALE_RESERVATION_MS;
    if (existing.state === 'reserved' && !stale) {
      return json(409, { error: 'PAYMENT_IN_PROGRESS' });
    }
    if (existing.bodyHash !== bodyHash) return json(409, { error: 'PAYMENT_REUSED' });

    // Uncertain, or reserved by a process that died: ask the mirror what happened.
    if (!(await store.claim(key, existing))) return json(409, { error: 'PAYMENT_IN_PROGRESS' });
    const storedReport = existing.state === 'uncertain' ? existing.report : undefined;
    if (!existing.payTxId) {
      // Nothing to look up. Re-running is safe: the network rejects a second submission of the
      // same signed transaction, so the buyer cannot be charged twice.
      await store.release(key);
    } else {
      const expected: ExpectedTransfer = {
        asset: config.paymentUsdcTokenId,
        payTo: config.sellerAccountId ?? '',
        amount: config.priceRaw,
      };
      const outcome = classifyPayment(await lookup(existing.payTxId), expected);
      if (outcome.kind === 'unknown') {
        await store.markUncertain(key, storedReport);
        return json(409, {
          error: 'PAYMENT_PENDING',
          message:
            'The network has not confirmed this payment yet. Retry the same request with the same payment shortly.',
        });
      }
      if (outcome.kind === 'failed') {
        logger.error(`recovered payment ${existing.payTxId} did not settle: ${outcome.reason}`);
        await store.release(key);
      } else {
        let report = storedReport;
        if (!report) {
          try {
            report = await runCheck(checkService, request, 'paid');
          } catch (err) {
            logger.error('check failed while recovering a settled payment', err);
            await store.markUncertain(key);
            return json(502, {
              error: 'CHECK_FAILED',
              message:
                'Your payment settled but the check could not be completed. Retry the same request with the same payment.',
            });
          }
        }
        const s = settledViaMirror(existing.payTxId, outcome.payer, expected, config.network);
        return finishPaid(key, bodyHash, report, s.settlement, s.settle);
      }
    }
    // Released: fall through and handle it as a fresh request.
  }
  if (!(await store.reserve(key, bodyHash, payTxId))) {
    return json(409, { error: 'PAYMENT_IN_PROGRESS' });
  }

  // 4.5 We hold the reservation. Every failure before settlement releases it.
  let keepEntry = false;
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

    let settle: SettleResponse;
    try {
      settle = await gateway.server.settlePayment(payload, matched);
    } catch (err) {
      if (err instanceof SettleError) {
        // The facilitator answered with a definite failure: same as success: false.
        settle = {
          success: false,
          errorReason: err.errorReason ?? err.message,
          transaction: err.transaction,
          network: err.network,
        };
      } else {
        // Transport error or timeout: the payment may or may not have landed.
        logger.error('settle threw; asking the mirror node', err);
        keepEntry = true;
        const expected: ExpectedTransfer = {
          asset: matched.asset,
          payTo: matched.payTo,
          amount: matched.amount,
        };
        let outcome: MirrorOutcome = { kind: 'unknown' };
        if (payTxId && mirror) {
          for (let i = 0; i < SETTLE_POLL_ATTEMPTS; i++) {
            if (i > 0) await sleep(SETTLE_POLL_DELAY_MS);
            outcome = classifyPayment(await lookup(payTxId), expected);
            if (outcome.kind !== 'unknown') break;
          }
        }
        if (outcome.kind === 'settled') {
          const s = settledViaMirror(payTxId!, outcome.payer, expected, matched.network);
          return finishPaid(key, bodyHash, report, s.settlement, s.settle);
        }
        if (outcome.kind === 'failed') {
          await store.release(key);
          return gateway.paymentRequired(reqs, resource, outcome.reason);
        }
        await store.markUncertain(key, report);
        return json(502, {
          error: 'PAYMENT_STATUS_UNKNOWN',
          message:
            'We could not confirm whether your payment settled. Retrying the same request with the same payment is safe: you will not be charged twice.',
        });
      }
    }
    if (!settle.success) {
      await store.release(key);
      return gateway.paymentRequired(reqs, resource, settle.errorReason ?? 'Settlement failed');
    }
    keepEntry = true;

    return finishPaid(
      key,
      bodyHash,
      report,
      {
        settlementId: settle.transaction,
        txId: settle.transaction,
        payer: settle.payer ?? verify.payer ?? '',
        network: settle.network,
        amount: settle.amount ?? matched.amount,
        asset: matched.asset,
      },
      settle,
    );
  } catch (err) {
    logger.error('paid check: facilitator or internal error', err);
    if (!keepEntry) await store.release(key);
    return json(502, {
      error: 'PAYMENT_PROCESSING_FAILED',
      message: 'The payment could not be processed. Try again with a fresh payment.',
    });
  }
}

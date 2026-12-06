import { HCS_EVENT_VERSION, HcsEvent, type HcsEvent as HcsEventT } from '@sentinel/shared';
import type { Config } from '../config.js';
import { USDC_DECIMALS, isTeamAccount, type TeamConfig } from '../config.js';
import { canonicalHash, type PaidCheckRecord } from '../x402/paid-check.js';
import type { HcsPublisher } from './publisher.js';

// Builders for the HCS events our own x402 layer writes (revenue and expenses), plus swap results.
// Every builder returns a schema-valid event or throws; publishers validate again before submitting.
// service_payment and input_expense are in the payment token (PAYMENT_USDC_TOKEN_ID). swap_result
// is trading only: its amounts are in the swap legs' tokens and are never revenue.

const TX_ID = /^0\.0\.[0-9]{1,10}@[0-9]{1,12}\.[0-9]{1,9}$/;

type EventConfig = Pick<Config, 'network'> & TeamConfig;

/** One paid check that settled: revenue from the buyer. */
export function servicePaymentEvent(
  record: PaidCheckRecord,
  config: EventConfig,
  now: () => Date = () => new Date(),
): HcsEventT {
  return HcsEvent.parse({
    v: HCS_EVENT_VERSION,
    type: 'service_payment',
    requestId: record.requestId,
    network: config.network,
    time: now().toISOString(),
    amount: { raw: record.amount, asset: record.asset, decimals: USDC_DECIMALS },
    counterparty: { id: record.payer, team: isTeamAccount(config, record.payer) },
    policyVersion: record.report.policyVersion,
    reasonCode: 'OK',
    reportHash: record.report.reportHash,
    txId: record.txId,
    settlementId: record.settlementId,
  });
}

export interface InputExpense {
  requestId: string;
  /** Raw units paid to the provider. */
  amount: string;
  asset: string;
  decimals: number;
  /** Provider URL, host or Hedera account. A URL is reduced to its host. */
  provider: string;
  /** The real Hedera payment transaction, `0.0.X@s.n`. Required. */
  txId: string;
  settlementId?: string;
  /** The check report this input fed, if there is one. */
  reportHash?: string;
  policyVersion: string;
  /**
   * The provider's response. Required when reportHash is absent: the event then carries the sha256
   * of its JCS canonical JSON, so the expense is still bound to exactly what was bought.
   */
  providerResponse?: unknown;
  /** Override the default counterparty `{ id: provider host or account, team: false }`. */
  counterparty?: { id: string; team: boolean };
}

function providerId(provider: string): string {
  try {
    const u = new URL(provider);
    if (u.host) return u.host;
  } catch {
    // Not a URL: a host name or an account ID, used as is.
  }
  return provider;
}

/** One outside input we paid for (step 3b uses this). */
export function inputExpenseEvent(
  input: InputExpense,
  config: Pick<Config, 'network'>,
  now: () => Date = () => new Date(),
): HcsEventT {
  if (!TX_ID.test(input.txId)) {
    throw new Error(`input_expense needs a real Hedera txId (0.0.X@s.n), got "${input.txId}"`);
  }
  let reportHash = input.reportHash;
  if (reportHash === undefined) {
    if (input.providerResponse === undefined) {
      throw new Error('input_expense without reportHash needs providerResponse to hash');
    }
    // Not tied to one report: bind the expense to the canonical provider response instead.
    reportHash = `sha256:${canonicalHash(input.providerResponse)}`;
  }
  return HcsEvent.parse({
    v: HCS_EVENT_VERSION,
    type: 'input_expense',
    requestId: input.requestId,
    network: config.network,
    time: now().toISOString(),
    amount: { raw: input.amount, asset: input.asset, decimals: input.decimals },
    counterparty: input.counterparty ?? { id: providerId(input.provider), team: false },
    policyVersion: input.policyVersion,
    reasonCode: 'OK',
    reportHash,
    txId: input.txId,
    ...(input.settlementId !== undefined ? { settlementId: input.settlementId } : {}),
  });
}

export interface SwapResult {
  requestId: string;
  /** The token spent: HBAR `0.0.0`, or the swap USDC (SWAP_USDC_TOKEN_ID). Never the payment USDC on testnet. */
  tokenIn: { id: string; decimals: number };
  /** Raw units of tokenIn spent. */
  amountIn: string;
  /** Raw tokenOut units the check expected (tokenOut is the swap token for HBAR_TO_USDC). */
  expectedOut: string;
  /**
   * Raw tokenOut units actually received, read back from the mirror node. For HBAR_TO_USDC this is
   * in SWAP_USDC_TOKEN_ID units (SaucerSwap test USDC 0.0.5449 on testnet) and is never revenue.
   */
  receivedOut: string;
  /** The real Hedera swap transaction, `0.0.X@s.n`. */
  txId: string;
  /** The check report the swap followed. */
  reportHash: string;
  policyVersion: string;
  /** The pool or router traded against. */
  counterparty: { id: string; team: boolean };
  /** Network fee paid, in tinybars. */
  feeTinybars?: string;
  reasonCode?: string;
}

/**
 * One executed swap. `amount.asset` is tokenIn; `expectedOut` / `receivedOut` are in the swap
 * token's units (tokenOut). `receivedOut` is in SWAP_USDC_TOKEN_ID units on testnet and is never
 * revenue: only service_payment events in the payment token count as revenue.
 */
export function swapResultEvent(
  swap: SwapResult,
  config: Pick<Config, 'network'>,
  now: () => Date = () => new Date(),
): HcsEventT {
  if (!TX_ID.test(swap.txId)) {
    throw new Error(`swap_result needs a real Hedera txId (0.0.X@s.n), got "${swap.txId}"`);
  }
  return HcsEvent.parse({
    v: HCS_EVENT_VERSION,
    type: 'swap_result',
    requestId: swap.requestId,
    network: config.network,
    time: now().toISOString(),
    amount: { raw: swap.amountIn, asset: swap.tokenIn.id, decimals: swap.tokenIn.decimals },
    counterparty: swap.counterparty,
    policyVersion: swap.policyVersion,
    reasonCode: swap.reasonCode ?? 'OK',
    reportHash: swap.reportHash,
    txId: swap.txId,
    expectedOut: swap.expectedOut,
    receivedOut: swap.receivedOut,
    ...(swap.feeTinybars !== undefined ? { feeTinybars: swap.feeTinybars } : {}),
  });
}

/**
 * The onPaidCheck hook for production: publish a service_payment event, retrying once. Never
 * throws, so an HCS outage cannot fail a buyer who already paid.
 */
export function publishPaidChecks(
  publisher: HcsPublisher,
  config: EventConfig,
  logger: { error(msg: string, err?: unknown): void },
  now: () => Date = () => new Date(),
): (record: PaidCheckRecord) => Promise<void> {
  return async (record) => {
    let event: HcsEventT;
    try {
      event = servicePaymentEvent(record, config, now);
    } catch (err) {
      logger.error(`service_payment event for ${record.requestId} is invalid; not published`, err);
      return;
    }
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        await publisher.publish(event);
        return;
      } catch (err) {
        logger.error(
          `HCS publish of service_payment ${record.requestId} failed (attempt ${attempt} of 2)`,
          err,
        );
      }
    }
  };
}

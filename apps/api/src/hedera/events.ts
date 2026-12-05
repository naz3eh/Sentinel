import { HCS_EVENT_VERSION, HcsEvent, type HcsEvent as HcsEventT } from '@sentinel/shared';
import type { Config } from '../config.js';
import { USDC_DECIMALS, isTeamAccount } from '../config.js';
import { canonicalHash, type PaidCheckRecord } from '../x402/paid-check.js';
import type { HcsPublisher } from './publisher.js';

// Builders for the HCS events our own x402 layer writes (revenue and expenses). Every builder
// returns a schema-valid event or throws; publishers validate again before submitting.

const TX_ID = /^0\.0\.[0-9]{1,10}@[0-9]{1,12}\.[0-9]{1,9}$/;

type EventConfig = Pick<Config, 'network' | 'operatorId' | 'sellerAccountId' | 'teamAccountIds'>;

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

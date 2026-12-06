// EXAMPLE DATA. Every event here is made up for tests and for the `?fixtures=1` screenshot mode.
// None of it is on-chain: the request IDs start with EXAMPLE and the page shows an "EXAMPLE DATA"
// banner whenever these are rendered. Never mix these into live data.
import { ASSETS } from '@sentinel/shared/assets';
import { decodeTopicMessage, type ReadTopicEventsResult } from '@sentinel/shared/mirror';

/** The testnet payment token from the shared registry (looked up by role, never by symbol). */
export const EXAMPLE_PAYMENT_ASSET =
  Object.values(ASSETS['hedera:testnet']).find((a) => a.roles.includes('payment'))?.id ?? '0.0.5449';

const hash = (c: string): string => `sha256:${c.repeat(64)}`;

/** EXAMPLE events, as objects, in topic order. */
export const EXAMPLE_EVENTS: readonly Record<string, unknown>[] = [
  // EXAMPLE: team / test payment (same shape as live seq 1: 0.01 test USDC from 0.0.11736830).
  {
    v: '0.1.0',
    type: 'service_payment',
    requestId: 'EXAMPLE-team-payment-0001',
    network: 'hedera:testnet',
    time: '2026-12-06T09:11:06.975Z',
    amount: { raw: '10000', asset: '0.0.5449', decimals: 6 },
    counterparty: { id: '0.0.11736830', team: true },
    policyVersion: 'mock-0',
    reasonCode: 'OK',
    reportHash: hash('1'),
    txId: '0.0.11736830@1796548260.644360770',
    settlementId: '0.0.11736830@1796548260.644360770',
  },
  // EXAMPLE: outside (non-team) payment, i.e. revenue.
  {
    v: '0.1.0',
    type: 'service_payment',
    requestId: 'EXAMPLE-outside-sale-0001',
    network: 'hedera:testnet',
    time: '2026-12-06T10:02:41.120Z',
    amount: { raw: '10000', asset: EXAMPLE_PAYMENT_ASSET, decimals: 6 },
    counterparty: { id: '0.0.7001001', team: false },
    policyVersion: 'v1',
    reasonCode: 'OK',
    reportHash: hash('2'),
    txId: '0.0.7001001@1796551350.100000001',
    settlementId: '0.0.7001001@1796551350.100000001',
  },
  // EXAMPLE: paid input in HBAR (tinybars).
  {
    v: '0.1.0',
    type: 'input_expense',
    requestId: 'EXAMPLE-input-0001',
    network: 'hedera:testnet',
    time: '2026-12-06T10:05:00.000Z',
    amount: { raw: '50000000', asset: '0.0.0', decimals: 8 },
    counterparty: { id: 'data.example.com', team: false },
    policyVersion: 'v1',
    reasonCode: 'OK',
    reportHash: hash('3'),
    txId: '0.0.7002002@1796551490.200000002',
    settlementId: '0.0.7002002@1796551490.200000002',
  },
  // EXAMPLE: CHECK_BUDGET refusal.
  {
    v: '0.1.0',
    type: 'decision',
    requestId: 'EXAMPLE-budget-0001',
    network: 'hedera:testnet',
    time: '2026-12-06T10:10:00.000Z',
    amount: { raw: '10000000000', asset: '0.0.0', decimals: 8 },
    counterparty: { id: '0.0.19264', team: false },
    policyVersion: 'v1',
    reasonCode: 'CHECK_BUDGET',
    reportHash: hash('4'),
    verdict: 'accept',
    action: 'refuse',
  },
  // EXAMPLE: resize the agent did not trade.
  {
    v: '0.1.0',
    type: 'decision',
    requestId: 'EXAMPLE-resize-0001',
    network: 'hedera:testnet',
    time: '2026-12-06T10:20:00.000Z',
    amount: { raw: '500000000000', asset: '0.0.0', decimals: 8 },
    counterparty: { id: '0.0.19264', team: false },
    policyVersion: 'v1',
    reasonCode: 'PRICE_IMPACT_EXCEEDED',
    reportHash: hash('5'),
    verdict: 'resize',
    action: 'refuse',
  },
  // EXAMPLE: accepted check, then a filled swap (expected vs received).
  {
    v: '0.1.0',
    type: 'decision',
    requestId: 'EXAMPLE-swap-0001',
    network: 'hedera:testnet',
    time: '2026-12-06T10:30:00.000Z',
    amount: { raw: '10000000000', asset: '0.0.0', decimals: 8 },
    counterparty: { id: '0.0.19264', team: false },
    policyVersion: 'v1',
    reasonCode: 'OK',
    reportHash: hash('6'),
    verdict: 'accept',
    action: 'swap',
  },
  {
    v: '0.1.0',
    type: 'swap_result',
    requestId: 'EXAMPLE-swap-0001',
    network: 'hedera:testnet',
    time: '2026-12-06T10:30:09.000Z',
    amount: { raw: '10000000000', asset: '0.0.0', decimals: 8 },
    counterparty: { id: '0.0.19264', team: false },
    policyVersion: 'v1',
    reasonCode: 'OK',
    reportHash: hash('6'),
    txId: '0.0.7003003@1796553000.300000003',
    expectedOut: '5123456',
    receivedOut: '5120001',
    feeTinybars: '12345678',
  },
];

/** EXAMPLE: a message that is valid JSON but not a valid HCS event. */
export const EXAMPLE_INVALID_MESSAGE = { v: '0.1.0', type: 'decision', note: 'EXAMPLE invalid' };

function b64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

/** EXAMPLE: the fixtures as mirror-node topic messages (base64), in topic order. */
export function exampleMirrorMessages(): {
  sequence_number: number;
  consensus_timestamp: string;
  payer_account_id: string;
  message: string;
}[] {
  const all = [...EXAMPLE_EVENTS, EXAMPLE_INVALID_MESSAGE];
  return all.map((e, i) => ({
    sequence_number: i + 1,
    consensus_timestamp: `${1796548260 + i * 60}.000000000`,
    payer_account_id: '0.0.11735699',
    message: b64(JSON.stringify(e)),
  }));
}

/** EXAMPLE: the fixtures decoded the same way live messages are. */
export function exampleTopicEvents(): ReadTopicEventsResult {
  const out: ReadTopicEventsResult = { events: [], invalid: [], next: null };
  for (const m of exampleMirrorMessages()) {
    const d = decodeTopicMessage(m);
    if (d.ok) out.events.push(d.value);
    else out.invalid.push(d.value);
  }
  return out;
}

// Market-check policy constants per network. Browser-safe: no imports. The mock check keeps its own
// policyVersion `mock-0`.
//
// Testnet and mainnet differ only in the oracle-deviation ceiling. The SaucerSwap testnet pool
// (WHBAR / Circle USDC 0.0.429274) trades ~7% away from the Chainlink HBAR/USD ÷ USDC/USD ratio, so a
// 150 bps ceiling would make every testnet check `wait`. Testnet allows 1000 bps; mainnet keeps 150.
// The deviation still gates on both networks; only the ceiling moves.

/** Policy version per network, stamped on every report and HCS event. */
export const POLICY_VERSION = Object.freeze({
  'hedera:testnet': 'v1-direct-1-testnet',
  'hedera:mainnet': 'v1-direct-1',
} as const);

export type PolicyNetwork = keyof typeof POLICY_VERSION;
export type PolicyVersionId = (typeof POLICY_VERSION)[PolicyNetwork];

/** Hard ceiling for baseline-to-oracle deviation, in bps. Callers may only tighten it. */
export const ORACLE_DEVIATION_CEILING_BPS = Object.freeze({
  'hedera:testnet': 1000,
  'hedera:mainnet': 150,
} as const);

/** Appended to the reason on testnet so nobody mistakes the wider ceiling for a mainnet rule. */
export const TESTNET_DEVIATION_NOTE =
  'Testnet pool is ~7% off market price, so the testnet oracle-deviation ceiling is 1000 bps (mainnet: 150 bps).';

export function policyVersionFor(network: PolicyNetwork): PolicyVersionId {
  return POLICY_VERSION[network];
}
export function oracleDeviationCeilingBps(network: PolicyNetwork): number {
  return ORACLE_DEVIATION_CEILING_BPS[network];
}

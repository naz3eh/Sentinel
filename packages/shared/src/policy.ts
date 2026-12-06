// Policy constants for the real check. Browser-safe: no imports. The mock check keeps its own
// policyVersion `mock-0`.

/** Policy version per network. Testnet gets its own version because its oracle rule differs. */
export const POLICY_VERSION = Object.freeze({
  'hedera:testnet': 'p0.1-testnet',
  'hedera:mainnet': 'p0.1',
} as const);

export type PolicyVersionId = (typeof POLICY_VERSION)[keyof typeof POLICY_VERSION];

/**
 * Whether the oracle deviation can change the verdict under this policy version. False on testnet,
 * where the SaucerSwap test pool is far off the market price; true for every other version.
 */
export function oracleDeviationGates(policyVersion: string): boolean {
  return policyVersion !== POLICY_VERSION['hedera:testnet'];
}

export const TESTNET_DEVIATION_NOTE =
  'testnet pool is ~54x off market price; deviation is shown but not used for the verdict on testnet';

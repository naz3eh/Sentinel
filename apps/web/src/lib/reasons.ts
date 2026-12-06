// Plain-language text for reason codes in HCS events and check reports. Unknown codes show the code.

const REASONS: Record<string, string> = {
  OK: 'All checks passed',
  CHECK_BUDGET: 'Check budget exhausted: the agent could not pay for a fresh check',
  PRICE_IMPACT_EXCEEDED: 'Price impact above the limit at this size',
  SLIPPAGE_EXCEEDED: 'Expected slippage above the limit',
  ORACLE_DEVIATION: 'Pool price too far from the Chainlink oracle price',
  ORACLE_STALE: 'Oracle price too old to trust',
  POOL_STALE: 'Pool state too old to trust',
  INSUFFICIENT_LIQUIDITY: 'Not enough liquidity in the pool for this size',
  QUOTE_FAILED: 'Could not get a quote from the pool',
  KILL_SWITCH: 'Kill switch on: trading is paused',
  SWAP_FAILED: 'The swap transaction failed on-chain',
  ALLOWANCE_FAILED: 'The token allowance for the router could not be set',
  MODEL_WAIT: 'The agent chose to wait',
  INVALID_INTENT: 'The agent proposed an action the policy does not allow',
  NO_REBALANCE: 'No rebalance needed',
  SPENDING_LIMIT: 'Spending limit reached',
  USDC_ASSOCIATION: 'The treasury account is not associated with USDC',
  REPORT_EXPIRED: 'The check report expired before the trade',
  TARGET_CHANGED: 'The market moved between checks',
};

export function reasonText(code: string): string {
  return Object.hasOwn(REASONS, code) ? (REASONS[code] as string) : code;
}

export const NO_TRADE = 'No trade, balances untouched.';

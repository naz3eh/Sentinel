# Sentinel

Sentinel sells an HBAR/USDC pre-swap check and runs a Hedera testnet treasury agent that buys the same check. The agent can wait, accept the quoted size, or choose a smaller size and request a new report. A buyer can use the service independently.

## Run the no-wallet demo

From the repository root, use Node 22 or later and pnpm 10.

```sh
pnpm install --frozen-lockfile
pnpm --filter @sentinel/api treasury replay
pnpm test
```

The replay verifies each saved report’s canonical hash and prints the network, block, quote, verdict and reason. The network observations are real. Both swap submission and HCS publication in the automated tests use local test doubles.

| Observed proposal                                                             | Result                                                                                                                                                                                                                                  | Evidence                                                                                                                        |
| ----------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| 1 HBAR on testnet (historical, policy `v1-direct-1`)                          | The pool quoted 0.041722 USDC. A 6.99% oracle gap exceeded the then 1.50% limit. The check returned `wait`. Testnet now uses policy `v1-direct-1-testnet` with a 10% ceiling (the testnet pool is ~7% off market); mainnet keeps 1.50%. | [Testnet block 43,967,341](https://hashscan.io/testnet/block/43967341) · [Full report](apps/api/evidence/testnet-wait.json)     |
| 100,000 HBAR on mainnet (**read-only mainnet check, no trade**)               | A 2.47% price impact exceeded the 1% limit. The check returned `resize`.                                                                                                                                                                | [Mainnet block 103,120,202](https://hashscan.io/mainnet/block/103120202) · [Full report](apps/api/evidence/mainnet-resize.json) |
| 10,000 HBAR at the same mainnet block (**read-only mainnet check, no trade**) | A separate check returned `accept` and quoted 480.727755 USDC.                                                                                                                                                                          | [Full report](apps/api/evidence/mainnet-accept.json)                                                                            |

In a wallet-free rehearsal, an on-device model chose to wait at the testnet oracle gap, resize the oversized request, and propose a swap for the passing size. The [model transcript](apps/api/evidence/model-rehearsal.json) ties each choice to its report hash.

The historical mainnet reports are read-only mainnet checks: no trade was made on mainnet. Each retains its original expiry. The funded testnet run will supply the treasury’s actual fill and HCS sequence numbers.

## Follow a decision

1. **Quote.** The API reads the direct SaucerSwap V1 pool, input reserve, quotes and two Chainlink feeds at one block. The free sample and paid `POST /v1/check` use this provider. x402 verifies payment, returns a report and settlement, and replays a previously settled request. [Market-check interface](apps/api/MARKETS.md)
2. **Choose.** The worker values its spendable HBAR and Circle USDC, compares the allocation to its target, and proposes a capped rebalance. A model receives balances, target, budget, recent runs and the paid report. Its structured choice and observation-based reason stay with the intent.
3. **Sign.** Before submission the worker reads balances and the market again. It enforces the router, two native funding assets, exact input, output floor, deadline, oracle agreement, fee reserve, rolling 24-hour caps and the kill switch. A reverse swap can grant an exact USDC allowance to the router. Confirmation triggers a fresh paid check before execution.
4. **Reconcile.** SQLite records the original Hedera transaction ID and reserves budget before the SDK sends. Recovery checks the mirror for that same ID. A successful fill requires the trader’s actual HBAR and Circle USDC deltas, including child transfers and fees, to match the order. HCS decision and result events go through the API’s authenticated publisher. The worker retains publication receipts and retries its outbox after failure. [Implementation and operator commands](apps/api/MARKETS.md#run-the-testnet-treasury)

The service account receives sales and pays its inputs. The trader uses a separate account. Add that trader to the service’s `TEAM_ACCOUNT_IDS` so its purchases appear as internal transfers. Independent sales, inputs, fees and trading gains have distinct economic meanings.

## Hedera references

- [SaucerSwap V1 contract deployments](https://docs.saucerswap.finance/developers/contracts)
- [HBAR to HTS exact-input swaps](https://docs.saucerswap.finance/developers/v1/swap/swap-hbar-for-tokens)
- [HTS to HBAR exact-input swaps](https://docs.saucerswap.finance/developers/v1/swap/swap-tokens-for-hbar)
- [HBAR units on the JSON-RPC relay](https://docs.hedera.com/evm/development/json-rpc)

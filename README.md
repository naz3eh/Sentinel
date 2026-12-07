# Sentinel

Sentinel sells an HBAR/USDC pre-swap check and runs a Hedera testnet treasury agent that buys the same check. The agent can wait, accept the quoted size, or choose a smaller size and request a new report. A buyer can use the service independently.

## Live deployment

Everything runs on **Hedera testnet**; ENS is on **Sepolia**.

| What | Link |
| --- | --- |
| Web app (Discover, Decisions, Books) | https://sentinel-liart-three.vercel.app |
| Demo video | https://www.loom.com/share/c228e32cff9e43a48a154bfe971a7430 |
| API base URL | https://sentinel-fjrx.onrender.com |
| API health | https://sentinel-fjrx.onrender.com/health |
| Paid check (x402, `POST`) | https://sentinel-fjrx.onrender.com/v1/check (add `?mode=sample` for a free sample) |
| MCP endpoint | https://sentinel-fjrx.onrender.com/mcp |
| HCS audit topic | [0.0.11749094 on HashScan](https://hashscan.io/testnet/topic/0.0.11749094) |
| ENS name | [sentinel-check.eth on Sepolia](https://sepolia.app.ens.domains/sentinel-check.eth) (Hedera address record → seller account) |
| Seller / service account | [0.0.11735699 on HashScan](https://hashscan.io/testnet/account/0.0.11735699) |
| Team accounts (never counted as revenue) | Test buyer [0.0.11736830](https://hashscan.io/testnet/account/0.0.11736830) · Treasury trader [0.0.11762215](https://hashscan.io/testnet/account/0.0.11762215) |
| Payment and swap token | Circle USDC [0.0.429274](https://hashscan.io/testnet/token/0.0.429274) (testnet) |

The API runs on Render's free tier. After a period of inactivity, the first request can take about 50 seconds while the service wakes up. Its idempotency store lives in `/tmp`, so the record of settled payments resets when the service restarts. Locally and on a host with a persistent volume, the store survives restarts (`IDEMPOTENCY_DB_PATH`).

Try it:

```sh
# Unpaid request: returns 402 with the x402 payment terms
curl -i -X POST https://sentinel-fjrx.onrender.com/v1/check \
  -H 'content-type: application/json' \
  -d '{"direction":"HBAR_TO_USDC","amountIn":"500000000","limits":{"maxPriceImpactBps":100,"maxSlippageBps":50}}'

# Free sample report
curl -s -X POST "https://sentinel-fjrx.onrender.com/v1/check?mode=sample" \
  -H 'content-type: application/json' \
  -d '{"direction":"HBAR_TO_USDC","amountIn":"500000000","limits":{"maxPriceImpactBps":100,"maxSlippageBps":50}}'
```

To pay for a check from your own testnet account, see [examples/README.md](examples/README.md).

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

## Outside input

Sentinel pays for one outside input per check cycle over x402, and logs each purchase as an
`input_expense` event (`team: false`, with the payment's transaction ID) on the HCS audit topic.
The outside input was discovered via the **Blocky402 Bazaar**, a public x402 directory. Its sellers
are **not team-controlled**:

| Seller                                | Hedera payTo   | Offer                                           | Status                                          |
| ------------------------------------- | -------------- | ----------------------------------------------- | ----------------------------------------------- |
| Vouch (`usevouch.fly.dev`, vouch.eth) | `0.0.11726403` | multi-source HBAR-USDC price, 0.003 Circle USDC | live; used                                      |
| oracle7 (oracle7.lien.eth)            | `0.0.11716440` | HBAR/USD (Coinbase 1-minute), 0.01 HBAR         | service offline on 6 Dec (account still active) |

The reference price is shown next to Chainlink and the pool price. It is for display only and never
changes a verdict.

## Hedera references

- [SaucerSwap V1 contract deployments](https://docs.saucerswap.finance/developers/contracts)
- [HBAR to HTS exact-input swaps](https://docs.saucerswap.finance/developers/v1/swap/swap-hbar-for-tokens)
- [HTS to HBAR exact-input swaps](https://docs.saucerswap.finance/developers/v1/swap/swap-tokens-for-hbar)
- [HBAR units on the JSON-RPC relay](https://docs.hedera.com/evm/development/json-rpc)

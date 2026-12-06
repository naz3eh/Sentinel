# Viraz’s pre-swap check

From the repo root, run `pnpm install --frozen-lockfile`, then try the read-only CLI. Amounts are in the input asset’s smallest unit. These commands need a public RPC connection and no wallet.

```sh
# Live testnet: one native HBAR into Circle USDC
pnpm --filter @sentinel/api market:check --amount-in 100000000

# Read the actual testnet refusal at the block where it was observed
pnpm --filter @sentinel/api market:check --block 43967341 --amount-in 100000000

# Historical sizing regression: 100,000 HBAR into USDC
pnpm --filter @sentinel/api market:check --network mainnet --block 103120202 --amount-in 10000000000000 --request-id replay-103120202

# Reverse direction: one Circle USDC into native HBAR on testnet
pnpm --filter @sentinel/api market:check --direction USDC_TO_HBAR --amount-in 1000000
```

## API handoff

The deployed API entry point calls `createMarketService` for both sample and paid requests. Its wire format is frozen at `0.1.0`. Example POST body:

```json
{
  "requestId": "demo-testnet-0001",
  "direction": "HBAR_TO_USDC",
  "amountIn": "100000000",
  "limits": { "maxPriceImpactBps": 100, "maxSlippageBps": 50 }
}
```

Add `?mode=sample` for a live free check. The paid response includes the validated report, canonical hash, and seller settlement metadata. The buyer can tighten policy limits. The service selects network and mode. Native HBAR is `0.0.0` with eight decimals. The route uses WHBAR and Circle USDC with six decimals. Override the public read-only relay with `HEDERA_TESTNET_RPC_URL` or `HEDERA_MAINNET_RPC_URL`.

Each run pins the V1 factory lookup, pair, reserves, quotes and both Chainlink USD feeds to one Hedera block. The provider verifies the on-chain token decimals. The service caps impact at 100 bps, slippage at 50 bps, baseline-to-oracle deviation at 150 bps on mainnet and 1000 bps on testnet (policy `v1-direct-1-testnet`; the testnet pool is ~7% off market), and proposed size at 1% of input-side reserves. Callers can tighten the limits. Both feeds have a 24-hour heartbeat. The pool quote expires within 60 seconds, sooner if the request or a feed requires it. The report uses integer arithmetic and rounds risk up to the next whole basis point. Requote the largest tested passing size before a worker prepares a swap. The report’s expected and minimum output apply to the original requested amount.

An invalid request raises a validation error. Absent liquidity or unavailable reads raise `MarketUnavailable` with a reason code. The CLI prints `available: false`, `verdict: wait` and exits with code 2. The payment handler should return an availability error and avoid final billing for an undelivered report. A complete report with a market-based `wait` verdict is a delivered check.

## Evidence for the demo

- **Testnet, 5 Dec 2026.** One HBAR quoted 0.041722 Circle USDC in pool `0xF25a66c45C9bc839127eF51Fb157180aFCCde45f`. Deviation from HBAR/USD divided by USDC/USD was 699 bps (rounded up). The resulting `wait` applies to every tested size. [Testnet block](https://hashscan.io/testnet/block/43967341)
- **Historical mainnet sample, 4 Dec 2026 (read-only mainnet check, no trade).** The 100,000-HBAR quote returned 4,700.770491 USDC. Impact was 247 bps, and 10,000 HBAR was the largest tested size inside policy. The expected verdict is `resize`. [Mainnet block](https://hashscan.io/mainnet/block/103120202)
- In the judge flow, label the check’s source network and sample/payment status. A buyer report ends at the verdict. The treasury worker’s later decision and swap receipt get distinct records. Show the output asset for the selected direction and reconcile the actual fill from the receipt.

Integration references: [SaucerSwap deployments](https://docs.saucerswap.finance/developers/contracts), [V1 quotes](https://docs.saucerswap.finance/developers/v1/swap/swap-quote), [Circle token IDs](https://www.circle.com/multi-chain-usdc/hedera), [testnet Chainlink feed directory](https://reference-data-directory.vercel.app/feeds-hedera-testnet.json).

## Run the testnet treasury

`treasury replay` requires no configuration. To inspect an existing run, set `TRADER_ACCOUNT_ID` and `TRADER_DB_PATH`, then use `treasury status <intent-id>`. An omitted intent ID lists all local runs. The status output includes model choices, full reports, check costs and settlement IDs, approval and swap IDs, actual fills, HCS sequences and explorer links.

For a funded run, configure the service with its own seller, internal-events secret and HCS topic. Include the trader account ID in the service’s `TEAM_ACCOUNT_IDS`. The trader needs an associated Circle test USDC balance for paid checks and enough HBAR to cover its policy reserve and fees. Set these variables in the worker process or load a private environment file with your normal shell tooling.

| Worker setting                                                     | Meaning                                                                                                                                                                    |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `TRADER_ACCOUNT_ID`, `TRADER_KEY`                                  | Dedicated testnet trader and its local signing key. Raw ECDSA hex or Hedera DER hex.                                                                                       |
| `CHECK_SERVICE_URL`, `SELLER_ACCOUNT_ID`, `INTERNAL_EVENTS_SECRET` | Service origin, expected seller and the credential for decision publication.                                                                                               |
| `TRADER_MODEL_URL`, `TRADER_MODEL`, optional `TRADER_MODEL_KEY`    | Full OpenAI-compatible chat-completions URL, model ID and optional bearer token. A localhost endpoint works.                                                               |
| `TRADER_HBAR_PER_TRADE`, `TRADER_USDC_PER_TRADE`                   | Per-swap input ceilings in tinybars and micro-USDC.                                                                                                                        |
| `TRADER_HBAR_PER_DAY`, `TRADER_USDC_PER_DAY`                       | Rolling 24-hour ceilings. HBAR includes execution and allowance fees. USDC includes check purchases.                                                                       |
| `TRADER_MAX_FEE`, `TRADER_HBAR_RESERVE`, `TRADER_CHECK_MAX_USDC`   | Per-transaction fee budget in tinybars, protected HBAR reserve in tinybars, maximum price per check in micro-USDC.                                                         |
| `TRADER_TARGET_USDC_BPS`, `TRADER_BAND_BPS`                        | USDC share of tradable value and rebalance tolerance. Defaults are 5,000 and 100 basis points.                                                                             |
| `TRADER_DB_PATH`, `TRADER_STOP_FILE`                               | Defaults are `data/treasury.sqlite` in the API working directory and that file path plus `.stop`. Keep one persistent database per trader, including its SQLite lock file. |

```sh
pnpm --filter @sentinel/api treasury run rebalance-demo-001
pnpm --filter @sentinel/api treasury recover
pnpm --filter @sentinel/api treasury status rebalance-demo-001
```

The run command starts one decision cycle and polls for receipts for up to four minutes. A pending allowance or swap retains its budget and original transaction ID. Reuse the intent ID to resume. A confirmed allowance spends only its observed fee. A reverse swap then rechecks the market, the exact allowance and the available budget. Creating the stop file blocks new payment and trade submissions. Receipt recovery and HCS delivery can continue while stopped.

The journal stores exact signed x402 payment bytes privately for settlement retries. The status command omits those bytes. An unresolved check payment remains reserved. An unresolved swap keeps the worker from submitting another swap until the mirror reports its outcome or has indexed past the native transaction’s validity plus a grace period. A transfer mismatch retains the reservation for inspection. HCS delivery is at least once. Consumers can group repeated messages by event type, request ID and report hash if an acknowledgement is lost. The local journal retains the model’s rationale alongside the canonical report. Use the report’s reason and numerical fields for verified impact, price gap and size.

On testnet the signer uses router `0.0.19264`, WHBAR `0.0.15058` and Circle USDC `0.0.429274`. It simulates the exact calldata and pins the output recipient to the trader account. On a fill, the mirror adapter aggregates the parent transaction and its successful child transfers, accounts for staking rewards and separates the HBAR fee. Use the confirmed swap’s HashScan link alongside the HCS receipts from `treasury status` for the live judging demo.

For a wallet-free model rehearsal, set only the model URL, name and optional model key, then run `pnpm --filter @sentinel/api treasury rehearse`. It sends three saved market observations and an example allocation through the same model and intent validator as the worker. It prints the model’s proposed action and reason beside the policy outcome. It uses historical evidence and performs no Hedera writes.

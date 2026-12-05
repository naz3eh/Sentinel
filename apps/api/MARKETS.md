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

Nazeeh’s `POST /v1/check` handler can import `runMarketCheck` from `./markets/check.js`. Pass the request body and a server-selected `sample` or `paid` mode. The payment layer owns settlement, caching and binding a payment to one request. Keep the historic replay function on the sample path. If a retry uses a stored paid report, return that report with its original expiry.

```ts
const report = await runMarketCheck({
  requestId: 'demo-testnet-0001',
  network: 'hedera:testnet',
  tokenIn: '0.0.0',
  tokenOut: '0.0.429274',
  amountIn: '100000000',
  limits: { maxPriceImpactBps: 100, maxSlippageBps: 50, maxOracleDeviationBps: 150 },
}, 'sample');
```

The request parser lives in `@sentinel/shared`. The result matches `shared/check-report.schema.json` and includes its RFC 8785 SHA-256 hash. Persist the exact report next to its HCS reference. Native HBAR is `0.0.0` in the report, with 8 decimals. The same-network WHBAR token is used only for router reads. Circle USDC has 6 decimals. Direction follows the IDs. The service can set `HEDERA_TESTNET_RPC_URL` or `HEDERA_MAINNET_RPC_URL` to override the public read-only relay.

Each run pins the V1 factory lookup, pair, reserves, quotes and both Chainlink USD feeds to one Hedera block. The service caps impact at 100 bps, slippage at 50 bps, baseline-to-oracle deviation at 150 bps and proposed size at 1% of input-side reserves. Callers can tighten the limits. Both feeds have a 24-hour heartbeat. The pool quote expires within 60 seconds, sooner if the request or a feed requires it. The report uses integer arithmetic and rounds risk up to the next whole basis point. Requote the largest tested passing size before a worker prepares a swap. The report’s expected and minimum output apply to the original requested amount.

An invalid request raises a validation error. Absent liquidity or unavailable reads raise `MarketUnavailable` with a reason code. The CLI prints `available: false`, `verdict: wait` and exits with code 2. The payment handler should return an availability error and avoid final billing for an undelivered report. A complete report with a market-based `wait` verdict is a delivered check.

## Evidence for the demo

- **Testnet, 5 Dec 2026.** One HBAR quoted 0.041722 Circle USDC in pool `0xF25a66c45C9bc839127eF51Fb157180aFCCde45f`. Deviation from HBAR/USD divided by USDC/USD was 699 bps (rounded up). The resulting `wait` applies to every tested size. [Testnet block](https://hashscan.io/testnet/block/43967341)
- **Historical mainnet sample, 4 Dec 2026.** The 100,000-HBAR quote returned 4,700.770491 USDC. Impact was 247 bps, and 10,000 HBAR was the largest tested size inside policy. The expected verdict is `resize`. [Mainnet block](https://hashscan.io/mainnet/block/103120202)
- In the judge flow, label the check’s source network and sample/payment status. A buyer report ends at the verdict. The treasury worker’s later decision and swap receipt get distinct records. Show the output asset for the selected direction and reconcile the actual fill from the receipt.

Integration references: [SaucerSwap deployments](https://docs.saucerswap.finance/developers/contracts), [V1 quotes](https://docs.saucerswap.finance/developers/v1/swap/swap-quote), [Circle token IDs](https://www.circle.com/multi-chain-usdc/hedera), [testnet Chainlink feed directory](https://reference-data-directory.vercel.app/feeds-hedera-testnet.json).

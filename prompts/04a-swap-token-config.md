# Step 4a: two USDC token IDs (payment vs swap), testnet policy constants, asset labels

## Goal
On testnet, Circle USDC `0.0.429274` (what we're paid in) has no usable SaucerSwap pool. Swaps use
SaucerSwap's test USDC `0.0.5449`. Pin both IDs separately, so a swap amount can never be counted
as Circle-USDC revenue. Make the check report use the swap token.

## Repo root
`/Users/naz3eh/code/Sentinel`. Do NOT commit, do not read or create `.env`, and spend nothing.

## Verified facts (live, today; reviewer-confirmed)
- `0.0.429274`: Circle "USD Coin", 6 decimals, treasury 0.0.5176. This is the x402 payment asset.
- `0.0.5449`: SaucerSwap testnet "USD Coin", 6 decimals, treasury 0.0.3923. This is the swap leg.
- WHBAR `0.0.15058` (8 decimals). SaucerSwap V1: factory `0.0.9959`, router `0.0.19264`, pool
  WHBAR/0.0.5449 is `0.0.2661044` (EVM `0x87664e55d9606657f049139ff654390a72657667`; token0 =
  0.0.5449, token1 = WHBAR).
- Mainnet: both are Circle USDC `0.0.456858`.

## Changes
1. **Config** (`apps/api/src/config.ts`; the scripts' config uses it too):
   - Replace `USDC_TOKEN_ID` with `PAYMENT_USDC_TOKEN_ID`. Default on testnet `0.0.429274`; required
     on mainnet. Still accept the old `USDC_TOKEN_ID` as a fallback, and log a one-line deprecation
     note when it's used.
   - Add `SWAP_USDC_TOKEN_ID`: default on testnet `0.0.5449`; required on mainnet. Add
     `WHBAR_TOKEN_ID`: default on testnet `0.0.15058`.
   - Rename the config field `usdcTokenId` to `paymentUsdcTokenId` everywhere (x402 gateway,
     requirements, recovery, MCP guard, scripts, tests), and add `swapUsdcTokenId` and `whbarTokenId`.
   - Mainnet sanity rule: if network is mainnet and the two USDC IDs differ, fail at startup with
     a clear message, since both must be `0.0.456858`.
2. **`.env.example`:** `PAYMENT_USDC_TOKEN_ID=0.0.429274`, `SWAP_USDC_TOKEN_ID=0.0.5449`,
   `WHBAR_TOKEN_ID=0.0.15058`. Above them, add a comment saying:
   - On testnet they differ, because Circle USDC has no usable SaucerSwap testnet pool. Swaps use
     SaucerSwap's test USDC (0.0.5449).
   - Payment-token amounts are revenue and expenses. Swap-token amounts are trading only, and never
     revenue.
   - On mainnet both are Circle USDC 0.0.456858.

   Remove the old `USDC_TOKEN_ID` line.
3. **Shared asset registry** (`packages/shared/src/assets.ts`, browser-safe: no `node:` imports;
   export it from the index AND from a new `./assets` subpath, the way `./mirror` is done):
   - `ASSETS` is keyed by network and token ID. Each entry is
     `{ id, decimals, symbol, label, role: 'payment' | 'swap' | 'native' | 'wrapped' }`, with:
     - testnet:
       - `0.0.0` → `HBAR`, native, 8 decimals
       - `0.0.15058` → `WHBAR`, wrapped, 8 decimals
       - `0.0.429274` → label `Circle USDC (0.0.429274)`, role payment
       - `0.0.5449` → label exactly `SaucerSwap test USDC (0.0.5449)`, role swap
     - mainnet:
       - `0.0.0` → HBAR
       - `0.0.456858` → `Circle USDC (0.0.456858)`, roles payment and swap. Use a `roles` array if
         that's cleaner.
   - `assetLabel(network, id)`: an unknown ID returns `Unknown token (0.0.x)`. Never guess from a
     symbol.
   - `isRevenueAsset(network, id)`: true only for the payment USDC.
   - `formatAmount(raw, decimals)`: integer string math, never floats.
   - Tests:
     - `0.0.5449` is never a revenue asset on testnet.
     - Labels are exact.
     - An unknown ID gets no symbol.
     - `formatAmount` handles the edge cases.
4. **Policy constants** (`packages/shared/src/policy.ts`, browser-safe, exported):
   - `POLICY_VERSION = { 'hedera:testnet': 'p0.1-testnet', 'hedera:mainnet': 'p0.1' }`.
   - `oracleDeviationGates(policyVersion)`: false for `p0.1-testnet`, true otherwise.
   - `TESTNET_DEVIATION_NOTE = 'testnet pool is ~54x off market price; deviation is shown but not used for the verdict on testnet'`.
   - These are shared constants for Viraz's check. The mock keeps `policyVersion: 'mock-0'`.
5. **Mock check** (`apps/api/src/check/mock.ts`): the report's `tokenIn`/`tokenOut` for the USDC
   leg use `swapUsdcTokenId` (6 decimals), not the payment token. Everything else stays the same.
   Update the tests.
6. **HCS events:**
   - `service_payment` / `input_expense` keep using the payment token, as they do now.
   - Add a builder `swapResultEvent(...)` in `apps/api/src/hedera/events.ts` with
     `amount.asset` = tokenIn. `expectedOut` / `receivedOut` are in the swap token's units.
   - Add a doc comment saying `receivedOut` is in `SWAP_USDC_TOKEN_ID` units on testnet and is
     never revenue.
   - No schema change.

## Acceptance
- New and updated tests pass, including:
  - the mock report's `tokenOut.id` is `0.0.5449` for HBAR_TO_USDC;
  - the x402 requirements still use `0.0.429274`;
  - the mainnet mismatch rule;
  - the `USDC_TOKEN_ID` fallback.
- `grep -rn "usdcTokenId\b" apps packages examples` finds nothing except deliberate aliases.
- From the root these exit 0: `pnpm lint`, `pnpm typecheck`, `pnpm test`,
  `pnpm --filter @sentinel/web build`.

## Do not
- Do not touch `shared/` (JSON schemas and fixtures), `apps/web`, `PLAN.md`, `docs/` or `prompts/`.
- Do not read or create `.env`, run paying scripts, or commit. Leave no processes running.

## Report
Files changed, test counts, the checks, and any deviations.

# Sentinel — build plan (Nazeeh's part)

Deadline: **Sun 6 Dec 2026, 10:30 PM IST**. Our target: built + recorded by **Sun 8:00 PM IST**.
Started: Sat 5 Dec, ~7 PM IST. Network for everything: **Hedera testnet**, **ENS on Sepolia**.

Status key: `todo` · `doing` · `blocked` · `done` (done = acceptance checks passed + committed)

| # | Step | Target (IST) | Status | Acceptance checks |
|---|------|--------------|--------|-------------------|
| 1a | Monorepo scaffold (apps/web, apps/api, packages/shared), strict TS, lint, typecheck | Sat 8 PM | done | install, lint, typecheck, test, web build all exit 0; no .env committed |
| 1b | Draft shared schemas (DRAFT, verbatim from brief) | Sat 8 PM | done | files match brief Appendix A; Nazeeh OK'd with decisions below |
| 1c | packages/shared zod mirrors + reportHash (JCS) + vitest suite | Sat 8 PM | done | fixtures validate (zod + ajv); symbol ID, decimal amount, swap_result w/o receivedOut, decision w/o verdict rejected; HCS events ≤ 1024 B |
| 1d | Freeze schemas at 0.1.0 with agreed decisions (verdict mapping, txId cap, HBAR note) | Sat 8 PM | done | mapping + txId tests pass in zod and ajv; fixture hash recomputed; no `-draft` left |
| 2 | x402 endpoint (`POST /v1/check`) with mocked check | Sat 11 PM | done (live REST run passed Sun 6 Dec) | 402 challenge; paid call returns report + settlementId; repeat = same result; reused payment + different payload rejected; `?mode=sample` free and labelled |
| 3 | HCS publisher + mirror-node reader | Sun 1 AM | done (live testnet smoke test passed); oracle7 purchase (3b) on hold | one event of each type published on testnet and read back via mirror node, schema-valid |
| 4 | Integrate Viraz’s live market provider | Sun 10 AM | **done**: PR #1 squash-merged; Sun 6 Dec fixes: network oracle ceilings (testnet 1000 bps `v1-direct-1-testnet`, mainnet 150 `v1-direct-1`), `CHECK_SOURCE=live|mock`, feed cadence/age in `treasury status`; treasury demo prep next (4A) | sample and paid paths use the frozen schema; historical accept/resize/wait reports and offline x402 integration are covered |
| 5 | MCP adapter (Streamable HTTP, tool `sentinel_check` → x402 endpoint) + sample client | Sun 12 PM | **5b done**: hosted `/mcp` holds no payer key; the caller pays via the official x402 MCP transport (`_meta["x402/payment"]` → our `POST /v1/check`, so idempotency/409/HCS are shared); `examples/buy-a-check-mcp.ts` (`npm run buy:mcp`). MCP live run waits for Circle USDC on the test buyer | outside script with its own testnet account pays and receives a report through MCP |
| 6 | Frontend: Decisions + Books from HCS, then Discover | Sun 4 PM | **done** (Decisions, Books, Discover with stubbed ENS; fixtures `?fixtures=1` in dev; 1280px screenshots checked). Mobile layout not done (cut list). API now sends CORS for /health, /v1/*, /mcp (`CORS_ORIGINS`) | loads from mirror node only; skeleton/error/empty states; view-raw toggle; 1280px looks right |
| 7 | ENS on Sepolia: name + ENSIP-26 records; Discover resolves them | Sun 5 PM | todo | clean browser: name alone → paid check |
| 8 | Deploy, README, release tests, video script, record | Sun 8 PM | todo | live URL works from a clean browser; video 2–4 min |

Buffer: Sun 8 PM – 10:30 PM for submission form and fixes only.

## Solo day plan (Nazeeh, Sun 6 Dec; Viraz offline)
Order: sync → token (Circle 0.0.429274 everywhere) → PR #1 fixes → in parallel (A) treasury demo prep + 5b, (B) frontend → oracle7 input → deploy (Railway API, Vercel web) → ENS Sepolia → outside sale → README/video. Cut order: 5b, mobile layout, "view raw". Never cut: refusal + swap demo, non-team sale, paid input, ENS name → paid check. Ask before pushing.

## Cut list (in order, if we slip)
1. Mobile layout. 2. "View raw" polish. 3. Multiple oracle feeds (HBAR/USD only). 4. Books "trading P&L" chart (keep table). Never cut: refusal + executed swap on HashScan, non-team sale, ENS → paid check.

## Blocked / risks (tell Nazeeh early)
- **Testnet route (Viraz, verified 5 Dec).** SaucerSwap V1 factory returned `0xF25a66c45C9bc839127eF51Fb157180aFCCde45f` for WHBAR `0.0.15058` and Circle USDC `0.0.429274` at [block 43,967,341](https://hashscan.io/testnet/block/43967341). The one-HBAR quote was 0.041722 USDC. Oracle deviation was 699 bps against the 150 bps cap, so the check returned `wait`. Recheck before signing. See the [market-check handoff](apps/api/MARKETS.md).
- **Non-team buyer (Most Profitable).** Need a real outside person/agent to pay by Sun afternoon. Action: line someone up tonight; the sample client (step 5) is what we send them.
- **Paid outside input (Most Profitable).** hbar402 is **dead**: `hbar402.okeyamy.xyz` is stuck in a 308 redirect loop (checked Sat 5 Dec ~8:40 PM). Live replacements found in the Blocky402 bazaar, each answering with a real 402: (a) `https://usevouch.fly.dev/v1/price`, HBAR-USDC multi-source price, 0.003 USDC (3000 raw, `0.0.429274`), payTo `0.0.11726403`; (b) `https://oracle7-production.up.railway.app/quote/HBAR-USD`, 0.01 HBAR, payTo `0.0.11716440`. Recommended: (a), so revenue and expense are both in USDC. **Need Nazeeh/Viraz to confirm neither payTo is a team account.**
- **Idempotency storage on serverless.** In-memory works locally; Vercel needs a store (Upstash Redis) or we host apps/api on a long-running box. Decide in step 2.
- **Facilitator.** `https://x402.org/facilitator` supports `hedera:testnet` only — fine, we're testnet.
- **Sepolia ETH + Sepolia USDC/test DAI** for ENS (step 7). ENSv2 registration fees are paid in a stablecoin (plus an approval tx); ETH is still needed for gas and text records.

- ~~Settle timeout = uncertain charge~~ → fixed in step 3. The mirror lookup uses the payment's txId, taken from the signed transaction bytes, and requires an exact USDC credit to the seller.

## Token decision, FINAL (Nazeeh, Sun 6 Dec afternoon): Circle USDC 0.0.429274 for everything
- Payments, the market check and the treasury swap all use Circle USDC `0.0.429274` on testnet (`0.0.456858` on mainnet). `PAYMENT_USDC_TOKEN_ID = SWAP_USDC_TOKEN_ID = 0.0.429274`; startup asserts both equal `marketNetworks[network].usdc`.
- Why: Viraz found the SaucerSwap V1 pool WHBAR/0.0.429274 (`0xF25a66c4…E45f`), priced ~7% from Chainlink on 5 Dec (vs ~54× for 0.0.5449), and his treasury needs the check token = swap token.
- Live re-check Sun 6 Dec (after the revert): deviation **27 bps** at that moment, so the pool moves; it is very thin (50 HBAR → 1,456 bps impact; 5 HBAR → 165 bps; 1 HBAR → 0).
- The 0.0.5449 team payment on the topic (seq 1) stays; Books shows it under team/test traffic. 0.0.5449 is in the asset registry with no role.
- **Superseded below**: the 0.0.5449 swap-leg decision and the p0.1-testnet "deviation not gating" rule. Testnet deviation now gates at 1000 bps.

## Swap token decision (SUPERSEDED, Nazeeh, Sun 6 Dec ~12:30 IST)
- `PAYMENT_USDC_TOKEN_ID=0.0.429274` (Circle) for the x402 price, sales and service_payment / input_expense. `SWAP_USDC_TOKEN_ID=0.0.5449` (SaucerSwap test USDC) for quotes, check report tokenIn/tokenOut and swap_result. Both are `0.0.456858` on mainnet.
- Verified live (mirror `contracts/call`, read-only):
  - factory 0.0.9959 `getPair(WHBAR 0.0.15058, 0.0.5449)` = pool **0.0.2661044** (token0 = 0.0.5449, token1 = WHBAR);
  - router 0.0.19264 `getAmountsOut(1 HBAR)` = 2.410468 USDC(5449);
  - reserves 316,886 USDC / 131,067 WHBAR.
- **The test pool is ~54× off market** (~$2.41/HBAR vs ~$0.0445). **Option (a):** policy `p0.1-testnet` computes and shows `oracleDeviationBps` but doesn't gate on it (reason text: "testnet pool is ~54x off market price; deviation is shown but not used for the verdict on testnet"). Impact, slippage, liquidity and freshness still gate. Mainnet `p0.1` gates on deviation. No schema change.
- **Demo sizing** (live quotes 07:07 UTC; price impact excludes the 0.3% LP fee, measured against a 1-HBAR quote): 300 → 22.7 bps, 500 → 37.8, 650 → 49.1, 800 → 60.4, 1000 → 75.4. **`maxPriceImpactBps = 50`**: 1000 HBAR → resize (largestPassingSize 650), 500 HBAR → accept. If impact includes the fee, use ~80. Re-measure before recording.
- Books and UI: label swap amounts "SaucerSwap test USDC (0.0.5449)"; never revenue. Trading P&L is separate, valued per token ID.

## Step 3 decisions (Nazeeh, Sat 5 Dec ~8:30 PM)
- Operator = seller. Its key lives only in our API's `.env`. The operator is the HCS submit key, and gets associated with USDC `0.0.429274`.
- Viraz's treasury agent has its own account (listed in `TEAM_ACCOUNT_IDS`, always `team: true`). It publishes `decision` / `swap_result` through `POST /internal/events` (bearer `INTERNAL_EVENTS_SECRET`, compared in constant time). Only our x402 layer writes `service_payment` / `input_expense`.
- API host: Railway (always-on), idempotency in SQLite (better-sqlite3) on a Railway volume (`IDEMPOTENCY_DB_PATH`). Web: Vercel.
- **Operator / seller:** `0.0.11735699` (ECDSA, 1000 HBAR at setup) — https://hashscan.io/testnet/account/0.0.11735699
- **USDC association** `0.0.429274`: SUCCESS — https://hashscan.io/testnet/transaction/0.0.11735699-1796491155-096665534
- **HCS audit-log topic `HCS_TOPIC_ID=0.0.11749094`** (memo `sentinel audit log v0.1.0`, submit key = operator, no admin key → immutable). https://hashscan.io/testnet/topic/0.0.11749094 · created in https://hashscan.io/testnet/transaction/0.0.11735699-1796491158-709064882. **Example events never go here** (hcs-smoke has a hard refusal, no override).
- **Smoke topic `HCS_SMOKE_TOPIC_ID=0.0.11749095`** (EXAMPLE data only) — https://hashscan.io/testnet/topic/0.0.11749095

## Shared schema decisions (0.1.0, agreed by Nazeeh Sat 5 Dec)
1. Native HBAR is `0.0.0` in tokenIn/tokenOut; the pool leg (WHBAR) is identified inside the quote.
2. Amounts are integer strings in the smallest unit, plus `decimals` per token.
3. `reportHash` is computed in our x402 layer. Viraz's check returns the report without it (`CheckReportWithoutHash`).
4. All extra fields are kept (report: mode, minOutput, poolPrice, generatedAt, schemaVersion; event: verdict, action, settlementId, expectedOut, receivedOut, feeTinybars).
5. The verdict mapping is enforced in the JSON schema and zod: accept→OK; resize→PRICE_IMPACT_EXCEEDED|SLIPPAGE_EXCEEDED|INSUFFICIENT_LIQUIDITY with non-null largestPassingSize; wait→everything else.
6. `txId` is capped at `^0\.0\.[0-9]{1,10}@[0-9]{1,12}\.[0-9]{1,9}$`.

**HCS size guard:** schema validity does NOT guarantee ≤ 1024 B (uncapped entity-ID digits in `amount.asset`, unbounded fractional seconds in `time`, control characters escaped by JSON). An event of ASCII fields at their max limits is 924 B. `serializeHcsEvent` is the real guard: always publish through it.

**Viraz has NOT yet confirmed 1, 2 and 4.** Anything he changes there is only a fixture and type update (schema + zod + fixtures), not a redesign.

## Log
- Sat 5 Dec ~7 PM: brief read, plan written, scaffold delegated, schemas drafted + validated against example fixtures (`shared/examples/`, clearly labelled EXAMPLE).
- Sat 5 Dec ~7:30 PM: step 1a passed review (lint, typecheck, test, web build all exit 0). Inter is self-hosted via @fontsource-variable/inter, so the build needs no network access. TypeScript is pinned to ~6.0 because typescript-eslint and eslint-config-next don't support 7 yet.
- Sat 5 Dec ~7:15 PM: session resumed. Re-ran step 1a checks (all exit 0). Found step 1 missing the zod mirrors / reportHash / schema tests from the brief → step 1c (`prompts/01c-shared-zod.md`) delegated.
- Sat 5 Dec ~7:25 PM: step 1c passed review — re-ran lint, typecheck, test (shared 41/41, api 1/1), web build: all exit 0. Example fixture reportHash matches computed JCS hash. Note: `@sentinel/shared` index pulls in `node:crypto`; web may need a browser-safe entry later.
- Sat 5 Dec ~7:40 PM: Nazeeh OK'd the schemas with decisions 1–6 → step 1d (`prompts/01d-schema-v0.1.0.md`) delegated. Commit identity set repo-local to Nazeeh <naz3eh noreply>; step 1c commit re-authored (was never pushed).
- Sat 5 Dec ~7:50 PM: step 1d passed review. Re-ran lint, typecheck, test (shared 58/58, api 1/1) and web build: all exit 0. No `-draft` left. New fixture hash `sha256:b7bc3c0d…55e5`, verified independently with canonicalize + sha256.
- Sat 5 Dec ~8:05 PM: x402 facts re-verified (hedera-docs MCP + npm + live `/supported`): `@x402/core` + `@x402/hedera` 2.33.0; v2 headers PAYMENT-REQUIRED / PAYMENT-SIGNATURE / PAYMENT-RESPONSE. `hedera:testnet` facilitators are live at x402.org (fee payer 0.0.9185802), Blocky402 (0.0.7162784) and Launa (0.0.9839454), so two are fallbacks. The library's own testnet USDC is 0.0.429274, which matches ours. **Books note:** the settled txId's payer account is the facilitator (fee payer), not the buyer, so the buyer comes from `payer` in verify/settle. Step 2 (`prompts/02-x402-endpoint.md`) delegated. It uses `x402ResourceServer` directly, not `@x402/hono`, because the middleware can't do idempotency or payload binding.
- Sat 5 Dec ~8:20 PM: step 2 passed review. Re-ran lint, typecheck, test (shared 71/71, api 22/22) and web build: all exit 0. Read `paid-check.ts`. Live smoke test against x402.org: unpaid → 402, sample → 200 (labelled, resize), garbage payment header → 400. Idempotency store is still in memory; the deploy choice (always-on host vs Vercel + Upstash) is waiting on Nazeeh.
- Sat 5 Dec ~8:45 PM: step 3 code (`prompts/03-hcs-mirror-store.md`) delegated: publisher, browser-safe mirror reader, `/internal/events`, SQLite store, settle-timeout recovery via the mirror (the payment txId comes from the signed transaction bytes), and scripts. On-chain actions are blocked: there is no `.env` in the repo yet.
- Sat 5 Dec ~9:15 PM: step 3 code passed review. Re-ran lint, typecheck, test (shared 81/81, api 82/82) and web build: all exit 0. Read the recovery path, the `/internal/events` auth and the on-chain scripts. Stopped an orphaned dev server left behind by the step 2 subagent's smoke test (`SELLER_ACCOUNT_ID=0.0.1234`, port 8787). `.gitignore` now covers `apps/api/data/`, `*.sqlite*` and `*.db*`. Paid requests now wait for the HCS publish (retried once) before returning 200.
- Sat 5 Dec ~9:30 PM: `.env` has only `INTERNAL_EVENTS_SECRET`. HEDERA_OPERATOR_ID and HEDERA_OPERATOR_KEY are missing, so the on-chain steps are paused. Outside-input survey (nothing paid):
  - **usevouch** (`/v1/price?pair=HBAR-USDC`): live, answered at 15:13 UTC today. 0.003 USDC (3000 raw, dynamic pricing), payTo 0.0.11726403. Returns `{pair, price, status: AGREED|…, timestamp, sources[{source, outlier}]}`. Each answer is signed (EIP-191) and logged to HCS topic 0.0.11726423. Owner unknown: identities are vouch.eth, ERC-8004 #248 and the HOL registry; no public repo. It is itself an entrant in the same track (public books at /v1/books), and its testnet sources include oracle7.
  - **oracle7.lien.eth** (`/quote/HBAR-USD`): live. 0.01 HBAR (1,000,000 tinybars), payTo 0.0.11716440. Returns `{pair, price, change1hPct, volatility1hAnnualised, source: "coinbase-exchange 1m candles"}`. Owner: the "lien" project (ENS lien.eth); no public repo found. Free info at `/`.
  - **hbar402**: dead (308 loop). Owner OkeyAmy (github.com/OkeyAmy/hbar402); last push Nov 18. Per its README it would return HBAR/USD, 24h change, volume and market cap via CoinGecko.
- Sat 5 Dec ~9:55 PM: step 3 went live on testnet.
  - verify-operator: `0.0.11735699`, ECDSA_SECP256K1, 1000 HBAR, and the key matches the account.
  - USDC associated. Audit topic 0.0.11749094 and smoke topic 0.0.11749095 created.
  - hcs-smoke passed: 4 events (one of each type) published and read back via the mirror, all valid and equal.
  - The audit topic has 0 messages.
  - Fixed a real bug: the mirror node rejects `sequencenumber=gt:0` with a 400; regression test added.
  - Fixed `.env`: `INTERNAL_EVENTS_SECRET` appeared twice and the later, empty copy won. Removed the empty line.
  - `create-topic` gained `--smoke`. `buy-oracle7-once.ts` is committed but has NOT been run: oracle7 is on hold until Nazeeh confirms the accounts with Viraz.
- Sat 5 Dec ~10:10 PM: step 3 accepted by Nazeeh. Step 4 is blocked on Viraz, so step 5 was delegated (`prompts/05-mcp-and-sample-client.md`): official MCP SDK v2 (`@modelcontextprotocol/server` + `/hono`), stateless Streamable HTTP at `/mcp`, and the tool buys via in-process `app.fetch` → `POST /v1/check` (the real x402 path). Its payer guard pays only our own seller, USDC and price. `examples/` is standalone and reads only `examples/.env`.
  - **Decided (Nazeeh): option B, built after the step 5 live run (step 5b).** The hosted `/mcp` never spends our funds. With no payment, `sentinel_check` returns the x402 PaymentRequired terms; `mode=sample` stays free. `MCP_PAYER_*` is used only by our own demo agent script, which pays like an outsider. A payment reused for a different payload is a tool error (409 semantics).
  - **Official transport exists, so we follow it:** x402 spec `specs/transports-v2/mcp.md` (github.com/x402-foundation/x402). The payment goes in `params._meta["x402/payment"]` (a PaymentPayload). Terms come back as `isError: true` with PaymentRequired in `structuredContent` and as JSON in `content[0].text`. The settlement comes back in `result._meta["x402/payment-response"]`. Client: `@x402/mcp` 2.33.0 `createx402MCPClient` (built on MCP SDK v1 1.32; wire-compatible with our v2 server). Server: our own handler forwards `_meta` → `PAYMENT-SIGNATURE` → `POST /v1/check`. We don't use `createPaymentWrapper`, because it settles in-process and would skip `/v1/check`'s idempotency and recovery.
- Sat 5 Dec ~11:30 PM: step 5 code passed review.
  - Re-ran lint, typecheck, test (shared 82, api 94, examples 6) and web build: all exit 0. `examples/.env` is gitignored, `.env.example` is not, and apps/api never reads `BUYER_*`. No stray processes.
  - MCP SDK v2 `createMcpHandler` (stateless). Hono adapter not used: localhost-only host checks.
  - Known gap, closed by 5b: the hosted `/mcp` with `MCP_PAYER_*` set would let anyone spend the payer's USDC (to ourselves, but it drains the balance). So **don't set `MCP_PAYER_*` on Railway.** 5b removes the server-side payer.
- Sun 6 Dec ~12:45 IST: swap-token decision recorded. Pool verified live and demo sizing table computed. `docs/viraz-handover.md` written. Step 4a (`prompts/04a-swap-token-config.md`) delegated: PAYMENT/SWAP token config, shared asset registry and labels, policy constants, mock tokenOut = 0.0.5449. Part 1 live run (REST) is still waiting: buyer 0.0.11736830 has no USDC yet (faucet transfer never arrived).
- Sun 6 Dec ~1:05 PM IST: step 4a passed review. Re-ran lint, typecheck, test (shared 88, api 98, examples 6) and web build: all exit 0. Tightened the mainnet rule: both USDC IDs must equal 0.0.456858, not just each other, and a test was added. `PAYMENT_USDC_TOKEN_ID` / `SWAP_USDC_TOKEN_ID` / `WHBAR_TOKEN_ID` are in config and `.env.example`. Shared `assets` registry: '0.0.5449' is labelled 'SaucerSwap test USDC (0.0.5449)' with role swap, and `isRevenueAsset` is false for it. `policy` constants: p0.1-testnet / p0.1. The mock check's USDC leg = 0.0.5449.
- Sun 6 Dec ~2:45 PM IST: **testnet payments switched to SaucerSwap USDC 0.0.5449** (Nazeeh). Circle's faucet never delivered to buyer 0.0.11736830. `PAYMENT_USDC_TOKEN_ID=0.0.5449` = `SWAP_USDC_TOKEN_ID` on testnet; mainnet stays 0.0.456858. Asset registry: 0.0.5449 roles payment+swap, Circle 0.0.429274 kept with no role. Revenue = service_payment events only, never swap_result. Seller 0.0.11735699 associated with 0.0.5449 (https://hashscan.io/testnet/transaction/0.0.11735699-1796548216-618073802).
- **Part 1 REST live run PASSED** (x402.org facilitator accepted 0.0.5449): https://hashscan.io/testnet/transaction/0.0.9185802-1796548260-644360770. SUCCESS; 0.0.5449 −10000 buyer 0.0.11736830 / +10000 seller 0.0.11735699; network fee paid by facilitator 0.0.9185802. Buyer 1310464714 → 1310454714 raw (exactly −0.01). HCS audit topic 0.0.11749094 seq 1 = service_payment, asset 0.0.5449, counterparty 0.0.11736830 team:true, txId = settlementId. `--replay` with the same payment: HTTP 200, X-Sentinel-Replay: true, same settlementId, no new transfer, balances unchanged, still 1 topic message. Run the API locally with `node --env-file=../../.env --import tsx src/index.ts` (index.ts doesn't load .env itself; Railway injects env).
- Sun 6 Dec afternoon (solo): rebased onto origin/main after PR #1 (Viraz's live market check + treasury) was squash-merged. Conflicts in PLAN.md/shared index resolved, keeping Viraz's rows and both exports. Reverted testnet payments to Circle USDC 0.0.429274 (payment = swap = marketNetworks usdc, asserted at startup). PR #1 fixes: (a) oracle ceiling testnet 1000 / mainnet 150 bps, policyVersion `v1-direct-1-testnet` with the ~7% note in the reason, tests for both networks; (b) `CHECK_SOURCE=live|mock` (default live); (c) HEDERA_TESTNET_RPC_URL already honoured (else hashio), now documented in .env.example; (d) `treasury status` shows HBAR/USD and USDC/USD cadence, age at check and age now; (e) README/MARKETS label the mainnet evidence "read-only mainnet check, no trade". Live testnet check: policy v1-direct-1-testnet, deviation 27 bps, 500 HBAR → resize to 5 HBAR (impact 1456 bps). Frontend delegated (`prompts/06-frontend.md`).
- Sun 6 Dec: 5b landed first try (tests: buyer key signs/pays/gets report + payment-response; 409 on reuse; unpaid hosted call → 0 verify/settle; sample free). `MCP_PAYER_*` removed from code and .env.example: our own demo buyer is just `BUYER_*` in examples/.env (in TEAM_ACCOUNT_IDS). Frontend done (15 web tests; Turbopack loader for shared `.js` imports). CORS added. **Outside input:** oracle7 service is gone (Railway 'Application not found' on every path; account 0.0.11716440 alive, last paid 05:53 UTC), so fallback **Vouch** (usevouch.fly.dev, payTo 0.0.11726403, 0.003 Circle USDC, live: 28 recent payments from 8 payers). oracle7 (oracle7.lien.eth) and Vouch (vouch.eth) are other projects, **not team-controlled**. `scripts/buy-vouch-once.ts` dry run matches the offer; **blocked: operator 0.0.11735699 holds 0 Circle USDC** (and test buyer 0.0.11736830 too).
- Sun 6 Dec (Viraz confirmed): **oracle7 (0.0.11716440) and Vouch (0.0.11726403) are not team-controlled.** Both were discovered on 5 Dec as payment recipients in the **Blocky402 Bazaar** (public x402 directory), first recorded here in b914790. Books shows the source on each input_expense row. Purchase status: oracle7's service still 404 (re-checked), so the input is bought from Vouch once the operator holds Circle USDC (currently 0).

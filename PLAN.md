# Sentinel — build plan (Nazeeh's part)

Deadline: **Sun 6 Dec 2026, 10:30 PM IST**. Our target: built + recorded by **Sun 8:00 PM IST**.
Started: Sat 5 Dec, ~7 PM IST. Network for everything: **Hedera testnet**, **ENS on Sepolia**.

Status key: `todo` · `doing` · `blocked` · `done` (done = acceptance checks passed + committed)

| # | Step | Target (IST) | Status | Acceptance checks |
|---|------|--------------|--------|-------------------|
| 1a | Monorepo scaffold (apps/web, apps/api, packages/shared), strict TS, lint, typecheck | Sat 8 PM | done | install, lint, typecheck, test, web build all exit 0; no .env committed |
| 1b | Draft shared schemas (DRAFT, verbatim from brief) | Sat 8 PM | done | files match brief Appendix A; Nazeeh OK'd with decisions below |
| 1c | packages/shared zod mirrors + reportHash (JCS) + vitest suite | Sat 8 PM | done | fixtures validate (zod + ajv); symbol ID, decimal amount, swap_result w/o receivedOut, decision w/o verdict rejected; HCS events ≤ 1024 B |
| 1d | Freeze schemas at 0.1.0 with agreed decisions (verdict mapping, txId cap, HBAR note) | Sat 8 PM | doing | mapping + txId tests pass in zod and ajv; fixture hash recomputed; no `-draft` left |
| 2 | x402 endpoint (`POST /v1/check`) with mocked check | Sat 11 PM | todo | 402 challenge; paid call returns report + settlementId; repeat = same result; reused payment + different payload rejected; `?mode=sample` free and labelled |
| 3 | HCS publisher + mirror-node reader | Sun 1 AM | code done; **live check blocked on `.env`** (verify operator → associate USDC → create topic → smoke test) | one event of each type published on testnet and read back via mirror node, schema-valid |
| 4 | Integrate Viraz’s live market provider | Sun 10 AM | done on Viraz’s branch | sample and paid paths use the frozen schema; historical accept/resize/wait reports and offline x402 integration are covered |
| 5 | MCP adapter (Streamable HTTP, tool `sentinel_check` → x402 endpoint) + sample client | Sun 12 PM | todo | outside script with its own testnet account pays and receives a report through MCP |
| 6 | Frontend: Decisions + Books from HCS, then Discover | Sun 4 PM | todo | loads from mirror node only; skeleton/error/empty states; view-raw toggle; 1280px looks right |
| 7 | ENS on Sepolia: name + ENSIP-26 records; Discover resolves them | Sun 5 PM | todo | clean browser: name alone → paid check |
| 8 | Deploy, README, release tests, video script, record | Sun 8 PM | todo | live URL works from a clean browser; video 2–4 min |

Buffer: Sun 8 PM – 10:30 PM for submission form and fixes only.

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

## Step 3 decisions (Nazeeh, Sat 5 Dec ~8:30 PM)
- Operator = seller. Its key lives only in our API's `.env`. The operator is the HCS submit key, and gets associated with USDC `0.0.429274`.
- Viraz's treasury agent has its own account (listed in `TEAM_ACCOUNT_IDS`, always `team: true`). It publishes `decision` / `swap_result` through `POST /internal/events` (bearer `INTERNAL_EVENTS_SECRET`, compared in constant time). Only our x402 layer writes `service_payment` / `input_expense`.
- API host: Railway (always-on), idempotency in SQLite (better-sqlite3) on a Railway volume (`IDEMPOTENCY_DB_PATH`). Web: Vercel.
- HCS topic: _not created yet_ (waiting for `.env`).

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

# Sentinel — build plan (Nazeeh's part)

Deadline: **Sun 6 Dec 2026, 10:30 PM IST**. Our target: built + recorded by **Sun 8:00 PM IST**.
Started: Sat 5 Dec, ~7 PM IST. Network for everything: **Hedera testnet**, **ENS on Sepolia**.

Status key: `todo` · `doing` · `blocked` · `done` (done = acceptance checks passed + committed)

| # | Step | Target (IST) | Status | Acceptance checks |
|---|------|--------------|--------|-------------------|
| 1a | Monorepo scaffold (apps/web, apps/api, packages/shared), strict TS, lint, typecheck | Sat 8 PM | done | install, lint, typecheck, test, web build all exit 0; no .env committed |
| 1b | Draft shared schemas (DRAFT, verbatim from brief) | Sat 8 PM | **waiting for Nazeeh's OK** | files match brief Appendix A |
| 1c | packages/shared zod mirrors + reportHash (JCS) + vitest suite | Sat 8 PM | done | fixtures validate (zod + ajv); symbol ID, decimal amount, swap_result w/o receivedOut, decision w/o verdict rejected; HCS events ≤ 1024 B |
| 2 | x402 endpoint (`POST /v1/check`) with mocked check | Sat 11 PM | todo | 402 challenge; paid call returns report + settlementId; repeat = same result; reused payment + different payload rejected; `?mode=sample` free and labelled |
| 3 | HCS publisher + mirror-node reader | Sun 1 AM | todo | one event of each type published on testnet and read back via mirror node, schema-valid |
| 4 | Swap mock for Viraz's check (stub interface until handover) | Sun 10 AM | todo | contract test: Viraz's output validates against check-report schema |
| 5 | MCP adapter (Streamable HTTP, tool `sentinel_check` → x402 endpoint) + sample client | Sun 12 PM | todo | outside script with its own testnet account pays and receives a report through MCP |
| 6 | Frontend: Decisions + Books from HCS, then Discover | Sun 4 PM | todo | loads from mirror node only; skeleton/error/empty states; view-raw toggle; 1280px looks right |
| 7 | ENS on Sepolia: name + ENSIP-26 records; Discover resolves them | Sun 5 PM | todo | clean browser: name alone → paid check |
| 8 | Deploy, README, release tests, video script, record | Sun 8 PM | todo | live URL works from a clean browser; video 2–4 min |

Buffer: Sun 8 PM – 10:30 PM for submission form and fixes only.

## Cut list (in order, if we slip)
1. Mobile layout. 2. "View raw" polish. 3. Multiple oracle feeds (HBAR/USD only). 4. Books "trading P&L" chart (keep table). Never cut: refusal + executed swap on HashScan, non-team sale, ENS → paid check.

## Blocked / risks (tell Nazeeh early)
- **Testnet pool for the swap (Viraz).** Brief notes WHBAR 0.0.15058 ↔ Circle USDC 0.0.429274 had no direct pool on testnet; 0.0.5449 is a different test token. x402 payments will use Circle USDC 0.0.429274 (Circle faucet supports Hedera testnet). Need Viraz to confirm which pool the swap uses before step 4 — the report must name the real token IDs.
- **Non-team buyer (Most Profitable).** Need a real outside person/agent to pay by Sun afternoon. Action: line someone up tonight; the sample client (step 5) is what we send them.
- **Paid outside input (Most Profitable).** Candidate: a third-party x402 endpoint on Hedera testnet (e.g. the public hbar402 HBAR spot endpoint) — verify it is live in step 3 before relying on it.
- **Idempotency storage on serverless.** In-memory works locally; Vercel needs a store (Upstash Redis) or we host apps/api on a long-running box. Decide in step 2.
- **Facilitator.** `https://x402.org/facilitator` supports `hedera:testnet` only — fine, we're testnet.
- **Sepolia ETH** needed for ENS registration + text records (step 7).

## Open questions on the shared schemas (need Nazeeh + Viraz)
1. Native HBAR as `0.0.0` in `tokenIn/tokenOut` (pool leg is WHBAR) — or put WHBAR's ID there?
2. Amounts as integer strings in smallest units + `decimals` per token — OK for Viraz's code?
3. `reportHash` = sha256 of RFC 8785 canonical JSON without `reportHash`. Who computes it — Viraz's check or my x402 layer? (Proposal: my layer, so it is always consistent.)
4. `direction` enum `HBAR_TO_USDC | USDC_TO_HBAR` as a label only — fine?
5. Verdict mapping: `accept` → `OK`; `resize` → `PRICE_IMPACT_EXCEEDED | SLIPPAGE_EXCEEDED | INSUFFICIENT_LIQUIDITY` + `largestPassingSize`; `wait` → everything else. Enforce in schema, or leave as convention?
6. Schema gap: `txId` pattern has no digit limit, so a schema-valid event can exceed 1024 B (`serializeHcsEvent` still throws). Cap it, e.g. `^0\.0\.[0-9]{1,10}@[0-9]{1,12}\.[0-9]{1,9}$`?
7. Added beyond the minimum: `mode` (paid/sample), `minOutput`, `poolPrice`, `generatedAt`, `schemaVersion`; on HCS events `verdict`, `action`, `settlementId`, `expectedOut`, `receivedOut`, `feeTinybars`. Keep or trim?

## Log
- Sat 5 Dec ~7 PM: brief read, plan written, scaffold delegated, schemas drafted + validated against example fixtures (`shared/examples/`, clearly labelled EXAMPLE).
- Sat 5 Dec ~7:30 PM: step 1a passed review (lint, typecheck, test, web build all exit 0). Inter is self-hosted via @fontsource-variable/inter, so the build needs no network access. TypeScript is pinned to ~6.0 because typescript-eslint and eslint-config-next don't support 7 yet.
- Sat 5 Dec ~7:15 PM: session resumed. Re-ran step 1a checks (all exit 0). Found step 1 missing the zod mirrors / reportHash / schema tests from the brief → step 1c (`prompts/01c-shared-zod.md`) delegated.
- Sat 5 Dec ~7:25 PM: step 1c passed review — re-ran lint, typecheck, test (shared 41/41, api 1/1), web build: all exit 0. Example fixture reportHash matches computed JCS hash. Note: `@sentinel/shared` index pulls in `node:crypto`; web may need a browser-safe entry later.

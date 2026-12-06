# Handover for Viraz: swap leg, testnet policy, and how to publish events

> **Superseded in part (Sun 6 Dec afternoon).** Sections 1–4 below describe the 0.0.5449 plan,
> which was dropped. Current rules: Circle USDC `0.0.429274` for payment, check and swap on
> testnet; policy `v1-direct-1-testnet` with a 1000 bps oracle-deviation ceiling (mainnet
> `v1-direct-1`, 150 bps); constants in `@sentinel/shared` `policy.ts`. Sections 5–6 (output
> contract, `/internal/events`) still apply.

Last updated Sun 6 Dec 2026, ~12:45 IST. Every ID and quote below was read live from the Hedera
testnet mirror node, and nothing below was guessed.

## 1. Token IDs (pin these; never pick a token by its symbol)

| Purpose | Testnet | Mainnet |
|---|---|---|
| x402 payment asset (sales, `service_payment`, `input_expense`) | `PAYMENT_USDC_TOKEN_ID` = **`0.0.5449`** (same token as the swap leg, 6 dp) | `0.0.456858` |
| Swap leg (quotes, check report `tokenIn`/`tokenOut`, `swap_result`) | `SWAP_USDC_TOKEN_ID` = **`0.0.5449`** (SaucerSwap test USDC, 6 dp) | `0.0.456858` |
| Wrapped HBAR (pool leg) | `WHBAR_TOKEN_ID` = **`0.0.15058`** (8 dp) | n/a for this doc |
| Native HBAR in `tokenIn`/`tokenOut` | `0.0.0` (8 dp, tinybars) | `0.0.0` |

Why `0.0.5449` for both on testnet: Circle USDC `0.0.429274` has no usable SaucerSwap testnet
pool, and Circle's testnet faucet didn't deliver for us (changed Sun 6 Dec ~2:30 PM IST). The
books label the token **"SaucerSwap test USDC (0.0.5449)"**. Because payment and swap share a
token on testnet, **revenue is decided by event type**: only `service_payment` is revenue. Your
`swap_result` amounts are trading P&L and never revenue.

## 2. SaucerSwap V1 contracts (testnet)

| | Hedera ID | EVM address |
|---|---|---|
| Factory | `0.0.9959` | `0x00000000000000000000000000000000000026e7` |
| Router | `0.0.19264` | `0x0000000000000000000000000000000000004b40` |
| Pool WHBAR / 0.0.5449 | `0.0.2661044` | `0x87664e55d9606657f049139ff654390a72657667` |

Verified live on Sun 6 Dec around 07:00 UTC, through the mirror node `POST /api/v1/contracts/call`
(read-only):
- `factory.getPair(WHBAR, 0.0.5449)` → `0x87664e55…7667`, which is `0.0.2661044`.
- In the pair, `token0` = `0.0.5449` and `token1` = `0.0.15058`. Watch the order when you read
  reserves.
- `getReserves()` → 316,886.03 USDC(5449) / 131,067.06 WHBAR. The last trade was 07:00 UTC, so the
  pool is active.
- `router.getAmountsOut(1e8, [WHBAR, 0.0.5449])` → `[100000000, 2410468]`, i.e.
  1 HBAR → 2.410468 USDC(5449).

## 3. Testnet policy rule (option (a), agreed by Nazeeh)

- `policyVersion` is **`p0.1-testnet`** on testnet and **`p0.1`** on mainnet. The constants are in
  `@sentinel/shared` (`POLICY_VERSION`, `oracleDeviationGates()`, `TESTNET_DEVIATION_NOTE`).
- The test pool prices HBAR at about **$2.41**, roughly **54× the market price** (about $0.0445
  today). So on `p0.1-testnet`:
  - **Still compute** `oracleDeviationBps` against Chainlink HBAR/USD, and put it in the report.
  - **Do not use it for the verdict.** Add this reason text when it would otherwise have tripped:
    `testnet pool is ~54x off market price; deviation is shown but not used for the verdict on testnet`.
  - **These still gate:** price impact, slippage, liquidity, and source freshness (oracle and pool
    staleness).
- On `p0.1` (mainnet), the deviation gates as designed (`ORACLE_DEVIATION` → `wait`).
- The verdict mapping is enforced by the schema, so a report that breaks it is rejected (HTTP 502)
  and never sold:
  - `accept` ⇒ `OK`.
  - `resize` ⇒ `PRICE_IMPACT_EXCEEDED | SLIPPAGE_EXCEEDED | INSUFFICIENT_LIQUIDITY`, with
    `largestPassingSize` set.
  - `wait` ⇒ `ORACLE_STALE | POOL_STALE | ORACLE_DEVIATION | QUOTE_FAILED | KILL_SWITCH`.

## 4. Price impact definition and suggested demo limits

**Definition (please use this one):** price impact **excludes the 0.3% LP fee**. Measure it
against a small reference quote, which already includes the fee, so the fee cancels:

```
impactBps = (1 - (out(size)/size) / (out(ref)/ref)) * 10_000     ref = 1 HBAR via router.getAmountsOut
```

Live router quotes, Sun 6 Dec 07:07 UTC, HBAR → 0.0.5449:

| HBAR in | USDC(5449) out | Impact (fee excluded) | All-in vs mid (incl. 0.3% fee) | Verdict at `maxPriceImpactBps = 50` |
|---:|---:|---:|---:|---|
| 300 | 721.50 | 22.7 bps | 52.7 bps | accept |
| 500 | 1,200.68 | 37.8 bps | 67.8 bps | **accept** (demo size) |
| 650 | 1,559.11 | 49.1 bps | 79.1 bps | accept (just under the limit) |
| 800 | 1,916.73 | 60.4 bps | 90.3 bps | resize |
| 1000 | 2,392.29 | 75.4 bps | 105.3 bps | **resize** (`PRICE_IMPACT_EXCEEDED`), `largestPassingSize` = 650 HBAR |

**Suggested demo limits:** `maxPriceImpactBps: 50`, `maxSlippageBps: 50`, and `maxSourceAgeSeconds`
per your feeds. Story: 1000 HBAR → refuse and resize, then 500 HBAR → accept and swap.

Caveats:
- Other people trade this pool, and the reserves move. Re-run the quotes just before recording and
  adjust the sizes if needed.
- If you measure impact including the fee, the same split needs a limit of about 80 bps.

## 5. Your check's output contract

- Return a **`CheckReportWithoutHash`** (zod in `@sentinel/shared`): the 0.1.0 check report minus
  `reportHash`. Our x402 layer validates it, adds `reportHash` (sha256 of the RFC 8785 canonical
  JSON), and sells it.
- Amounts are integer strings in smallest units, plus `decimals` per token. HBAR is `0.0.0` in
  `tokenIn`/`tokenOut`; the pool leg is WHBAR inside the quote (`poolId`).
- For HBAR_TO_USDC on testnet: `tokenOut` = `{ id: "0.0.5449", decimals: 6 }`.
- Interface in our API: `CheckService.check(req & { requestId, mode }) → Promise<CheckReportWithoutHash>`
  (`apps/api/src/check/service.ts`). A function or an internal HTTP service are both fine.

## 6. Publishing your events: `POST /internal/events`

Your treasury agent has its own account (listed in our `TEAM_ACCOUNT_IDS`) and **never holds our
operator key**. It publishes to our HCS audit topic **`0.0.11749094`** through our API:

```
POST {SENTINEL_API}/internal/events
Authorization: Bearer <INTERNAL_EVENTS_SECRET>     (Nazeeh shares it privately)
Content-Type: application/json
Body: one HCS event (schema `shared/hcs-event.schema.json`, v "0.1.0"), max 4096 bytes
```

Rules (the server enforces them):
- Allowed `type`: **`decision`** and **`swap_result`** only. `service_payment` and `input_expense`
  return **403**, because only our x402 layer writes revenue and expenses.
- `network` must match the server (`hedera:testnet`), otherwise **422**.
- If `counterparty.id` is a team account, `counterparty.team` must be `true`, otherwise **422**.
  Your agent's own events should always carry `team: true`.
- The event must be schema-valid, otherwise **400** with field errors. It must serialize to 1024
  bytes or less.
- A missing or wrong token returns **401**. If the server has no secret configured: **503**.
- Success: **201** `{ topicId, sequenceNumber, txId }`. If the HCS publish fails: **502**.

Event specifics:
- `decision` must have `verdict` and `action` (`swap` | `refuse`; `none` is for outside buyers).
  Use the same `requestId` and `reportHash` as the check report.
- `swap_result` must have `txId` (your swap's Hedera tx ID, `0.0.x@s.n`), `expectedOut` and
  `receivedOut`. These are in **`0.0.5449` units on testnet**, and `receivedOut` should be read back
  from the mirror node. `amount` is the amountIn you spent (`asset` `0.0.0` for HBAR). `feeTinybars`
  is optional. These never count as revenue.
- `policyVersion`: `p0.1-testnet`.

Minimal `decision` example (EXAMPLE values):

```json
{
  "v": "0.1.0", "type": "decision", "requestId": "agent-run-0001", "network": "hedera:testnet",
  "time": "2026-12-06T08:00:00Z",
  "amount": { "raw": "100000000000", "asset": "0.0.0", "decimals": 8 },
  "counterparty": { "id": "<your agent account 0.0.x>", "team": true },
  "policyVersion": "p0.1-testnet", "reasonCode": "PRICE_IMPACT_EXCEEDED",
  "reportHash": "sha256:<from the report>", "verdict": "resize", "action": "refuse"
}
```

## 7. Still open with you

- Confirm or adjust: native HBAR as `0.0.0`; integer-string amounts plus `decimals`; keeping the
  extra report and event fields.
- Proposed schema 0.2.0: an optional `reference` field (oracle7 Coinbase 1-minute price), for
  display only. Needs your OK. It won't change verdicts.

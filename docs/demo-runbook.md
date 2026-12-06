# Treasury demo runbook (testnet)

Two takes on one fresh trader account:

1. **Refusal.** The trader holds zero Circle USDC (`0.0.429274`), so it cannot pay for a check. The
   worker refuses with `CHECK_BUDGET`, publishes a `decision` event to HCS and makes no trade.
2. **Swap.** After funding at faucet.circle.com, the first paid check says `resize` (50 HBAR is
   too big for the thin pool), the model picks the passing size, the second paid check says
   `accept` at 25 HBAR, and the swap executes.

All commands run from the repo root. Only `treasury run`, `treasury recover` and
`demo:associate --yes` write to the network. `demo:preflight` is read-only.

## 0. One-time setup

1. Create a **new** testnet account at portal.hedera.com (ECDSA). It needs about **600 HBAR or
   more** (see "Sizing" below for why). Note its account ID and private key.
2. Configure the trader:

   ```sh
   cp apps/api/.env.trader.example apps/api/.env.trader   # git-ignored
   ```

   Fill in `TRADER_ACCOUNT_ID`, `TRADER_KEY`, `CHECK_SERVICE_URL`, `SELLER_ACCOUNT_ID` (the API's),
   `INTERNAL_EVENTS_SECRET` (the API's, at least 32 characters) and the model settings. Keep the
   demo caps from the example. Give every trader account its **own fresh `TRADER_DB_PATH`**
   (e.g. `data/trader-<account>.sqlite`) so the rolling 24-hour budget starts clean. To keep the
   file elsewhere, set `TRADER_ENV_FILE=/path/to/file`. Variables already set in the shell win.

3. Configure and start the API with `SELLER_ACCOUNT_ID`, `INTERNAL_EVENTS_SECRET`, `HCS_TOPIC_ID`
   (`0.0.11749094`), the operator ID and key (for HCS publishing) and the trader in
   `TEAM_ACCOUNT_IDS`. Its startup log must show `HCS audit log: topic 0.0.11749094` and
   `POST /internal/events: enabled`. (Preflight cannot see whether HCS publishing is on, or read
   the team list.)

   ```sh
   pnpm dev:api
   pnpm dev:web          # Decisions panel
   ```

4. Model. `treasury run` needs an OpenAI-compatible chat-completions endpoint that honours
   `response_format: { type: "json_object" }`. No such endpoint exists on this Mac today (no
   Ollama, LM Studio or local weights; `llama-server` is installed but has no model). Provide one:
   - hosted: `TRADER_MODEL_URL=https://api.openai.com/v1/chat/completions`,
     `TRADER_MODEL=gpt-4o-mini`, `TRADER_MODEL_KEY=<key>`; or
   - local: `brew install ollama && ollama serve & ollama pull qwen2.5:7b-instruct`, then
     `TRADER_MODEL_URL=http://localhost:11434/v1/chat/completions`,
     `TRADER_MODEL=qwen2.5:7b-instruct`, no key.

   Rehearse it wallet-free. On the saved evidence it should pick **wait, then resize, then
   accept** (swap):

   ```sh
   pnpm --filter @sentinel/api treasury rehearse
   ```

5. Associate the trader with Circle USDC. Associating does not give it any USDC, so the refusal
   still works. The faucet transfer needs the association to arrive.

   ```sh
   pnpm demo:associate          # dry run: says whether it is needed
   pnpm demo:associate --yes    # submits one TokenAssociateTransaction (~0.05 HBAR), prints HashScan
   ```

## 1. Preflight (refusal)

```sh
pnpm demo:preflight              # both: refusal now + swap after a projected 20 USDC funding
pnpm demo:preflight --for refusal
```

Exit code 0 means the requested target is GO. It prints a table and then `REFUSAL: GO|NO-GO` and
`SWAP: GO|NO-GO`, with a reason for each NO-GO. `--funding-usdc N` changes the projection used by
`both`.

## 2. Refusal take

```sh
pnpm --filter @sentinel/api treasury run demo-refusal-01
pnpm --filter @sentinel/api treasury status demo-refusal-01
```

Expected result: `"status": "refused", "reason": "CHECK_BUDGET"`. Nothing is paid and nothing is
traded. `status` lists the HCS receipt (`hcs[].sequence`, `topic` and `receipt` HashScan links).

## 3. Fund

Go to https://faucet.circle.com, choose **Hedera testnet**, and paste `TRADER_ACCOUNT_ID`. Wait
until the mirror shows the balance (preflight's `USDC 0.0.429274` row).

## 4. Preflight (swap)

```sh
pnpm demo:preflight --for swap
```

GO requires `check 1 (planned)` to say **resize** and `check 2 (passing)` to say **accept**. The
pool moves, so run this right before the take.

## 5. Swap take

```sh
pnpm --filter @sentinel/api treasury run demo-swap-01
pnpm --filter @sentinel/api treasury status demo-swap-01
```

Expected flow: the mark check passes. A paid check at 50 HBAR returns `resize`
(PRICE_IMPACT_EXCEEDED, about 165 bps) and a `decision` event is queued. The model picks
`resize` with amount `2500000000`. A paid check at 25 HBAR returns `accept` (about 82 bps). A
fresh sample check runs, then the swap is signed and submitted, and `swap_result` is published.
Final status: `filled`. The run polls receipts for up to 4 minutes. Reuse the same intent ID to
resume.

## Where to look

- **Swap**: `treasury status` → `swapUrl` (HashScan transaction).
- **Check payments**: `treasury status` → `checks[].settlement` (transaction IDs).
- **HCS events**: `treasury status` → `hcs[]` (sequence, topic link, receipt link), and the topic
  https://hashscan.io/testnet/topic/0.0.11749094.
- **Web app**: the Decisions panel (`pnpm dev:web`) reads the same topic from the mirror.
- **Trader account**: https://hashscan.io/testnet/account/<TRADER_ACCOUNT_ID>.

## Sizing (live sample checks, read-only)

Measured 2026-12-06 10:01:06–10:01:40 UTC, blocks 44000048–44000062. HBAR/USD 0.04920727,
USDC/USD 0.99991594, pool price 0.049079 USDC/HBAR, oracle deviation 27 bps (testnet ceiling
1000). Ceilings: impact ≤ 100 bps, input ≤ 1% of the input reserve. The HBAR reserve is between
2,900 and 3,000 HBAR, so 30 HBAR is over the depth limit.

| Requested | Sizes tested (HBAR) | Impact (bps) | Verdict | largestPassingSize | Dev. | Block |
| --- | --- | --- | --- | --- | --- | --- |
| 5 HBAR | 1, 2.5, 5 | 14 | accept (OK) | 5 HBAR | 27 | 44000048 |
| 10 HBAR | 1, 5, 10 | 31 | accept (OK) | 10 HBAR | 27 | 44000050 |
| 25 HBAR | 1, 2.5, 12.5, 25 | 82 | accept (OK) | 25 HBAR | 27 | 44000052 |
| 29 HBAR | 1, 2.9, 14.5, 29 | 95 | accept (OK) | 29 HBAR | 27 | 44000054 |
| 30 HBAR | 1, 3, 15, 30 | 98 | resize (INSUFFICIENT_LIQUIDITY, depth) | 15 HBAR | 27 | 44000057 |
| 40 HBAR | 1, 4, 20, 40 | 132 | resize (PRICE_IMPACT_EXCEEDED) | 20 HBAR | 27 | 44000058 |
| **50 HBAR** | 1, 5, 25, 50 | 165 | **resize** (PRICE_IMPACT_EXCEEDED) | **25 HBAR** | 27 | 44000061 |
| 60 HBAR | 1, 6, 30, 60 | 198 | resize (PRICE_IMPACT_EXCEEDED) | 6 HBAR (30 fails depth) | 27 | 44000062 |

**Re-measured 2026-12-06 11:42:48 UTC (blocks 44002958–44002963):** the pool had moved to
0.035121 USDC/HBAR, which is **2826 bps** from the oracle and over the 1000 bps testnet ceiling.
Every size now returns `wait (ORACLE_DEVIATION)`. Impact ignoring that: 10 HBAR 26 bps, 25 HBAR
69 bps, 50 HBAR 140 bps. So 50 HBAR would still resize to 25 HBAR, and 25 HBAR would accept,
**once the pool is back within 1000 bps** (pool price ≥ ~0.0443 USDC/HBAR at HBAR/USD 0.0489).
Until then the **refusal take still works**: it reads only the feeds, not the mark verdict. The
**swap take is NO-GO**, and preflight says so (`first check ... would say wait
(ORACLE_DEVIATION)`). Someone has to trade USDC into the pool to bring it back, or you wait.

**Chosen:** `TRADER_HBAR_PER_TRADE=5000000000` (50 HBAR). The first check resizes to 25 HBAR, and
25 HBAR accepts at 82 bps (18 bps of headroom).

The first requested size comes from `propose()`: min(gap to the 50% USDC target in HBAR, tradable
HBAR, `TRADER_HBAR_PER_TRADE`, `TRADER_HBAR_PER_DAY` − spent − fee). For it to equal 50 HBAR,
the gap must be at least 50 HBAR: tradable HBAR ≥ 100 + funded USDC ÷ HBAR price. With 20 USDC
that is about 507 HBAR tradable, plus the 10 HBAR reserve and 3 HBAR fee. Hence **about 600 HBAR
or more**. If the gap falls between 25 and 29 HBAR the first check accepts and there is no
resize; preflight catches this case.

Other caps: `TRADER_CHECK_MAX_USDC=10000` (the API's 0.01 USDC price),
`TRADER_HBAR_PER_DAY=10000000000` (100 HBAR ≥ 50 + fee), `TRADER_USDC_PER_DAY=1000000`,
`TRADER_HBAR_RESERVE=1000000000` (10 HBAR) and `TRADER_MAX_FEE=300000000` (3 HBAR; gas was 184
tinybar/gas, so this covers about 1.6M gas against the worker's 1M gas cap).

Feed note: the testnet USDC/USD feed was 55,287 s old at 09:58 UTC with an 86,400 s heartbeat.
If it reaches 24 h before Chainlink updates it, every run refuses `ORACLE_STALE`. Preflight shows
each feed's age.

## If preflight says NO-GO

| Reason | Fix |
| --- | --- |
| `set X, Y in apps/api/.env.trader` | Copy `.env.trader.example` and fill the listed keys. |
| `model: provide an OpenAI-compatible ...` / `model endpoint: ...` | Set `TRADER_MODEL_URL`/`TRADER_MODEL` (and key) as in step 0.4. Start the local server. A 401 means `TRADER_MODEL_KEY` is wrong. |
| `fix ... is not a 0.0.N account ID` / `TRADER_KEY ... could not be parsed` | Fix the value (raw ECDSA hex or DER hex). |
| `CHECK_SERVICE_URL: Use HTTPS or loopback HTTP` | Use `https://…` or `http://localhost:<port>`. |
| `trader account lookup failed` / `does not exist` | Check the ID and the network (testnet). |
| `TRADER_KEY does not match the account's key` | Use the key that belongs to `TRADER_ACCOUNT_ID`. |
| `journal unusable (State belongs to another trader)` | Set a fresh `TRADER_DB_PATH` for this account. |
| `unresolved run X: run ... treasury recover` | `pnpm --filter @sentinel/api treasury recover`, then `treasury status X`. |
| `kill switch is on: remove <path>` | `rm <path>` (only once you mean to trade). |
| `... feed is stale` | Wait for the Chainlink update. Nothing can trade until then. |
| `live market read failed` | RPC trouble: retry, or set `HEDERA_TESTNET_RPC_URL`. |
| `API health failed` | Start the API (`pnpm dev:api`) or fix `CHECK_SERVICE_URL`. |
| `/internal/events is disabled` | Set `INTERNAL_EVENTS_SECRET` (≥ 32 chars) on the API and restart it. |
| `INTERNAL_EVENTS_SECRET differs from the API's` | Copy the API's value into `.env.trader`. |
| `HCS topic not reachable` / `deleted` | Check `HCS_TOPIC_ID` and the mirror. |
| `trader holds N USDC ... use a fresh account` (refusal) | The refusal needs < 0.01 USDC: use a new account or record the refusal first. |
| `no rebalance proposed (... NO_REBALANCE ...)` | Add HBAR (above reserve + fee) or check `TRADER_HBAR_PER_DAY`. |
| `trader is not associated` | `pnpm demo:associate --yes`. |
| `USDC balance ... below 3 checks` | Fund at faucet.circle.com (Hedera testnet). |
| `TRADER_USDC_PER_DAY leaves room for fewer than 3 checks` / `TRADER_HBAR_PER_DAY is below ...` | Raise the cap or use a fresh `TRADER_DB_PATH`. |
| `proposal is USDC_TO_HBAR` | Too much USDC relative to HBAR: add HBAR. |
| `first check ... would say accept ..., not resize` | Raise `TRADER_HBAR_PER_TRADE`, or add HBAR so the gap reaches the cap (see Sizing). |
| `first check ... would say wait` | The market refuses every size (deviation or staleness): wait. |
| `second check ... not accept` | The pool moved: re-run preflight and re-pick the cap from a fresh sizing run (`pnpm --filter @sentinel/api market:check --amount-in <tinybars>`). |
| `HBAR ... below reserve + fee + swap` | Add HBAR at portal.hedera.com. |
| `402 payTo is ...` / `asset is ...` / `price exceeds ...` | Align `SELLER_ACCOUNT_ID`, the API's `PAYMENT_USDC_TOKEN_ID` (`0.0.429274`), or `TRADER_CHECK_MAX_USDC`. |
| `402 resource URL differs` | Use the same origin the API sees (no proxy rewriting). |

## Kill switch and recovery

- **Stop:** `touch <TRADER_STOP_FILE>` (default: `TRADER_DB_PATH` + `.stop`, relative to
  `apps/api`, e.g. `apps/api/data/trader-demo-1.sqlite.stop`). New payments and trades are
  blocked. Receipt recovery and HCS delivery continue. Remove the file to resume.
- **Pending run** (the process was interrupted, or the status is `pending`/`allowance_pending`):
  `pnpm --filter @sentinel/api treasury recover`, then `treasury status <id>`. The worker never
  submits a new swap while one is unresolved. Re-running the same intent ID resumes it.

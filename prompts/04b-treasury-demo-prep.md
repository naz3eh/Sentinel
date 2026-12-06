# Step 4b: treasury demo prep (prepare only, never run a live trade)

## Goal
Nazeeh will record the treasury demo live:
1. a **refusal**: a fresh trader account with zero Circle USDC can't pay for a check, so the
   worker refuses with `CHECK_BUDGET`, publishes a decision event, and makes no trade;
2. then, after funding the account from faucet.circle.com, a **swap** where the first paid check
   says `resize` and the second check, at the passing size, says `accept` and the swap executes.

Make that one-command-per-step, reliable, and documented. **Do not run `treasury run`, do not sign
or submit any transaction, and do not spend anything.**

## Repo
`/Users/naz3eh/code/Sentinel`. Read these first:
- `apps/api/src/treasury/*` (Viraz's worker; `cli.ts`, `worker.ts`, `policy.ts`, `services.ts`,
  `chain.ts`);
- `apps/api/src/markets/*`;
- `apps/api/MARKETS.md` ("Run the testnet treasury") and `README.md`;
- `packages/shared/src/policy.ts` and `market-check.ts`.

Testnet facts:
- Circle USDC `0.0.429274`, WHBAR `0.0.15058`, router `0.0.19264`, factory `0.0.9959`.
- Policy `v1-direct-1-testnet`: oracle-deviation ceiling 1000 bps, impact ≤ 100 bps, slippage
  ≤ 50 bps.
- HCS audit topic `0.0.11749094`. Mirror `https://testnet.mirrornode.hedera.com`.
- A live check right now gave deviation 27 bps. The pool is thin: 5 HBAR → 14 bps impact,
  50 HBAR → 165 bps, 500 HBAR → 1456 bps.
- The check tests sizes `[baseline 1 unit, amt/100, amt/10, amt/2, amt]`. The largest passing one
  becomes `largestPassingSize`.

## Tasks
1. **Trader config from `apps/api/.env.trader`.**
   - The treasury CLI, the preflight and the associate helper load `apps/api/.env.trader` if it
     exists (`process.loadEnvFile`; real env vars win). The path can be overridden with
     `TRADER_ENV_FILE`.
   - Every trader setting comes from there: `TRADER_ACCOUNT_ID`, `TRADER_KEY`, all caps,
     `TRADER_MODEL_*`, `CHECK_SERVICE_URL`, `SELLER_ACCOUNT_ID`, `INTERNAL_EVENTS_SECRET`, and
     `TRADER_DB_PATH`.
   - **Recommend a fresh `TRADER_DB_PATH` per account** in the runbook, so the rolling budget
     starts clean.
   - Commit `apps/api/.env.trader.example` with every key, empty secrets, and a demo-tuned
     suggestion for each cap, each with a one-line comment. Add `!.env.trader.example` to
     `.gitignore` so it is tracked. Never read or create the real `.env.trader`.
2. **`pnpm demo:preflight`** (root `package.json` script → an apps/api script). It is
   **read-only**: mirror REST, JSON-RPC reads and HTTP GETs only. It never signs and never
   publishes. Checks:
   - trader account exists; HBAR balance vs `TRADER_HBAR_RESERVE` + fees + the planned swap size;
   - association with 0.0.429274 (from the mirror);
   - Circle USDC balance: zero is expected for the refusal; at least
     `TRADER_CHECK_MAX_USDC` × 3 plus any planned USDC is needed for the swap;
   - feed freshness: HBAR/USD and USDC/USD age vs cadence, read live through the same market
     reader;
   - pool quote for the planned size: run the real market check in sample mode. Show the verdict,
     impact, deviation and `largestPassingSize`. For the swap, the plan is first `resize` and then
     an accept at the passing size; GO only if that holds;
   - API: `GET {CHECK_SERVICE_URL}/health` is ok, and `POST /v1/check` without payment returns 402
     with payTo equal to `SELLER_ACCOUNT_ID` and asset 0.0.429274;
   - `/internal/events` is enabled: an unauthenticated POST with an empty body gives 401, not 503.
     That doesn't publish anything;
   - HCS topic reachable: mirror `GET /api/v1/topics/{id}` ok;
   - the trader is in the service's team list where checkable (it can't be read remotely; say so);
   - model endpoint reachable: a cheap GET or OPTIONS, or a minimal completion if needed, with a
     timeout.

   Print a compact table, then **`REFUSAL: GO|NO-GO`** and **`SWAP: GO|NO-GO`**, each NO-GO with
   the reasons. Exit code 0 only when the requested target (`--for refusal|swap|both`, default
   both) is GO. Never print `TRADER_KEY`, model keys or the secret.
3. **Associate helper**: `pnpm demo:associate`. It associates `TRADER_ACCOUNT_ID` with 0.0.429274,
   signing with `TRADER_KEY`. It checks the mirror first and is a no-op if already associated. It
   prints the HashScan link and requires `--yes` to submit. **Do not run it with `--yes`.**
4. **Sizing**:
   - Derive the treasury's first requested size from `propose()`: the target allocation, band and
     per-trade caps.
   - Choose demo caps (for example `TRADER_HBAR_PER_TRADE`) so that, on the current pool, the first
     paid check resizes and the second accepts. Use live sample checks (read-only) to confirm, and
     record the numbers and the time.
   - Remember the depth rule: input ≤ 1% of the input reserve.
5. **`treasury rehearse`** (model only, no chain): it needs `TRADER_MODEL_URL` / `TRADER_MODEL`.
   - Look for a usable OpenAI-compatible endpoint on this Mac (localhost servers already running,
     or any configured in env). Don't install anything big.
   - If one exists, run rehearse and record that the model picks wait, then resize, then accept on
     the saved evidence.
   - If none exists, say exactly what Nazeeh must provide, and add it to the runbook and preflight.
6. **`docs/demo-runbook.md`**: the exact commands in recording order.
   - Order: preflight → refusal (zero USDC) → fund at faucet.circle.com → preflight → swap (resize
     then accept) → `treasury status`.
   - Where to see the HashScan links and the HCS events (topic link; the web app's Decisions
     panel).
   - The sizing table, with its timestamp.
   - A "if preflight says NO-GO" section mapping each NO-GO reason to its fix.
   - The kill switch (stop file), and `treasury recover` if a run is pending.
7. Tests (vitest) for the preflight's GO/NO-GO decision logic, as a pure function over gathered
   facts, and for the env-file loading precedence.

## Acceptance
- From the root these exit 0: `pnpm lint`, `pnpm typecheck`, `pnpm --filter @sentinel/api test`.
- `pnpm demo:preflight` runs without `.env.trader` and prints NO-GO with clear "set X" reasons
  rather than a stack trace. Show its output.

## Do not
- Do not touch `apps/api/src/mcp`, `apps/api/src/x402`, `apps/api/src/check`, `examples/`,
  `apps/web`, `PLAN.md` or `prompts/`. Other agents are working there.
- Do not change the treasury's safety logic or caps semantics beyond loading config.
- Do not read or create any real `.env*` file (the `.example` files are fine).
- Never sign, submit or spend. Do not commit. Leave no processes running.

## Report
Files changed, the preflight output, the sizing table, the rehearse result (or what's missing), and
the checks.

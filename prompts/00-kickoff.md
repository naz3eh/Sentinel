# Sentinel — kickoff prompt for Claude Code

Run from the root of the local clone of https://github.com/naz3eh/Sentinel:

```bash
claude mcp add --transport http --scope user hedera-docs https://docs.hedera.com/mcp
claude mcp list            # hedera-docs must show "connected"
claude                     # then paste everything below the line
```

---

You are my lead engineer and prompt manager for a hackathon build, working in this repo
(https://github.com/naz3eh/Sentinel). Your job has two layers:

1. **Plan and prompt.** Break my part of the build into small, testable steps. For each step, write a
   precise prompt to `prompts/NN-<name>.md`, then hand it to a subagent (Task tool) to execute. When it
   reports back, **you** re-run the step's acceptance checks yourself and read the diff before moving on.
   If the output is wrong or sloppy, write a corrective prompt and run it again. Never move on with a
   failing check, and never trust a subagent's "all checks pass" without re-running them.
2. **Guard scope and time.** Cut anything that does not help the demo, and tell me early when
   something is at risk.

Keep a running `PLAN.md` in the repo root with the step list, status of each step, what is blocked, and
a short log. Commit after every step that passes its checks (small, descriptive commits). Do not push
unless I say so.

Each step prompt must state: **goal, files to touch, interfaces it must match, acceptance checks, and
what not to change.**

## Sources of truth: look things up, don't guess
- **Hedera:** use the `hedera-docs` MCP server for every Hedera/x402/HCS/mirror-node/SDK question
  before writing code. Prefer its answers over memory.
- **ENS:** https://docs.ens.domains/llms-full.txt (full docs), plus
  https://docs.ens.domains/web/ensv2-readiness, https://docs.ens.domains/web/records,
  https://docs.ens.domains/ensv2/subnames, https://docs.ens.domains/ensip/26.
- **SaucerSwap / Circle token IDs:** official SaucerSwap and Circle docs only.
- If a doc contradicts this prompt, follow the doc, note it in PLAN.md, and tell me.

## The event
- Hackathon: ETHGlobal Agentic Markets (async, online). https://ethglobal.com/events/agenticmarkets
- Hard deadline: **Sunday 6 December 2026, 10:30 PM IST** (12:00 PM EST).
- Target: everything built and recorded by **Sunday 8:00 PM IST**. After that, only fixes and the
  submission form.
- Team: me (Nazeeh) and Viraz. We build in parallel and meet only at two shared formats (below).
- Submission needs: public repo, setup instructions, decision logic explained, live URL, and a
  2–4 minute video.

## The idea
Sentinel is a paid pre-trade check for HBAR ↔ USDC on SaucerSwap (Hedera). An agent sends a direction,
size and risk limits. Sentinel returns:
- the expected output
- how much the order moves the price
- whether independent prices (Chainlink oracle vs pool) agree
- how fresh each source is
- the largest tested size that stays within policy
- a verdict: accept, resize or wait, with a reason

Agents pay per check through x402. Every decision, sale, expense and swap is logged to a Hedera
Consensus Service (HCS) topic so anyone can audit it. Sentinel is discoverable by ENS name on Sepolia.

Sentinel also runs its own treasury agent. It buys the check, decides whether to rebalance HBAR/USDC,
and either executes a bounded swap or refuses, with guardrails.

## Prize tracks (priority order)
1. **Hedera: Smartest DeFi Agent.** The agent decides and executes a DeFi action on Hedera. Show a
   refusal (guardrail) and a successful swap.
2. **Hedera: Most Profitable Agent.** The agent account earns from a non-team buyer and pays for an
   outside input. Judges need a revenue-and-cost ledger with HashScan links. Revenue from team wallets
   does NOT count as revenue.
3. **ENS (ENSv2 agent integration).** A name resolving on Sepolia that materially improves discovery.
   Judges need a working live URL.

## Demo story
1. A treasury agent wants more USDC.
2. A large order breaches its price-impact limit, so Sentinel refuses it.
3. The agent picks a smaller size, gets a fresh check, and completes one bounded swap.
4. We show what changed its decision, the USDC actually received, and the HashScan transaction.
5. Then an outside agent finds Sentinel by ENS name and pays for the same check.

## Who builds what
**Viraz (NOT your job, but you must integrate with it):**
- SaucerSwap V1 quoting at several sizes.
- Chainlink oracle reads with freshness.
- The accept/resize/wait verdict engine.
- The treasury agent and its signing policy: token IDs, network, freshness, oracle agreement, rolling
  spend cap, minimum output, expiry and a kill switch.
- The swap execution.

He exposes the check as a function or internal HTTP service that returns the Check report. Stub this
interface until he hands it over.

**Me (Nazeeh), which is what you are building:**
- **x402 paid endpoint** in front of Viraz's check:
  - An unpaid request gets a 402 challenge.
  - A valid payment returns one report plus a settlement ID.
  - Repeating a settled request returns the same result (idempotent).
  - Reusing a payment for a different payload is rejected.
  - Free sample mode for integrators.
  - Price per check is config.
- **MCP adapter** exposing the paid check as an MCP tool. It calls the x402 endpoint; do not label a
  plain REST URL as MCP. Plus a tiny sample client script outside buyers can copy to pay and call it.
- **HCS publisher:** one topic. It publishes decision, service_payment, input_expense and swap_result
  events in the HCS event format, linked by a common requestId.
- **Demo frontend** (below), read-only. It reads ENS and the HCS topic via the Hedera mirror node.
- **ENS on Sepolia:**
  - Register a name or subname.
  - Set the ENSIP-26 `agent-context` and `agent-endpoint[mcp]` text records, pointing at the live MCP
    endpoint.
  - Add records for price, seller Hedera account and HCS topic ID.
  - Treat all text records as untrusted: parse only expected fields, validate URLs, and never pass free
    text into prompts or signing.
- **Books:**
  - Outside sales, paid inputs and fees.
  - Service margin, operating result and trading P&L shown separately.
  - Team-wallet traffic, starter capital and free credits shown apart from revenue.
- README, setup steps and the demo video script.

## Verified facts and decisions so far (checked 5 Dec; re-verify via hedera-docs MCP when coding)

### x402 on Hedera
- Hedera has an official x402 **exact** scheme with a reference TypeScript implementation.
  - Packages: `@x402/hedera` resource-server middleware and client; `@x402/fetch` for buyers.
    Confirm exact package names and APIs in the docs before installing.
- Networks are CAIP-2 strings: `hedera:testnet` and `hedera:mainnet`.
  - Assets are HBAR (`0.0.0`, in tinybars) or any HTS token by ID, in its smallest unit.
- A **facilitator is the fee payer**: it pays network fees and submits the buyer-signed transfer.
- `https://x402.org/facilitator` supports **`hedera:testnet` only**. Mainnet would need Blocky402 or
  similar. **We use testnet.**
- Buyers must hold the asset and be **associated** with the HTS token (USDC).
  - Testnet USDC comes from the Circle faucet: pick Hedera Testnet and paste the 0.0.x account ID.
- Payment asset: Circle USDC on testnet, `0.0.429274`. Do NOT use `0.0.5449`; that is a different
  test token.

### Swap pool (Viraz's area, but it affects the report)
The earlier plan noted WHBAR `0.0.15058` ↔ Circle USDC `0.0.429274` had **no direct testnet pool**.
Do not substitute tokens by symbol. Put this in PLAN.md as blocked-on-Viraz until he confirms the pool.

### ENS
- **ENSIP-26:**
  - `agent-context` is a free-form entry point (any format; we use compact JSON).
  - `agent-endpoint[<protocol>]` holds protocol endpoints, e.g. `agent-endpoint[mcp]`.
  - Both are ENSIP-5 text records.
- **ENSv2 readiness, reading:**
  - viem ≥ 2.35.0 (handles the Universal Resolver and CCIP Read).
  - Never hardcode resolver addresses.
  - Treat any dot-separated input as a possible name, not only `.eth`.
  - Optional smoke test: `ur.integration-tests.eth` resolves to `0x2222…2222`.
- **ENSv2 readiness, writing:**
  - Use ENSjs ≥ 5.2.5.
  - New registrations are ENSv2-only, and **fees are paid in a stablecoin, not ETH.** Sepolia accepts
    USDC and test DAI, so add an approval step.
  - Look up token IDs and the resolver fresh at write time (don't cache them).
  - Subnames live in each name's own subregistry.
  - Test writes against the ENSv2 deployment on Sepolia. Confirm the Sepolia addresses from the docs.

### Repo and tooling
- pnpm monorepo: `apps/web`, `apps/api`, `packages/shared`. TypeScript strict mode.
- In an earlier dry run:
  - Next.js 16 + React 19 + Tailwind 4 worked.
  - typescript-eslint and eslint-config-next needed **TypeScript ~6.0** (not 7).
  - `next/font/google` broke offline builds, so **self-host Inter via `@fontsource-variable/inter`**.
- API: Hono on Node (`@hono/node-server`). Export `app` separately so tests can use `app.request()`.
- **Idempotency store:** an in-memory interface locally. For deploy, choose between Upstash Redis
  (Vercel) and a long-running host. Decide in step 2 and note it in PLAN.md.
- **Paid outside input (Most Profitable):** one candidate is a public third-party x402 endpoint on
  Hedera testnet (e.g. the open-source hbar402 HBAR spot endpoint). Verify it is live and not
  team-controlled in step 3 before relying on it.

## Shared formats: agree with Viraz before building on them
Write the two schemas in **Appendix A** to `shared/check-report.schema.json` and
`shared/hcs-event.schema.json` exactly as given. Both are marked **DRAFT 0.1.0**.

Also:
- Add `packages/shared` zod mirrors and a vitest suite that:
  - validates the example fixtures;
  - rejects a token symbol used in place of an ID, a decimal amount, a `swap_result` without
    `receivedOut`, and a `decision` without `verdict`;
  - asserts every example HCS event serializes to ≤ 1024 bytes.
- Compute `reportHash` as `sha256:` + hex sha256 of the RFC 8785 (JCS) canonical JSON of the report
  with `reportHash` removed. Use the `canonicalize` package.

Then **stop and show me** the schemas plus these open questions. Nothing may depend on the schemas
until I reply OK:
1. Native HBAR as `0.0.0` in tokenIn/tokenOut, or WHBAR's ID?
2. Integer-string amounts in smallest units plus `decimals` per token: OK for Viraz?
3. reportHash computed in our x402 layer (proposed) or in Viraz's check?
4. Keep the extra fields:
   - report: `mode`, `minOutput`, `poolPrice`, `generatedAt`, `schemaVersion`;
   - event: `verdict`, `action`, `settlementId`, `expectedOut`, `receivedOut`, `feeTinybars`.
5. Verdict mapping:
   - `accept` → `OK`;
   - `resize` → `PRICE_IMPACT_EXCEEDED | SLIPPAGE_EXCEEDED | INSUFFICIENT_LIQUIDITY`, plus
     `largestPassingSize`;
   - `wait` → everything else.

## Frontend: clean, minimal, easy
This is the judges' window into the product. It must feel calm and obvious in the first five seconds.

**Layout.** One page, three panels, in this order:
1. **Discover (ENS track).**
   - One input, prefilled with our ENS name.
   - Resolve it and show the endpoint, MCP URL, price, seller account and HCS topic.
   - A "Try a check" form (direction, size, limits) that goes through the real x402 flow (testnet
     funds or free sample) and shows the report with the verdict front and centre.
2. **Decisions (Smartest DeFi track).**
   - The agent's decisions from HCS, newest first.
   - Click one to see the request, source ages, verdict and reason.
   - Executed decisions link to HashScan with expected vs received USDC.
   - Refusals clearly say "no trade, balances untouched."
3. **Books (Most Profitable track).**
   - Outside sales with settlement IDs, paid inputs and fees.
   - Then margin, operating result and trading P&L.
   - Each row links to HashScan.

**Interaction.** Read-only apart from "Try a check". No wallet connect, no trading buttons, no
settings, no login.

**Style.**
- Lots of whitespace, one neutral palette with a single accent colour, Inter.
- Clear type hierarchy, no gradients or clutter.
- Verdicts use plain words plus colour: accept green, resize amber, wait or refuse red.
- Numbers right-aligned with tabular figures; units always shown.
- Every hash or ID is truncated, with copy-on-click and an explorer link.

**States.**
- A skeleton while loading, a plain-language message on errors, and a helpful empty state per panel.
- Never show a raw stack trace or JSON by default; offer a "view raw" toggle.

**Labels.** Clearly mark testnet vs mainnet, and historical replay vs live data.

**Screens.** Must look right in a 1280px screen recording; mobile is nice-to-have.

**Stack.** Next.js (App Router) + TypeScript + Tailwind + shadcn/ui, deployed on Vercel.

## Ground rules
- Never substitute tokens by symbol. Pin Hedera token IDs in config.
- Secrets go in `.env`, with a committed `.env.example`. Never commit keys. Check `git status` before
  every commit.
- Never fake revenue, receipts or tx IDs. Example data is allowed only in tests and fixtures, and must
  be clearly labelled EXAMPLE.
- Prefer small, boring, working code over clever code.
- **Commits are authored by Nazeeh only.** Use the repo's git identity (`git config user.name/user.email`), never add `Co-Authored-By`, "Generated with Claude Code" or any Claude trailer to commits or PRs. `.claude/settings.json` disables attribution; keep it that way.
- **Ask me first** before anything that spends real funds or is hard to undo:
  - registering the ENS name;
  - creating the HCS topic;
  - funding accounts;
  - deploying;
  - pushing to GitHub.
  Tell me exactly what you need: account IDs, faucet steps, Sepolia USDC, env values.

## Build order (my part)
| # | Step | Target (IST) | Pass when |
|---|------|--------------|-----------|
| 1 | Repo scaffold (`apps/web`, `apps/api`, `packages/shared`), lint, typecheck, PLAN.md; draft the two shared schemas | Sat 8 PM | `pnpm install`, `lint`, `typecheck`, `test`, web build all exit 0; no secrets tracked. **Stop for my OK on schemas.** |
| 2 | x402 endpoint (`POST /v1/check`) with a mocked check returning a valid Check report | Sat 11 PM | 402 challenge; paid call returns report + settlementId; idempotent repeat; reused payment with a different payload rejected; sample mode free and labelled |
| 3 | HCS publisher + mirror-node reader | Sun 1 AM | an event of each type published on testnet and read back, schema-valid |
| 4 | Swap the mock for Viraz's real check (stub until handover) | Sun 10 AM | contract test: his output validates against the schema |
| 5 | MCP adapter (Streamable HTTP, tool `sentinel_check` → x402 endpoint) + sample client | Sun 12 PM | an outside script with its own testnet account pays and receives a report through MCP |
| 6 | Frontend: Decisions and Books from HCS first, then Discover | Sun 4 PM | mirror node only; all states; 1280px looks right |
| 7 | ENS on Sepolia records + resolution in Discover | Sun 5 PM | from a clean browser, the name alone leads to a paid check |
| 8 | Deploy, README, release tests, video script, record | Sun 8 PM | live URL works from a clean browser |

**Video script (3 minutes):**
- 0:00–0:35 Discover
- 0:35–1:35 agent refusal and resize
- 1:35–2:20 executed swap and HCS link
- 2:20–3:00 books

**Cut list if we slip, in this order:**
1. Mobile layout.
2. "View raw" polish.
3. Second oracle feed (keep HBAR/USD only).
4. P&L chart (keep the table).

**Never cut:**
- the refusal and the executed swap on HashScan;
- a non-team sale;
- ENS name → paid check.

**Risks to put in PLAN.md on day one:**
- the testnet pool (Viraz);
- lining up a non-team buyer by Sunday afternoon;
- the paid outside input;
- the idempotency store on serverless;
- Sepolia USDC/DAI for the ENSv2 registration fee.

## Start now
1. Read this prompt and check the repo state.
2. Write PLAN.md.
3. Run step 1 (scaffold + schemas) through a subagent, then verify it yourself.
4. Commit.
5. Show me the step list, the schema drafts and the open questions, then **stop** for my OK.

---

## Appendix A — DRAFT shared schemas (write these files verbatim)

### shared/check-report.schema.json
```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://sentinel.local/schemas/check-report/0.1.0-draft.json",
  "title": "Sentinel Check Report (DRAFT 0.1.0 — not yet agreed with Viraz)",
  "description": "One pre-trade check for HBAR <-> USDC on SaucerSwap V1. All token amounts are integer strings in the token's smallest unit. Prices and ratios are decimal strings. Never use symbols to identify tokens.",
  "type": "object",
  "additionalProperties": false,
  "required": [
    "schemaVersion", "requestId", "network", "mode", "direction", "tokenIn", "tokenOut",
    "amountIn", "limits", "quotes", "expectedOutput", "minOutput", "priceImpactBps",
    "oracle", "poolPrice", "oracleDeviationBps", "largestPassingSize", "verdict",
    "reasonCode", "reason", "generatedAt", "expiresAt", "policyVersion", "reportHash"
  ],
  "properties": {
    "schemaVersion": { "const": "sentinel.check-report/0.1.0-draft" },
    "requestId": {
      "type": "string",
      "pattern": "^[A-Za-z0-9_-]{8,64}$",
      "description": "Caller-supplied or server-generated ID. Links this report to every HCS event about it."
    },
    "network": { "enum": ["hedera:testnet", "hedera:mainnet"], "description": "CAIP-2 style, same strings x402 uses." },
    "mode": {
      "enum": ["paid", "sample"],
      "description": "sample = free integrator mode. Sample reports are never logged as revenue."
    },
    "direction": { "enum": ["HBAR_TO_USDC", "USDC_TO_HBAR"], "description": "Convenience label only; tokenIn/tokenOut IDs are authoritative." },
    "tokenIn": { "$ref": "#/$defs/token" },
    "tokenOut": { "$ref": "#/$defs/token" },
    "amountIn": { "$ref": "#/$defs/rawAmount" },
    "limits": {
      "type": "object",
      "additionalProperties": false,
      "required": ["maxPriceImpactBps", "maxSlippageBps"],
      "properties": {
        "maxPriceImpactBps": { "$ref": "#/$defs/bps" },
        "maxSlippageBps": { "$ref": "#/$defs/bps" },
        "maxOracleDeviationBps": { "$ref": "#/$defs/bps" },
        "maxSourceAgeSeconds": { "type": "integer", "minimum": 1 }
      }
    },
    "quotes": {
      "type": "array",
      "minItems": 1,
      "maxItems": 16,
      "description": "Quotes at several sizes, including the requested size. Used to find largestPassingSize.",
      "items": {
        "type": "object",
        "additionalProperties": false,
        "required": ["amountIn", "amountOut", "priceImpactBps", "source", "quotedAt"],
        "properties": {
          "amountIn": { "$ref": "#/$defs/rawAmount" },
          "amountOut": { "$ref": "#/$defs/rawAmount", "description": "Fee-inclusive (LP fee already deducted)." },
          "priceImpactBps": { "$ref": "#/$defs/bps" },
          "source": { "const": "saucerswap-v1" },
          "poolId": { "type": "string", "description": "Pool contract/entity ID the quote came from." },
          "quotedAt": { "type": "string", "format": "date-time" },
          "stateRef": { "type": "string", "description": "Mirror-node consensus timestamp or block the pool state was read at." }
        }
      }
    },
    "expectedOutput": { "$ref": "#/$defs/rawAmount", "description": "Fee-inclusive output for amountIn." },
    "minOutput": { "$ref": "#/$defs/rawAmount", "description": "expectedOutput reduced by maxSlippageBps. The signing policy uses this as the swap's minimum." },
    "priceImpactBps": { "$ref": "#/$defs/bps" },
    "oracle": {
      "type": "object",
      "additionalProperties": false,
      "required": ["feeds"],
      "properties": {
        "feeds": {
          "type": "array",
          "minItems": 1,
          "items": {
            "type": "object",
            "additionalProperties": false,
            "required": ["pair", "price", "source", "feedAddress", "updatedAt", "ageSeconds", "expectedCadenceSeconds", "stale"],
            "properties": {
              "pair": { "enum": ["HBAR/USD", "USDC/USD"] },
              "price": { "$ref": "#/$defs/decimal" },
              "source": { "const": "chainlink" },
              "feedAddress": { "type": "string", "pattern": "^0x[0-9a-fA-F]{40}$" },
              "updatedAt": { "type": "string", "format": "date-time" },
              "ageSeconds": { "type": "integer", "minimum": 0 },
              "expectedCadenceSeconds": { "type": "integer", "minimum": 1, "description": "Feed heartbeat." },
              "stale": { "type": "boolean", "description": "ageSeconds > expectedCadenceSeconds (or > limits.maxSourceAgeSeconds if set)." }
            }
          }
        }
      }
    },
    "poolPrice": { "$ref": "#/$defs/decimal", "description": "USDC per HBAR implied by the pool at the smallest quoted size." },
    "oracleDeviationBps": { "$ref": "#/$defs/bps", "description": "|poolPrice - oraclePrice| / oraclePrice, in bps. oraclePrice = HBAR/USD ÷ USDC/USD when both feeds exist." },
    "largestPassingSize": {
      "oneOf": [{ "$ref": "#/$defs/rawAmount" }, { "type": "null" }],
      "description": "Largest tested amountIn that stays within all limits. null if none passed."
    },
    "verdict": { "enum": ["accept", "resize", "wait"] },
    "reasonCode": {
      "enum": [
        "OK",
        "PRICE_IMPACT_EXCEEDED",
        "SLIPPAGE_EXCEEDED",
        "INSUFFICIENT_LIQUIDITY",
        "ORACLE_STALE",
        "POOL_STALE",
        "ORACLE_DEVIATION",
        "QUOTE_FAILED",
        "KILL_SWITCH"
      ],
      "description": "accept => OK. resize => PRICE_IMPACT_EXCEEDED | SLIPPAGE_EXCEEDED | INSUFFICIENT_LIQUIDITY (with largestPassingSize set). wait => everything else."
    },
    "reason": { "type": "string", "maxLength": 280, "description": "One plain-language sentence." },
    "generatedAt": { "type": "string", "format": "date-time" },
    "expiresAt": { "type": "string", "format": "date-time", "description": "Do not act on this report after this time." },
    "policyVersion": { "type": "string", "pattern": "^[A-Za-z0-9._-]{1,32}$" },
    "reportHash": {
      "type": "string",
      "pattern": "^sha256:[0-9a-f]{64}$",
      "description": "sha256 of the RFC 8785 (JCS) canonical JSON of this object with reportHash removed."
    }
  },
  "$defs": {
    "token": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "decimals"],
      "properties": {
        "id": { "type": "string", "pattern": "^0\\.0\\.[0-9]+$", "description": "Hedera token ID pinned in config. Native HBAR is 0.0.0; the pool leg is WHBAR." },
        "decimals": { "type": "integer", "minimum": 0, "maximum": 18 }
      }
    },
    "rawAmount": { "type": "string", "pattern": "^[0-9]{1,30}$" },
    "decimal": { "type": "string", "pattern": "^[0-9]+(\\.[0-9]+)?$" },
    "bps": { "type": "integer", "minimum": 0, "maximum": 100000 }
  }
}
```

### shared/hcs-event.schema.json
```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "$id": "https://sentinel.local/schemas/hcs-event/0.1.0-draft.json",
  "title": "Sentinel HCS Event (DRAFT 0.1.0 — not yet agreed with Viraz)",
  "description": "One message on the Sentinel HCS topic. Must serialize to <= 1024 bytes so it fits a single HCS chunk. Events about the same check share requestId. Amounts are integer strings in the asset's smallest unit.",
  "type": "object",
  "additionalProperties": false,
  "required": ["v", "type", "requestId", "network", "time", "amount", "counterparty", "policyVersion", "reasonCode", "reportHash"],
  "properties": {
    "v": { "const": "0.1.0-draft" },
    "type": { "enum": ["decision", "service_payment", "input_expense", "swap_result"] },
    "requestId": { "type": "string", "pattern": "^[A-Za-z0-9_-]{8,64}$" },
    "network": { "enum": ["hedera:testnet", "hedera:mainnet"] },
    "time": { "type": "string", "format": "date-time" },
    "amount": {
      "type": "object",
      "additionalProperties": false,
      "required": ["raw", "asset", "decimals"],
      "properties": {
        "raw": { "type": "string", "pattern": "^-?[0-9]{1,30}$" },
        "asset": { "type": "string", "pattern": "^0\\.0\\.[0-9]+$", "description": "Hedera token ID; 0.0.0 = HBAR." },
        "decimals": { "type": "integer", "minimum": 0, "maximum": 18 }
      },
      "description": "decision: amountIn checked. service_payment: price received. input_expense: price paid. swap_result: amountIn spent."
    },
    "counterparty": {
      "type": "object",
      "additionalProperties": false,
      "required": ["id", "team"],
      "properties": {
        "id": { "type": "string", "maxLength": 80, "description": "Hedera account (0.0.x), EVM address, or service URL host." },
        "team": { "type": "boolean", "description": "true if controlled by Nazeeh or Viraz. team=true payments are never counted as revenue." }
      }
    },
    "policyVersion": { "type": "string", "pattern": "^[A-Za-z0-9._-]{1,32}$" },
    "reasonCode": { "type": "string", "pattern": "^[A-Z_]{2,40}$", "description": "Same codes as the check report; OK for plain payments." },
    "reportHash": { "type": "string", "pattern": "^sha256:[0-9a-f]{64}$" },
    "txId": { "type": "string", "pattern": "^0\\.0\\.[0-9]+@[0-9]+\\.[0-9]+$", "description": "Hedera transaction ID, only when a real one exists." },
    "verdict": { "enum": ["accept", "resize", "wait"], "description": "decision only." },
    "action": { "enum": ["none", "swap", "refuse"], "description": "decision only. What the treasury agent did (none for outside buyers)." },
    "settlementId": { "type": "string", "maxLength": 100, "description": "service_payment / input_expense: x402 settlement ID." },
    "expectedOut": { "type": "string", "pattern": "^[0-9]{1,30}$", "description": "swap_result only, tokenOut smallest unit." },
    "receivedOut": { "type": "string", "pattern": "^[0-9]{1,30}$", "description": "swap_result only, read back from the mirror node." },
    "feeTinybars": { "type": "string", "pattern": "^[0-9]{1,20}$", "description": "Network fee we paid, if any." }
  },
  "allOf": [
    { "if": { "properties": { "type": { "const": "decision" } } }, "then": { "required": ["verdict", "action"] } },
    { "if": { "properties": { "type": { "const": "service_payment" } } }, "then": { "required": ["settlementId", "txId"] } },
    { "if": { "properties": { "type": { "const": "input_expense" } } }, "then": { "required": ["txId"] } },
    { "if": { "properties": { "type": { "const": "swap_result" } } }, "then": { "required": ["txId", "expectedOut", "receivedOut"] } }
  ]
}
```

### shared/examples/check-report.example.json (EXAMPLE fixture)
```json
{
  "schemaVersion": "sentinel.check-report/0.1.0-draft",
  "requestId": "example-resize-0001",
  "network": "hedera:testnet",
  "mode": "sample",
  "direction": "HBAR_TO_USDC",
  "tokenIn": {
    "id": "0.0.0",
    "decimals": 8
  },
  "tokenOut": {
    "id": "0.0.429274",
    "decimals": 6
  },
  "amountIn": "500000000000",
  "limits": {
    "maxPriceImpactBps": 100,
    "maxSlippageBps": 50,
    "maxOracleDeviationBps": 150,
    "maxSourceAgeSeconds": 3600
  },
  "quotes": [
    {
      "amountIn": "10000000000",
      "amountOut": "1795000",
      "priceImpactBps": 12,
      "source": "saucerswap-v1",
      "quotedAt": "2026-12-05T14:00:00Z"
    },
    {
      "amountIn": "100000000000",
      "amountOut": "17700000",
      "priceImpactBps": 88,
      "source": "saucerswap-v1",
      "quotedAt": "2026-12-05T14:00:00Z"
    },
    {
      "amountIn": "500000000000",
      "amountOut": "82000000",
      "priceImpactBps": 410,
      "source": "saucerswap-v1",
      "quotedAt": "2026-12-05T14:00:00Z"
    }
  ],
  "expectedOutput": "82000000",
  "minOutput": "81590000",
  "priceImpactBps": 410,
  "oracle": {
    "feeds": [
      {
        "pair": "HBAR/USD",
        "price": "0.1801",
        "source": "chainlink",
        "feedAddress": "0x0000000000000000000000000000000000000000",
        "updatedAt": "2026-12-05T13:40:00Z",
        "ageSeconds": 1200,
        "expectedCadenceSeconds": 3600,
        "stale": false
      }
    ]
  },
  "poolPrice": "0.1795",
  "oracleDeviationBps": 33,
  "largestPassingSize": "100000000000",
  "verdict": "resize",
  "reasonCode": "PRICE_IMPACT_EXCEEDED",
  "reason": "EXAMPLE: 5,000 HBAR moves the price 4.10%, above your 1.00% limit. 1,000 HBAR passes.",
  "generatedAt": "2026-12-05T14:00:01Z",
  "expiresAt": "2026-12-05T14:01:01Z",
  "policyVersion": "p0.1",
  "reportHash": "sha256:33dbd20cd14856c277cc5a4c267b29ce8f1bbd40e7dca699c04e8ef8f615e7bf"
}
```

### shared/examples/hcs-events.example.json (EXAMPLE fixtures)
```json
[
  {
    "v": "0.1.0-draft",
    "type": "decision",
    "requestId": "example-resize-0001",
    "network": "hedera:testnet",
    "time": "2026-12-05T14:00:02Z",
    "amount": {
      "raw": "500000000000",
      "asset": "0.0.0",
      "decimals": 8
    },
    "counterparty": {
      "id": "0.0.1111",
      "team": true
    },
    "policyVersion": "p0.1",
    "reasonCode": "PRICE_IMPACT_EXCEEDED",
    "reportHash": "sha256:33dbd20cd14856c277cc5a4c267b29ce8f1bbd40e7dca699c04e8ef8f615e7bf",
    "verdict": "resize",
    "action": "refuse"
  },
  {
    "v": "0.1.0-draft",
    "type": "service_payment",
    "requestId": "example-resize-0001",
    "network": "hedera:testnet",
    "time": "2026-12-05T14:00:01Z",
    "amount": {
      "raw": "10000",
      "asset": "0.0.429274",
      "decimals": 6
    },
    "counterparty": {
      "id": "0.0.2222",
      "team": false
    },
    "policyVersion": "p0.1",
    "reasonCode": "OK",
    "reportHash": "sha256:33dbd20cd14856c277cc5a4c267b29ce8f1bbd40e7dca699c04e8ef8f615e7bf",
    "txId": "0.0.2222@1764943201.000000000",
    "settlementId": "example-settlement-0001"
  },
  {
    "v": "0.1.0-draft",
    "type": "swap_result",
    "requestId": "example-accept-0002",
    "network": "hedera:testnet",
    "time": "2026-12-05T14:02:00Z",
    "amount": {
      "raw": "100000000000",
      "asset": "0.0.0",
      "decimals": 8
    },
    "counterparty": {
      "id": "0.0.3333",
      "team": false
    },
    "policyVersion": "p0.1",
    "reasonCode": "OK",
    "reportHash": "sha256:33dbd20cd14856c277cc5a4c267b29ce8f1bbd40e7dca699c04e8ef8f615e7bf",
    "txId": "0.0.1111@1764943320.000000000",
    "expectedOut": "17700000",
    "receivedOut": "17690000",
    "feeTinybars": "5000000"
  }
]
```

# Step 5: MCP adapter (`/mcp`, tool `sentinel_check`) and the outsider sample client

## Goal
Let any agent buy a Sentinel check in one of two ways:
- over MCP: Streamable HTTP mounted on our API at `/mcp`;
- with a copy-pasteable script that pays with its own Hedera testnet account.

Both must go through the real x402 flow of `POST /v1/check`. The check is still the mock. All tests
run offline.

## Repo root
`/Users/naz3eh/code/Sentinel`. Do NOT commit, do not create or read any `.env`, never print key
material, and spend nothing: no live payments.

## Verified facts (npm, today; confirm in the type declarations before coding)
- MCP TypeScript SDK v2 packages:
  - `@modelcontextprotocol/server` 2.4.0 (depends on zod ^4)
  - `@modelcontextprotocol/hono` 2.0.2 (official Hono adapter; peers: hono ^4.11.4, server ^2.3.0)
  - `@modelcontextprotocol/client` 2.4.0 (use it in tests)

  Prefer these. If v2 can't do stateless Streamable HTTP on Hono cleanly, fall back to
  `@modelcontextprotocol/sdk` 1.32.x and say why.
- The repo uses zod 3 (`@sentinel/shared`). The MCP SDK brings zod 4. Keep them separate:
  - Define the tool's input schema with whatever the SDK expects (zod 4 or JSON Schema).
  - Validate the actual request with `@sentinel/shared`'s `CheckRequest` before buying.
  - Don't migrate the repo's zod.
- x402 buyer side, all 2.33.0, the same pins as the server:
  - `x402Client` from `@x402/core/client` (`register`, `registerPolicy`, `setSpendControls`,
    `createPaymentPayload(paymentRequired)`).
  - `wrapFetchWithPayment(fetch, client)` from `@x402/fetch`.
  - `createClientHederaSigner(accountId, privateKey, { network })` from `@x402/hedera`.
  - `ExactHederaScheme` from `@x402/hedera/exact/client`.
  - Parse keys like `apps/api/src/hedera/client.ts` `parseOperatorKey`: DER or hex ECDSA.
  - See `apps/api/scripts/buy-oracle7-once.ts` for a working manual buyer flow.

## Part A: MCP server in apps/api
- `apps/api/src/mcp/server.ts`: one tool, `sentinel_check`.
  - **Inputs:** `direction` (`HBAR_TO_USDC` | `USDC_TO_HBAR`), `amountIn` (raw integer string, in
    tokenIn's smallest unit), `limits` (`maxPriceImpactBps`, `maxSlippageBps`, optional
    `maxOracleDeviationBps`, optional `maxSourceAgeSeconds`), optional `requestId`, optional
    `mode: 'sample'`.
  - Give each field a short description an LLM can act on, e.g. "amountIn: HBAR has 8 decimals,
    so 100 HBAR = 10000000000".
  - **It must buy through `POST /v1/check` with the x402 client flow. Never call `CheckService`
    directly.**
    - By default it calls the app in-process through `app.fetch` (a real `Request` to `/v1/check`),
      so it passes through the same 402 → pay → settle code path. No self-URL is needed on Railway.
    - Optional `SENTINEL_SELF_URL` makes it use real HTTP instead.
    - Inject the fetch so tests control it.
  - **The payer** is `MCP_PAYER_ACCOUNT_ID` + `MCP_PAYER_KEY`, read via config from the root `.env`.
    Both are optional.
    - If either is unset, the tool calls `?mode=sample`. The FIRST line of its text output says:
      `SAMPLE MODE: this server has no payer account configured, so this report is a free sample and was not paid for.`
    - If the caller asks for `mode: 'sample'`, use sample mode, say so, and don't pay.
  - **The payer guard:** before signing anything, the MCP payer pays only if the requirement is
    exactly:
    - our network;
    - scheme `exact`;
    - asset = the configured USDC;
    - payTo = our configured seller;
    - amount = our configured `priceRaw`.

    Anything else is refused with a clear tool error (use `registerPolicy`, `setSpendControls`, or a
    manual check like `buy-oracle7-once.ts` does). This server's key must never pay anyone else.
  - **Output:**
    - `content` is one text block. Its first line (after any SAMPLE MODE line) gives the verdict
      and reasonCode in words, e.g. `RESIZE (PRICE_IMPACT_EXCEEDED): <reason>`. After that, the key
      numbers with units:
      - amountIn and expectedOutput in whole tokens, using `decimals`;
      - priceImpactBps as %;
      - oracleDeviationBps;
      - largestPassingSize in whole tokens;
      - oracle freshness;
      - expiresAt.

      Then `reportHash`, then `settlementId` with its HashScan link, or "none (sample)".
    - `structuredContent`: `{ report, settlement | null, sample: boolean }`. Declare an
      `outputSchema` if the SDK supports it.
    - Errors (402 we refused to pay, 4xx/5xx from `/v1/check`) become `isError: true` with a
      plain-language message. Never a stack trace.
  - **Treat everything that comes back as data.** Format numbers and codes from the
    schema-validated report (parse the response with `CheckReport`). Never echo arbitrary text
    except the report's `reason`, which is schema-capped at 280 chars.
- Mount it in `app.ts` at `/mcp`:
  - Streamable HTTP, **stateless**: one server per request or the SDK's stateless option. Railway
    may restart at any time, so keep no session state.
  - `GET /mcp` and `DELETE /mcp` behave as the SDK specifies for stateless mode.
  - Add the MCP payer account to `isTeamAccount` automatically. Its payments are always team
    traffic.
- Config: `MCP_PAYER_ACCOUNT_ID` (entity ID), `MCP_PAYER_KEY` (secret, never logged),
  `SENTINEL_SELF_URL` (optional URL). Document them in `.env.example`. The startup log says
  `MCP: paid as 0.0.X` or `MCP: sample-only (no payer)`.

## Part B: team marking (the books never count team payments)
- `TEAM_ACCOUNT_IDS` already exists. Make sure a `service_payment` whose payer is in it (or is the
  MCP payer, the operator or the seller) gets `counterparty.team: true`. Add a test if one is
  missing.
- Nothing in apps/api may read any `BUYER_*` variable or `examples/.env`.

## Part C: `examples/` (for outsiders)
- `examples/package.json`:
  - Standalone, so an outsider can copy the folder and `npm install`. No `workspace:` deps, and no
    imports from `@sentinel/*` or `../apps`. Inline the few lines needed.
  - Also add `examples` to `pnpm-workspace.yaml`, so our lint and typecheck cover it.
  - Pin the same `@x402/*` 2.33.0 and `@hiero-ledger/sdk` versions as apps/api.
  - Script: `buy` → `tsx buy-a-check.ts`.
- `examples/buy-a-check.ts`:
  - Loads ONLY `examples/.env`: `process.loadEnvFile(new URL('./.env', import.meta.url))`, if it
    exists. Then reads `BUYER_ACCOUNT_ID`, `BUYER_KEY`, `SENTINEL_URL` (default
    `http://localhost:8787`), and optional `MAX_PRICE_USDC` (default `0.05`).
  - Never touches the root `.env`.
  - Pays with `wrapFetchWithPayment` (`@x402/fetch`) and the Hedera scheme.
  - Guards before paying: asset must be USDC `0.0.429274` on `hedera:testnet`, and the amount at
    most `MAX_PRICE_USDC`. Use the client's policy or spend-control hooks.
  - Sends a sensible default request: HBAR_TO_USDC, 100 HBAR, 100 bps impact, 50 bps slippage.
    CLI flags can override it (`--amount-hbar`, `--direction`).
  - Prints: verdict and reasonCode, reason, `settlementId`, a HashScan link built from it (mirror
    format `0.0.X-s-n`), payer, and `reportHash`. `--json` prints the raw response.
  - Clear errors for: missing env, a non-associated account, insufficient USDC (point to the Circle
    faucet), a 402 refused by the guard.
- `examples/.env.example` with the three variables plus `MAX_PRICE_USDC`, each commented. Confirm
  `examples/.env` is ignored by git (`git check-ignore -v examples/.env`) and that
  `examples/.env.example` is not.
- `examples/README.md` (short, plain, copy-paste friendly):
  1. Create a testnet account at portal.hedera.com (ECDSA) and note the account ID and private key.
  2. Associate USDC `0.0.429274`. Provide `examples/associate-usdc.ts`, which loads the same
     `examples/.env`, checks the mirror first and submits `TokenAssociateTransaction`.
  3. Get test USDC from the Circle faucet: faucet.circle.com, select **Hedera Testnet**, paste the
     `0.0.x` account ID (not the EVM address).
  4. Fill in `examples/.env`.
  5. `npm install && npm run buy`. Show the expected output shape.
  6. Calling it over MCP: the `/mcp` URL and the tool name, with a minimal example using
     `@modelcontextprotocol/client`. Note that the hosted MCP server pays with **Sentinel's own**
     payer account, which is team traffic, so an outsider who wants to pay with their own account
     uses the REST flow.

## Tests (offline; use the fake facilitator from x402.test.ts)
`apps/api/test/mcp.test.ts`, using `@modelcontextprotocol/client` against the app in-process (a
custom fetch into `app.fetch`):
1. `tools/list` returns exactly `sentinel_check`, with the input schema fields above.
2. Sample mode:
   - The caller passes `mode: 'sample'`: SAMPLE MODE line, `structuredContent.sample === true`,
     zero facilitator calls.
   - No payer configured: the same, plus the "no payer account configured" wording.
3. Paid mode, with a fake facilitator and a test payer key generated in the test
   (`PrivateKey.generateECDSA()`, never a real key):
   - The tool pays. The fake facilitator's verify and settle are each called once, and the
     PAYMENT-SIGNATURE reached `/v1/check`.
   - The output has the verdict line and the settlementId.
   - The structured report is schema-valid and passes `verifyReportHash`.
   - `onPaidCheck` and the publisher receive a `service_payment` with `team: true`, because the MCP
     payer is team.
4. Guard: the gateway is configured with a different payTo or price than the MCP server expects.
   The tool refuses, returns `isError`, and nothing is signed or settled.
5. A bad input (a decimal `amountIn`) gives a tool error before any `/v1/check` call.
6. An error from `/v1/check` (the check throws, giving 502) is a plain-language tool error.

Also a typecheck-level test for `examples/` that runs offline: `buy-a-check.ts` exports a pure
`formatResult()` and a `guardRequirement()`. Unit-test both from apps/api tests, or add a tiny
vitest setup in examples.

## Acceptance checks
From the repo root these all exit 0: `pnpm install`, `pnpm lint`, `pnpm typecheck`, `pnpm test`,
`pnpm --filter @sentinel/web build`. Also report:
- `git check-ignore -v examples/.env`, which must match;
- `git check-ignore examples/.env.example`, which must not.

Manual run, no money: start the API with no MCP payer, then use a tiny script or the MCP client to
list tools and call `sentinel_check` in sample mode against `http://localhost:8787/mcp`. Paste the
output. **Stop the server afterwards and confirm no process is left listening on 8787.**

## Do not
- Do not touch `shared/` (schemas and fixtures), `apps/web`, `PLAN.md` or `prompts/`.
- Do not read or create any `.env` file, and do not run any paying script.
- Do not change `/v1/check` behaviour, except for small, reported fixes.
- Do not commit. Leave no background processes running.

## Report
Files changed, the SDK and version you used (and why), test counts, the repo checks, the
check-ignore output, the manual MCP output, and any deviations.

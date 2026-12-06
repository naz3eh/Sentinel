# Step 5b: buyer-signed MCP payments (official x402 MCP transport)

## Goal
The hosted `/mcp` endpoint must never spend our funds. Its `sentinel_check` tool sells the same
paid check as REST, and the **caller** pays using the official x402 MCP transport. One attempt: if
it doesn't work after a solid try, stop and report. The fallback, hosted MCP sample-only, is fine.

## Repo
`/Users/naz3eh/code/Sentinel`. Read these first:
- `apps/api/src/mcp/server.ts` and `apps/api/test/mcp.test.ts`;
- `apps/api/src/x402/paid-check.ts`;
- `apps/api/src/app.ts`;
- `examples/buy-a-check.ts`.

The x402 packages are at 2.33.0 (`@x402/core`, `@x402/hedera`, `@x402/fetch`; install
`@x402/mcp@2.33.0` where needed). Read the spec in `node_modules` or the x402 repo:
`specs/transports-v2/mcp.md`.

The official transport:
- **No payment:** the tool result has `isError: true`, `structuredContent` = the `PaymentRequired`
  object (the same terms as the REST 402), and the same JSON as text in `content[0]`.
- **The client pays:** it retries the same tool call with the PaymentPayload in
  `params._meta["x402/payment"]`.
- **Success:** the result carries `_meta["x402/payment-response"]` (the SettlementResponse).
- `@x402/mcp` exports a client wrapper, `createx402MCPClient` or similar. Check its actual API.

## Design (required)
- **Server:** with a payment in `_meta`, forward it as the `PAYMENT-SIGNATURE` header to our own
  `POST /v1/check` (in-process `app.fetch`, as today). REST keeps doing verify/settle, idempotency,
  409 on reuse, and HCS `service_payment`. Don't use `@x402/mcp`'s server wrapper if it settles
  in-process, because that would skip our idempotency and books.
  - Map responses:
    - 402 → the payment-required result;
    - 200 → the report (the text summary plus full `structuredContent`, as today) plus
      `_meta["x402/payment-response"]` from the `PAYMENT-RESPONSE` header;
    - 409 `PAYMENT_REUSED` → a tool error saying "payment already used for a different request";
    - other errors → a plain tool error.
- **Remove the server-side payer entirely:**
  - remove `MCP_PAYER_ACCOUNT_ID` / `MCP_PAYER_KEY` from config, app, index logs and
    `.env.example`;
  - remove `resolveMcpPayer` and the payer guard;
  - in `config.ts`, keep `isTeamAccount` working without it.
  - Add a test proving that a hosted call without payment never calls the facilitator and never
    signs: inject a facilitator spy and assert zero verify/settle calls.
- `mode: "sample"` stays free and is labelled.
- **Buyer example:** `examples/buy-a-check-mcp.ts` plus an `npm run buy:mcp` script.
  - It reads only `examples/.env` (BUYER_ACCOUNT_ID, BUYER_KEY, SENTINEL_URL, MAX_PRICE_USDC),
    like `buy-a-check.ts`, and reuses its helpers (env loading, the same spend guard: network
    hedera:testnet, scheme exact, asset 0.0.429274, payTo from the terms, amount ≤ max).
  - It connects to `{SENTINEL_URL}/mcp` with the MCP client over Streamable HTTP, calls
    `sentinel_check` without payment, validates the terms, signs with `@x402/hedera`, and calls
    again with `_meta`.
  - It prints the verdict, settlement ID, HashScan link and payer. Use `@x402/mcp`'s client
    wrapper if it fits; otherwise do it by hand.
  - Document it in `examples/README.md` (section 6, "Calling it over MCP").
- **Tests** (`apps/api/test/mcp.test.ts`), using a mocked facilitator:
  - (1) a client with its own test key gets the terms, signs, pays and receives the report with
    `x402/payment-response`;
  - (2) the same payment with a different payload → tool error (409 semantics);
  - (3) a hosted call without payment never triggers a facilitator call or a signature from our
    side;
  - (4) sample stays free.

  Use a locally generated ECDSA key (`PrivateKey.generateECDSA()`) as the buyer in tests, never a
  real key.

## Acceptance
- From the root these exit 0: `pnpm lint`, `pnpm typecheck`, `pnpm --filter @sentinel/api test`,
  `pnpm --filter examples test` (or the examples package name).
- `git grep MCP_PAYER` finds nothing in code or `.env.example`. PLAN.md is mine; don't touch it.

## Do not
- Do not touch `apps/api/src/treasury`, `apps/api/src/markets`, `apps/api/scripts`, `apps/web`,
  `docs/`, `PLAN.md` or `prompts/`. Other agents are working there.
- Do not read or create any real `.env` file, and do not run anything that pays.
- Do not commit. Leave no processes running.

## Report
Files changed, how the transport is implemented, test counts, the checks, and whether it worked
first time. If you stopped, say exactly where.

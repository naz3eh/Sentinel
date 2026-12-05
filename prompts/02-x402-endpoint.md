# Step 2: x402 paid endpoint `POST /v1/check` (mocked check)

## Goal
In `apps/api`, sell one pre-trade check per x402 payment on Hedera testnet. Use a mocked check service
for now; Viraz's real check replaces it in step 4. Tests must not touch the network.

## Repo root
`/Users/naz3eh/code/Sentinel` (pnpm monorepo, TS strict, Hono on Node, vitest). Do NOT commit.

## Verified facts (checked today against the hedera-docs MCP and npm; use these, don't guess)
- Packages, all pinned at version `2.33.0`:
  - `@x402/core`. The server side is `x402ResourceServer` and `HTTPFacilitatorClient` from
    `@x402/core/server`. The header codecs `encodePaymentRequiredHeader`,
    `decodePaymentSignatureHeader` and `encodePaymentResponseHeader` are exported from
    `@x402/core/http`.
  - `@x402/hedera`. The server scheme is `ExactHederaScheme` from `@x402/hedera/exact/server`,
    constructed with `{ defaultAssets: { 'hedera:testnet': { asset, decimals } } }`.
- Do NOT use `@x402/hono`. Its middleware cannot do our idempotency and payload binding, so call
  `x402ResourceServer` directly from a Hono handler.
- x402 version 2 headers:
  - `PAYMENT-REQUIRED` (server → client on a 402).
  - `PAYMENT-SIGNATURE` (client → server, carrying the `PaymentPayload`).
  - `PAYMENT-RESPONSE` (server → client after settlement).
  - Also accept the legacy `X-PAYMENT` request header if it is cheap to support.
- Key `x402ResourceServer` methods:
  - `initialize()`
  - `buildPaymentRequirements(resourceConfig)`
  - `createPaymentRequiredResponse(requirements, resourceInfo, error?)`
  - `findMatchingRequirements(requirements, payload)`
  - `verifyPayment(payload, requirements)` returns `{ isValid, invalidReason?, payer? ... }`
  - `settlePayment(payload, requirements)` returns
    `SettleResponse { success, errorReason?, payer?, transaction, network }`. `transaction` is the
    Hedera transaction ID: use it as both `settlementId` and `txId`.

  Read the `.d.mts` files in node_modules to confirm the exact shapes before you write code.
- Facilitators live for `hedera:testnet`:
  - `https://x402.org/facilitator` (default, fee payer `0.0.9185802`)
  - `https://api.testnet.blocky402.com`
  - `https://testnet.facilitator.launa.dev`
- Payment asset: Circle USDC `0.0.429274` with 6 decimals. This is also `HEDERA_TESTNET_USDC` in
  `@x402/hedera`. Never use `0.0.5449`.
- In a settled transaction the facilitator pays the fee, so the **txId's account is the facilitator,
  not the buyer**. The buyer is `payer` from verify/settle. Keep both.

## Files to touch
- `packages/shared/src/check-request.ts` (new; export it from the index) plus tests. The zod
  `CheckRequest` is a strict object:
  - `direction`: `HBAR_TO_USDC` | `USDC_TO_HBAR`
  - `amountIn`: a raw amount string, in tokenIn's smallest unit
  - `limits`: reuse `Limits` from check-report
  - `requestId`: optional; same pattern as the report's
- `apps/api/src/config.ts`:
  - Read env with zod and defaults: `HEDERA_NETWORK` → `hedera:testnet`, `SELLER_ACCOUNT_ID`
    (required for paid mode), `USDC_TOKEN_ID` (default `0.0.429274`), `X402_PRICE_USDC` (decimal
    string, default `0.01`), `X402_FACILITATOR_URL` (default x402.org).
  - Convert the price to raw units with integer string math, never floats, so `0.01` becomes `10000`.
    Reject more than 6 decimal places.
- `apps/api/src/check/service.ts`:
  - The interface `CheckService { check(req: CheckRequest & { requestId: string; mode: 'paid' | 'sample' }): Promise<CheckReportWithoutHash> }`.
  - `src/check/mock.ts` is a deterministic mock that returns a schema-valid report:
    - `policyVersion: 'mock-0'`, and `reason` starts with `MOCK:`.
    - Token IDs come from config: HBAR `0.0.0` with 8 decimals, USDC from config with 6 decimals.
    - The verdict comes from simple arithmetic on `amountIn`, so tests can get `accept` and `resize`.
    - It must satisfy the verdict mapping.
- `apps/api/src/x402/store.ts`:
  - An `IdempotencyStore` interface with async `get`, `reserve` (an atomic put-if-absent that returns
    false if the key is taken), `complete` and `release`.
  - Implement it with `InMemoryIdempotencyStore`. A deployment store comes later; don't build one.
- `apps/api/src/x402/paid-check.ts`: the handler logic, described under Behaviour below.
- `apps/api/src/app.ts`:
  - Export `createApp(deps)`. `deps` is
    `{ config, checkService, facilitator: FacilitatorClient, store, onPaidCheck?: (record) => Promise<void> }`.
  - Keep a default `app` export built from env. Without `SELLER_ACCOUNT_ID`, paid mode returns 503
    with a clear message; health and sample mode still work.
  - `onPaidCheck` is a no-op hook that step 3 uses to publish HCS events. Its record includes:
    `requestId`, `report`, `settlementId`, `txId`, `payer`, `amount`, `asset`, `network`.
- `apps/api/test/x402.test.ts`: use a fake `FacilitatorClient` (verify, settle and getSupported, in
  memory) and `app.request()`. No network.
- `.env.example`: keep the existing keys; add a comment to any key whose meaning changed.

## Behaviour of `POST /v1/check`
1. Parse the body with `CheckRequest`. If invalid, return 400 with plain-language field errors. Do
   this before any payment handling.
2. **Sample mode** (`?mode=sample`):
   - No payment. Run the check with `mode: 'sample'` and add the reportHash.
   - Return 200 `{ report, sample: true }` with the header `X-Sentinel-Mode: sample`.
   - Never call `onPaidCheck`.
3. **No payment header:**
   - Return 402. The JSON body and the `PAYMENT-REQUIRED` header both come from
     `createPaymentRequiredResponse`.
   - Requirements: scheme `exact`, network from config, asset USDC, amount = the raw price, payTo =
     the seller.
4. **Payment header present:**
   1. Decode it. If it can't be decoded, return 400.
   2. `paymentKey` = sha256 of `payload.payload.transaction` (the signed transaction bytes; fall back
      to the canonical JSON of `payload.payload`).
   3. `bodyHash` = sha256 of the JCS-canonical request body (use `canonicalize`).
   4. Look up the store:
      - Completed, same `bodyHash`: return the **stored** 200 response byte-for-byte, with the header
        `X-Sentinel-Replay: true`. Do not settle again and do not call `onPaidCheck` again.
      - Completed, different `bodyHash`: return 409 `{ error: 'PAYMENT_REUSED' }`.
      - Reserved but in flight: return 409 `{ error: 'PAYMENT_IN_PROGRESS' }`.
   5. Otherwise `reserve`, then:
      1. `findMatchingRequirements`. If nothing matches, return 402 with a reason.
      2. `verifyPayment`. If invalid, release and return 402 with `invalidReason`.
      3. Run the check with `mode: 'paid'`, using the `requestId` from the body or a generated one.
         Validate the output with `CheckReportWithoutHash`. If it is invalid or throws, release and
         return 502. **Do not settle**, so the buyer is never charged for a failed check.
      4. Add the reportHash with `withReportHash`.
      5. `settlePayment`. If `!success`, release and return 402 with `errorReason`.
      6. Build the response
         `{ report, settlement: { settlementId, txId, payer, network, amount, asset } }` and set the
         `PAYMENT-RESPONSE` header.
      7. `complete` the store entry with the full response, then call `onPaidCheck`. If `onPaidCheck`
         fails, log it but still return 200, because the buyer paid.
5. `GET /v1/check` returns 405 and a short hint. Health stays as it is.

## Acceptance checks (tests, all through `app.request()` with the fake facilitator)
1. An unpaid POST returns 402. The `PAYMENT-REQUIRED` header decodes to requirements with asset
   `0.0.429274`, amount `10000`, payTo = the seller, network `hedera:testnet`.
2. A paid POST returns 200 with a schema-valid `CheckReport` (verified with `verifyReportHash`), and
   `settlementId === txId === the facilitator's transaction`. `onPaidCheck` is called once, with the
   payer.
3. Repeating the same payment and the same body returns 200 with an identical body,
   `X-Sentinel-Replay: true`, and no second settle and no second `onPaidCheck` (assert on the fake's
   call counts).
4. The same payment with a different body (a different `amountIn`) returns 409 `PAYMENT_REUSED`.
5. Sample mode returns 200 with `report.mode === 'sample'`, the header set, no facilitator calls and
   no `onPaidCheck`.
6. Verify fails: 402, no settle, and the key is released, so a corrected retry with a fresh payment
   works.
7. Settle fails: 402, the key is released, and `onPaidCheck` is not called.
8. The check throws: 502 and no settle.
9. An invalid body returns 400 before any facilitator call.
10. The price conversion handles `0.01`→`10000`, `1`→`1000000`, and `0.0000001`→rejected.

From the repo root, these all exit 0: `pnpm lint`, `pnpm typecheck`, `pnpm test`,
`pnpm --filter @sentinel/web build`.

**Manual smoke test** (report the output): start the API with
`SELLER_ACCOUNT_ID=0.0.1234 pnpm --filter @sentinel/api dev`. Then:
- POST to `/v1/check` without payment. Expect a 402 and a decodable `PAYMENT-REQUIRED`.
- POST with `?mode=sample`. Expect 200.

If `x402ResourceServer.initialize()` needs the live facilitator, initialize lazily on the first paid
request, and say so. Unit tests must not depend on the network.

## Do not
- Do not touch `shared/` (schemas, fixtures), `apps/web`, `PLAN.md` or `prompts/`.
- Do not add the Hedera SDK client, HCS, MCP or ENS code.
- Do not spend funds, and do not commit.
- Never put fake tx IDs anywhere except test fakes. Label those `EXAMPLE`/`fake` in the test.

## Report
Files changed, the test list and its results, the four repo checks, the manual smoke output,
the exact x402 API shapes you confirmed or that differed from this prompt, and any deviations.

# Step 3: HCS publisher, mirror-node reader, SQLite idempotency, internal events, settle recovery

## Goal
Make every paid sale auditable on one HCS topic, and let the treasury agent (Viraz) publish its
decision and swap_result events without holding our key. Make idempotency survive restarts (Railway
volume), and recover sales whose settle call timed out by asking the mirror node.

All tests run offline with fakes. You write the on-chain scripts but **do not run any script that
submits a transaction**. The reviewer runs those.

## Repo root
`/Users/naz3eh/code/Sentinel`. Do NOT commit, do not create `.env`, never print key material.

## Verified facts (hedera-docs MCP, today)
- SDK: `@hiero-ledger/sdk`. It is already a transitive dependency of `@x402/hedera`; add it to
  apps/api directly, pinned to the same version that `pnpm why @hiero-ledger/sdk` shows.
- Topics:
  - Create: `new TopicCreateTransaction().setSubmitKey(pub).setTopicMemo(m).execute(client)`, then
    `receipt.topicId`.
  - Submit: `new TopicMessageSubmitTransaction({ topicId, message })`. Execute it with a client
    whose operator is the submit key. The receipt carries `topicSequenceNumber`.
- The ECDSA operator key comes from env as hex (with or without `0x`) or DER. Parse DER with
  `PrivateKey.fromStringDer` (DER starts with `30`) and hex with `PrivateKey.fromStringECDSA`.
- Mirror REST endpoints (testnet base `https://testnet.mirrornode.hedera.com`):
  - `GET /api/v1/topics/{id}/messages?limit=&order=asc|desc&sequencenumber=`. Each message has
    `consensus_timestamp`, `message` (base64), `payer_account_id`, `sequence_number`, `topic_id`.
    Pages via `links.next`.
  - `GET /api/v1/transactions/{transactionId}`. The ID is in mirror format
    `0.0.X-<seconds>-<nanos>`, not `0.0.X@s.n`. Returns `transactions[]` with `result`
    (e.g. `SUCCESS`), `consensus_timestamp`, `charged_tx_fee`, `token_transfers[]`
    (`token_id`, `account`, `amount`) and `transfers[]`. Returns 404 if it is not known (yet).
  - `GET /api/v1/accounts/{id}` gives `key` (`_type`, `key`) and `balance.balance` (tinybars).
  - `GET /api/v1/accounts/{id}/tokens?token.id=` shows a token association.
- x402: the buyer's signed transfer is `payload.payload.transaction` (base64 transaction bytes).
  `Transaction.fromBytes(...)` gives `transactionId`, and that is the ID the facilitator submits.
  So the mirror can tell, exactly, whether a payment landed.

## Part A: shared mirror reader (browser-safe)
- `packages/shared/src/mirror.ts`, exported via a **separate entry**: in package.json `exports`, add
  `"./mirror": "./src/mirror.ts"`. It must not import `node:*` or the main index, because apps/web
  will use it. Use `fetch` only, with a timeout.
  - `toMirrorTxId(id)`: converts `0.0.X@s.n` to `0.0.X-s-n` and is idempotent.
  - `hashscanTxUrl(network, txId)`, `hashscanTopicUrl`, `hashscanAccountUrl`.
  - `readTopicEvents(baseUrl, topicId, { limit, order, after?: sequenceNumber })`. Returns
    `{ events: Array<{ event: HcsEvent; seq; consensusTimestamp; payer }>, invalid: Array<{ seq; reason }>, next }`.
    Decode the base64, `JSON.parse`, then `HcsEvent.safeParse`. Treat topic content as untrusted:
    invalid messages are reported, never thrown. Import the HcsEvent zod from `./hcs-event.js`
    directly. Check that file has no node imports; split it out if it does.
  - `getTransaction(baseUrl, txId)`. Returns `{ found: false }` on a 404, or
    `{ found: true, result, consensusTimestamp, chargedFee, tokenTransfers, transfers }`.
- Tests use a fake `fetch`: pagination, invalid base64 / JSON / schema, the 404 path, and txId
  conversion.

## Part B: API Hedera plumbing (`apps/api/src/hedera/`)
- `config` additions (zod): `HEDERA_OPERATOR_ID`, `HEDERA_OPERATOR_KEY`, `HCS_TOPIC_ID`,
  `MIRROR_NODE_URL` (testnet default), `TEAM_ACCOUNT_IDS` (comma-separated entity IDs, may be
  empty), `INTERNAL_EVENTS_SECRET` (min 32 chars if set), `IDEMPOTENCY_DB_PATH`
  (default `./data/idempotency.sqlite`).
  - Seller defaults to the operator when `SELLER_ACCOUNT_ID` is unset.
  - `isTeamAccount(id)` is true for the operator, the seller and anything in `TEAM_ACCOUNT_IDS`.
- `client.ts`: `createHederaClient(config)` builds a testnet/mainnet client with the operator. Key
  parsing is as above, and errors must never include the key.
- `publisher.ts`:
  - The interface `HcsPublisher { publish(e: HcsEvent): Promise<{ topicId, sequenceNumber, txId, consensusTimestamp? }> }`.
  - `SdkHcsPublisher` always goes through `serializeHcsEvent` (the 1024 B guard).
  - `FakeHcsPublisher` for tests records events in memory.
  - If topic or operator is missing, `createPublisher` returns a `DisabledPublisher` that throws a
    clear error, and the app still starts.
- `events.ts` builds events from domain data:
  - `servicePaymentEvent(record, config)` for paid checks. Fields:
    - `amount` = the paid raw amount in USDC.
    - `counterparty` = `{ id: payer, team: isTeamAccount(payer) }`.
    - `txId` = the settlement transaction; `settlementId` likewise.
    - `reasonCode` `OK`; `reportHash` and `policyVersion` from the report.
  - `inputExpenseEvent({ requestId, amount, asset, decimals, provider, txId, settlementId?, reportHash?, policyVersion })`.
    `counterparty.id` is the provider host or account with `team: false` (the caller can override
    it). Only a real txId is allowed.

    If there is no `reportHash`, the expense is not tied to one report. In that case use the
    sha256 of the canonical JSON of the provider's response; document this choice.
- Wire `onPaidCheck` in `createAppFromEnv` so it publishes `servicePaymentEvent`. A publish failure
  is logged and retried once; it never fails the buyer's 200. Sample mode publishes nothing.

## Part C: `POST /internal/events` (for Viraz's treasury agent)
- Auth: `Authorization: Bearer <INTERNAL_EVENTS_SECRET>`.
  - Compare with `crypto.timingSafeEqual` over the sha256 digests of both strings, so a length
    difference can't leak.
  - If no secret is configured: 503. A missing or wrong token: 401, with the same body either way.
- Body limit 4 KB. Parse it with `HcsEvent`; if invalid, return 400 with field errors.
- Allowed types: `decision` and `swap_result` only. `service_payment` and `input_expense` are 403,
  because only our x402 layer writes revenue and expenses.
- `network` must equal the configured network.
- If `counterparty.id` is a team account, `team` must be `true`; otherwise 422. Decision events from
  the treasury agent therefore carry `team: true`.
- On success, publish through the same publisher and return 201 `{ topicId, sequenceNumber, txId }`.
  If the publisher fails: 502.
- Tests cover: no secret, a wrong secret, a wrong-length secret, each forbidden type, the team
  mismatch, a network mismatch, an oversized body, and the happy path for both allowed types (check
  the fake publisher's records).

## Part D: SQLite idempotency store
- `apps/api/src/x402/sqlite-store.ts`: `SqliteIdempotencyStore` with `better-sqlite3`, the same
  `IdempotencyStore` interface, and the path from config (`:memory:` in tests). Create the parent
  directory if it is missing. Use one table keyed by the payment key, with columns
  `state` (reserved | completed | uncertain), `body_hash`, `response` (JSON), `pay_tx_id`,
  `created_at` and `updated_at`.
  - `reserve` is an atomic `INSERT OR IGNORE`.
  - Use WAL mode.
- pnpm 10 blocks native build scripts. Add `better-sqlite3` to root `package.json` under
  `pnpm.onlyBuiltDependencies` (or the repo's existing mechanism) so its binary builds on install.
- Run the existing x402 tests against BOTH stores (parametrize them). Add a test that reopens a
  file-backed DB in a temp dir and confirms a completed entry survives.
- `createAppFromEnv` uses SQLite; tests may still inject in-memory stores.

## Part E: settle timeout recovery (via the mirror)
- When the payment key is computed, also derive `payTxId` from `payload.payload.transaction` using
  `Transaction.fromBytes`. If parsing fails, `payTxId` is undefined. Store it at reserve time.
- If `settlePayment` **throws** (a transport error or timeout, as opposed to `success: false`):
  1. Poll `getTransaction(mirror, payTxId)` up to 5 times, 2 s apart. Inject the poller and its delay
     so tests run instantly.
  2. `SUCCESS`, and `token_transfers` show `+amount` of the asset to `payTo`: treat it as settled.
     `settlementId = txId = payTxId` (in `@` format), the payer is the debited account, then go on
     exactly as a normal success (complete, publish, 200).
  3. Found with any other result: release, and return 402 with the result.
  4. Still not found: mark the entry `uncertain` (keeping the generated report) and return 502
     `PAYMENT_STATUS_UNKNOWN`, with a message saying that retrying the same request with the
     same payment is safe.
- A later request with the same payment key whose state is `uncertain`, or `reserved` and older than
  120 s (the process died mid-flight):
  - Look up `payTxId` on the mirror. If it settled: complete with the stored report (generate one if
    none is stored), publish, return 200. If it failed: release, then proceed as a fresh request. If
    it is still unknown: 409 `PAYMENT_PENDING`.
  - A different body hash is still 409 `PAYMENT_REUSED`.
- Tests:
  - Settle throws, the mirror says SUCCESS: 200 and the event is published.
  - Settle throws, mirror 404 five times: 502, then a retry once the mirror reports SUCCESS returns
    200 with the stored report, and no second settle call.
  - Settle throws, the mirror says a failed result: 402, released.
  - A stale reservation is recovered.
  - The transfer amount doesn't match: not treated as settled.

## Part F: scripts (write them; do NOT run any that submits a transaction)
Put these in `apps/api/scripts/`, run with `tsx`, loading the root `.env` via `dotenv` or
`node --env-file`. Each prints a HashScan link and never prints the key.
- `verify-operator.ts` (read-only, mirror only):
  - Prints the operator's HBAR balance and whether the key in `.env` matches the account's public
    key on the mirror (compare the public key from `PrivateKey`, in raw hex, with `key.key`).
  - Prints whether the account is associated with USDC `0.0.429274`.
- `create-topic.ts`:
  - Refuses if `HCS_TOPIC_ID` is already set, unless `--force`.
  - Creates the topic with submit key = operator public key, no admin key, memo
    `sentinel audit log v0.1.0`.
  - Prints the ID, and only writes `HCS_TOPIC_ID=` into `.env` when run with `--write-env`.
- `associate-usdc.ts`:
  - A `TokenAssociateTransaction` for the operator and `0.0.429274`.
  - Exits 0 without submitting if the mirror already shows the association.
- `hcs-smoke.ts --topic <id>`:
  - Publishes one event of each of the four types (EXAMPLE data, `requestId` prefixed
    `smoketest-`), then reads them back via `readTopicEvents` and asserts they are schema-valid and
    equal.
  - **Refuses to run against `HCS_TOPIC_ID`** (the production audit log) unless `--i-know` is
    passed.
- Add an `apps/api` script `pnpm --filter @sentinel/api run script <name>`, or document the exact
  commands in a comment at the top of each file.

## Acceptance checks
From the repo root these all exit 0: `pnpm install` (and better-sqlite3 loads), `pnpm lint`,
`pnpm typecheck`, `pnpm test`, `pnpm --filter @sentinel/web build`. All new tests pass offline.

Also run these two by hand:
- `verify-operator.ts` with no `.env`. It must fail with a clear message.
- Start the API with no operator or topic. It must still start, and `/health` and sample mode must
  work.

## Do not
- Do not touch `shared/` (JSON schemas and fixtures), `apps/web`, `PLAN.md` or `prompts/`.
- Do not create `.env`, print or log key material, run transaction-submitting scripts, or commit.
- Do not build the outside-input purchase client (that's step 3b), MCP or ENS.

## Report
Files changed, test counts, the repo checks, the outputs of the two manual runs, the exact SDK and
mirror shapes you confirmed or that differed, and any deviations.

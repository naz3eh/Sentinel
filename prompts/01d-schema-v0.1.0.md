# Step 1d: freeze the shared schemas at 0.1.0 with the agreed decisions

## Goal
Apply Nazeeh's schema decisions to both JSON schemas, their zod mirrors, the fixtures and the tests.
Bump everything from `0.1.0-draft` to `0.1.0`.

## Repo root
`/Users/naz3eh/code/Sentinel`. Do NOT commit.

## Files to touch
- `shared/check-report.schema.json`, `shared/hcs-event.schema.json`
- `shared/examples/check-report.example.json`, `shared/examples/hcs-events.example.json`
- `packages/shared/src/*.ts`, `packages/shared/test/schemas.test.ts`

## Changes
1. **Version bump**
   - check-report:
     - `$id` → `https://sentinel.local/schemas/check-report/0.1.0.json`
     - `schemaVersion` const → `sentinel.check-report/0.1.0`
     - title → `Sentinel Check Report (0.1.0)`
   - hcs-event:
     - `$id` → `.../hcs-event/0.1.0.json`
     - `v` const → `0.1.0`
     - title → `Sentinel HCS Event (0.1.0)`
   - Mirror all of these in zod constants and in both fixtures.
2. **Native HBAR note.** Update the `token.id` description in check-report so it says: native HBAR is
   `0.0.0` in tokenIn/tokenOut; the pool leg is WHBAR, which is identified inside the quote (`poolId`).
   Keep it to one line.
3. **reportHash.** Add a sentence to the `reportHash` description: it is computed by the Sentinel x402
   layer; the upstream check returns the report without it. No structural change.
   `CheckReportWithoutHash` already exists. Also export a zod schema `CheckReportWithoutHash` (the
   CheckReport schema with `reportHash` omitted, same cross-field rules). This is what Viraz's check
   must return.
4. **Verdict mapping on the check report.** Enforce it in the JSON schema (`allOf` + `if`/`then`) and
   in zod (`superRefine`):
   - `accept` ⇒ `reasonCode` is `OK`.
   - `resize` ⇒ `reasonCode` ∈ {`PRICE_IMPACT_EXCEEDED`, `SLIPPAGE_EXCEEDED`, `INSUFFICIENT_LIQUIDITY`}
     AND `largestPassingSize` is a raw amount, not null.
   - `wait` ⇒ `reasonCode` ∈ {`ORACLE_STALE`, `POOL_STALE`, `ORACLE_DEVIATION`, `QUOTE_FAILED`,
     `KILL_SWITCH`}.
   - Update the `reasonCode` description so it says the mapping is enforced.
   - Apply this to the check report only, not to HCS events.
5. **txId cap.** Set the pattern to `^0\.0\.[0-9]{1,10}@[0-9]{1,12}\.[0-9]{1,9}$` in hcs-event.schema.json
   and zod. In JSON, that is `"^0\\.0\\.[0-9]{1,10}@[0-9]{1,12}\\.[0-9]{1,9}$"`.
6. **Fixture hash.** The bump changes the example report, so recompute its `reportHash` with
   `computeReportHash`. Write the new value into the example report AND into every HCS example event
   that carries the same old hash (`sha256:33dbd2…`). Keep the fixtures labelled EXAMPLE and change
   nothing else in them.

## Tests (add these, and keep every existing test passing)
For both zod and ajv:
- `accept` + `PRICE_IMPACT_EXCEEDED` is rejected.
- `resize` with `largestPassingSize: null` is rejected. `resize` + `ORACLE_STALE` is rejected.
- `wait` + `OK` is rejected.
- A valid `accept`/`OK` variant is accepted. So is a valid `wait`/`ORACLE_STALE` variant with
  `largestPassingSize: null`.
- A `txId` with 13 seconds digits is rejected.
- The example `reportHash` equals `computeReportHash(example)`.
- Update the oversized-event test: `txId` can no longer be used to inflate an event, so use another
  route. If NO schema-valid event can exceed 1024 B, say so, and instead test that `serializeHcsEvent`
  throws on an event built to bypass the type (cast). Report the maximum size you computed.
- `CheckReportWithoutHash` accepts the example minus `reportHash` and rejects it with `reportHash`
  (strict).

## Acceptance checks
From the repo root, each of these must exit 0: `pnpm lint`, `pnpm typecheck`, `pnpm test`,
`pnpm --filter @sentinel/web build`. Also run
`grep -rn "draft" shared packages/shared/src`. It must return nothing, except mentions of JSON Schema
draft 2020-12 (`$schema` / `ajv/dist/2020`).

## Do not
- Do not touch `apps/`, `PLAN.md` or `prompts/`.
- Do not add cross-field rules beyond the ones above.
- Do not commit.

## Report
Files changed, check outputs, the new fixture hash, the HCS max-size finding, and any deviations.

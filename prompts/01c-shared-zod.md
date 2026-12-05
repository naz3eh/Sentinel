# Step 1c — zod mirrors, reportHash, schema test suite

## Goal
Make `packages/shared` the typed, tested mirror of the two DRAFT JSON schemas in `shared/`, plus a
`reportHash` helper. No product logic.

## Repo root
`/Users/naz3eh/code/Sentinel` (pnpm monorepo, TypeScript strict, TS ~6.0, zod ^3, vitest). Do NOT commit.

## Files to touch
- `packages/shared/package.json` — add deps: `canonicalize` (RFC 8785 JCS), and as devDeps
  `ajv` + `ajv-formats` (to test the JSON schemas themselves, draft 2020-12 via `ajv/dist/2020`).
- `packages/shared/src/check-report.ts` — zod schema `CheckReport` + `type CheckReport`.
- `packages/shared/src/hcs-event.ts` — zod schema `HcsEvent` + `type HcsEvent`, `HCS_MAX_BYTES = 1024`,
  `serializeHcsEvent(e): string` that validates, JSON-stringifies and throws if > 1024 UTF-8 bytes.
- `packages/shared/src/report-hash.ts` — `computeReportHash(report)`: drop `reportHash`, canonicalize
  with `canonicalize`, return `'sha256:' + hex(sha256(utf8))` using `node:crypto`. Also
  `withReportHash(reportWithoutHash)` returning the report with the hash set, and
  `verifyReportHash(report): boolean`.
- `packages/shared/src/index.ts` — re-export all of the above (keep `SHARED_VERSION`).
- `packages/shared/test/schemas.test.ts` (and extend vitest include / tsconfig if needed).

## Interfaces to match (source of truth: `shared/check-report.schema.json`, `shared/hcs-event.schema.json`)
- Mirror every field, enum, const, regex pattern, min/max, `additionalProperties: false` (use `.strict()`),
  and `required` exactly. Optional in JSON schema ⇒ `.optional()` in zod.
- `largestPassingSize`: raw amount string or `null`.
- HCS conditional requirements (`allOf`/`if`/`then`): decision ⇒ `verdict`, `action`;
  service_payment ⇒ `settlementId`, `txId`; input_expense ⇒ `txId`; swap_result ⇒ `txId`,
  `expectedOut`, `receivedOut`. Implement with `superRefine` (or a discriminated union — your choice,
  but the inferred type must stay usable).
- Date-times: `z.string().datetime({ offset: true })`.
- Do not invent cross-field rules that the JSON schema lacks (e.g. verdict↔reasonCode mapping) —
  those are an open question.

## Acceptance checks (run them; paste outputs in your report)
Tests must cover, for BOTH the zod mirror AND the JSON schema via ajv:
1. `shared/examples/check-report.example.json` validates.
2. Every event in `shared/examples/hcs-events.example.json` validates.
3. Rejected: token symbol in place of an ID (`tokenIn.id = "HBAR"`), a decimal amount
   (`amountIn = "5000.5"`), a `swap_result` without `receivedOut`, a `decision` without `verdict`,
   an unknown extra property.
4. Every example HCS event serializes to ≤ 1024 bytes; an oversized event makes `serializeHcsEvent` throw.
5. `computeReportHash` is stable under key reordering, and changes when any field changes.
6. Report whether `computeReportHash(example) === example.reportHash`. If it does NOT match, do not edit
   the fixture — make that one test `it.todo`/skip with a comment, and say so prominently in your report
   with the computed value.
Then from repo root: `pnpm install`, `pnpm lint`, `pnpm typecheck`, `pnpm test` all exit 0, and
`pnpm --filter @sentinel/web build` still exits 0.

## Do not
- Do not modify anything under `shared/` (schemas and fixtures are verbatim and frozen), `PLAN.md`,
  `prompts/`, `apps/`.
- Do not add Hedera SDK, x402, MCP or ENS libs. Do not commit. Keep it small and boring.

## Report
Files changed, output summary of each check, the reportHash finding, any deviations.

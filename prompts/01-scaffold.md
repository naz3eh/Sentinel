# Step 1 — Repo scaffold

## Goal
Create a pnpm monorepo for "Sentinel" (a paid pre-trade check service on Hedera) with three
workspaces that install, lint and typecheck cleanly. No product logic yet.

## Repo root
`/home/claude/sentinel` (git already initialised; do NOT commit — the reviewer commits).

## Files to create
- `package.json` (private, `"packageManager": "pnpm@10.28.0"`, engines node >=22), scripts:
  `lint` = `pnpm -r lint`, `typecheck` = `pnpm -r typecheck`, `test` = `pnpm -r --if-present test`,
  `dev:api`, `dev:web`.
- `pnpm-workspace.yaml` → `apps/*`, `packages/*`.
- `tsconfig.base.json`: `strict: true`, `noUncheckedIndexedAccess: true`, `exactOptionalPropertyTypes: false`,
  `target ES2022`, `module/moduleResolution: NodeNext` (web overrides to Bundler), `skipLibCheck: true`.
- `.gitignore` (node_modules, .next, dist, .env, .env.*, !.env.example, .vercel, coverage).
- `.env.example` at root with these keys, empty values and a one-line comment each:
  `HEDERA_NETWORK=testnet`, `HEDERA_OPERATOR_ID`, `HEDERA_OPERATOR_KEY`, `HCS_TOPIC_ID`,
  `SELLER_ACCOUNT_ID`, `X402_FACILITATOR_URL=https://x402.org/facilitator`, `X402_PRICE_USDC=0.01`,
  `USDC_TOKEN_ID`, `WHBAR_TOKEN_ID`, `CHECK_SERVICE_URL`, `MIRROR_NODE_URL=https://testnet.mirrornode.hedera.com`,
  `SEPOLIA_RPC_URL`, `ENS_NAME`, `NEXT_PUBLIC_ENS_NAME`, `NEXT_PUBLIC_API_URL`.
- `.prettierrc` (singleQuote, semi, printWidth 100) and root `eslint.config.mjs` using
  `typescript-eslint` recommended (flat config) for non-Next packages.
- `packages/shared`: name `@sentinel/shared`, `src/index.ts` exporting `export const SHARED_VERSION = '0.0.0';`
  and nothing else. Depend on `zod` (v3 latest). Scripts: `lint` (eslint src), `typecheck` (tsc --noEmit),
  `test` (vitest run --passWithNoTests). Consumed as TS source via `"exports": { ".": "./src/index.ts" }`.
- `apps/api`: name `@sentinel/api`. Hono + `@hono/node-server`, `tsx` for dev. `src/index.ts` with
  `GET /health` returning `{ ok: true, service: 'sentinel-api' }`, port from `PORT` (default 8787).
  Export the Hono `app` from `src/app.ts` so tests can call `app.request()`. One vitest test for /health.
  Scripts: `dev` (tsx watch src/index.ts), `lint`, `typecheck`, `test`.
- `apps/web`: name `@sentinel/web`. Next.js (latest stable, App Router, TypeScript, Tailwind, src dir,
  no turbopack flag needed). Create non-interactively, e.g.
  `pnpm create next-app@latest apps/web --ts --tailwind --eslint --app --src-dir --import-alias "@/*" --use-pnpm --no-turbopack --skip-install --yes`
  then fix package name. Replace the starter page with a plain page saying "Sentinel" and a one-line
  subtitle; remove starter images/SVGs. Set font to Inter via `next/font/google`. Add scripts
  `lint` (next lint or eslint per the generated config) and `typecheck` (tsc --noEmit). Add
  `@sentinel/shared` as a workspace dependency and `transpilePackages: ['@sentinel/shared']` in next config.
  Remove any nested `.git` the generator created.

## Interfaces to match
None yet. Do not create `shared/*.schema.json` or `PLAN.md` — another step owns them.

## Acceptance checks (run them and paste the output in your report)
1. `pnpm install` succeeds from root.
2. `pnpm lint` exits 0.
3. `pnpm typecheck` exits 0.
4. `pnpm test` exits 0 (api /health test passes).
5. `pnpm --filter @sentinel/web build` exits 0.
6. `git status --porcelain` shows no `.env` file and no `node_modules`.

## Do not
- Do not add product logic, x402, Hedera SDK, MCP, shadcn, or ENS libs yet.
- Do not touch `shared/`, `PLAN.md`, `prompts/`.
- Do not commit.
- Keep code small and boring. If a check fails, fix it before reporting.

## Report
List files created, the exact command output summary for each check, and anything you had to deviate on.

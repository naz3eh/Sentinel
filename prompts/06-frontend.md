# Step 6: frontend (apps/web only)

## Goal
The judges' window: one calm page with three panels, read-only. The spec is the
"Frontend: clean, minimal, easy" section of `prompts/00-kickoff.md`: read it first and follow it
(layout, style, states, labels). Build order: **Decisions** and **Books** from HCS first, then
**Discover** with a stubbed ENS resolve.

## Repo
`/Users/naz3eh/code/Sentinel`, a pnpm monorepo. Next.js 16 App Router, React 19 and Tailwind 4
are already in `apps/web`. Read `apps/web/AGENTS.md` before writing Next code: this Next version
has breaking changes, so check `node_modules/next/dist/docs` when unsure. shadcn/ui is optional;
plain Tailwind components are fine if faster. Font: Inter (`@fontsource-variable/inter` is
installed).

## Data (mirror node only, no backend of ours needed for Decisions and Books)
- Topic: `NEXT_PUBLIC_HCS_TOPIC_ID`, default `0.0.11749094`. Network: `NEXT_PUBLIC_HEDERA_NETWORK`,
  default `hedera:testnet`. Mirror: `NEXT_PUBLIC_MIRROR_NODE_URL`, default
  `https://testnet.mirrornode.hedera.com`.
- Use `@sentinel/shared/mirror` (`readTopicEvents`, `hashscanTxUrl`, `hashscanTopicUrl`,
  `hashscanAccountUrl`, `toMirrorTxId`) and `@sentinel/shared/assets` (`assetLabel`,
  `formatAmount`). These are browser-safe. NEVER import the `@sentinel/shared` package index in
  client code, because it pulls in `node:crypto`. If you need a zod schema in the browser, add a new
  browser-safe subpath export to `packages/shared` (package.json `exports` plus a file with no
  `node:` imports). That is the only change allowed outside `apps/web`, and it must keep the
  shared tests passing.
- Events are HCS event v0.1.0 (`shared/hcs-event.schema.json`). Types: `decision`,
  `service_payment`, `input_expense`, `swap_result`. They are linked by `requestId`. Invalid or
  unknown messages are counted and shown in "view raw", never crash the page.
- Fetch on the client with a refresh button. Optional polling every 15s. Show a skeleton while
  loading, a plain error message, and a helpful empty state per panel.

## Decisions panel
- `decision` and `swap_result` events, newest first, grouped by `requestId` when both exist.
- Verdict words and colours: accept green, resize amber, wait/refuse red.
- **Refusals** (`action: "refuse"`, which includes the treasury's `reasonCode: "CHECK_BUDGET"` and
  any wait or resize that the agent did not trade) must say exactly **"No trade, balances
  untouched."**, plus a plain-language reason:
  - map `CHECK_BUDGET` to "Check budget exhausted: the agent could not pay for a fresh check";
  - map `PRICE_IMPACT_EXCEEDED`, `ORACLE_DEVIATION`, `ORACLE_STALE`, `POOL_STALE`,
    `INSUFFICIENT_LIQUIDITY`, `QUOTE_FAILED`, `KILL_SWITCH`, `SWAP_FAILED` and
    `ALLOWANCE_FAILED` similarly;
  - an unknown code shows the code itself.
- **Swaps** (`swap_result`): the HashScan link for `txId`, and expected vs received output with
  units. Use the decimals of the output token, derived from `amount.asset`: input HBAR `0.0.0`
  means output USDC with 6 decimals; input USDC means output HBAR with 8 decimals. Show the
  difference in bps (received vs expected), and the fee in HBAR from `feeTinybars`.
- Click a row to expand: requestId, reportHash (truncated, copy-on-click), policyVersion, time,
  amount with units, counterparty. Plus a "view raw" toggle showing the JSON.

## Books panel
- **Revenue = `service_payment` events with `counterparty.team === false` ONLY.** Show each with
  time, amount with asset label, payer (HashScan account link) and settlement ID (HashScan tx
  link via `settlementId` or `txId`).
- **Team / test traffic** goes in a separate, visually secondary table: `service_payment` with
  `team: true`. The existing live event seq 1 (0.01 USDC in `0.0.5449` from `0.0.11736830`) must
  appear there, labelled by `assetLabel` ("SaucerSwap test USDC (0.0.5449)").
- **Paid inputs**: `input_expense` events. Amounts may be HBAR (`0.0.0`, tinybars). If the event
  carries a USD value you may show it; otherwise show HBAR only. Don't invent prices.
- **Summary**, each line labelled and in its own units, never summing different assets:
  - outside revenue per asset;
  - inputs per asset;
  - network fees (from `swap_result.feeTinybars`);
  - service margin per asset only where revenue and expenses share an asset;
  - trading P&L shown separately from service results (received vs expected per swap is fine).
- Each row links to HashScan.

## Discover panel (after the two above work)
- An input prefilled with `NEXT_PUBLIC_ENS_NAME` (default `sentinel-check.eth`, a placeholder).
- A resolver module `src/lib/ens.ts` with a function
  `resolveSentinel(name): Promise<{endpoint, mcp, price, seller, topic, source: 'stub'|'ens'}>`.
  For now it is a **stub**: it returns values from env (`NEXT_PUBLIC_API_URL`, …), clearly labelled
  "ENS not yet live (stub)". Real Sepolia resolution comes in step 7 through the same function.
- A "Try a check" form (direction, size, limits) that calls
  `POST {NEXT_PUBLIC_API_URL}/v1/check?mode=sample` and shows the report with the verdict front and
  centre: verdict, reason, size, expected output, price impact, oracle deviation, source ages,
  largest passing size, and "view raw". Label it as a "free sample". A paid flow from the browser
  isn't required (no wallet connect). If `NEXT_PUBLIC_API_URL` is unset, show a clear disabled
  state.

## Labels
Show a "testnet" badge. Label historical or fixture data, and live data, as such.

## Tests and fixtures
- Put the pure logic (grouping, revenue vs team split, summaries, reason mapping, output decimals)
  in `src/lib/*.ts`. Add vitest tests in `apps/web/test` with fixture events, each labelled
  EXAMPLE. Add `vitest` to the web devDependencies and a `"test": "vitest run"` script so the root
  `pnpm test` runs them. Fixtures must include:
  - a `CHECK_BUDGET` refusal;
  - a resize refusal;
  - a filled `swap_result` with expected vs received;
  - a team payment;
  - a non-team payment;
  - an HBAR `input_expense`;
  - an invalid message.
- Add a dev-only fixture mode: `?fixtures=1` renders the fixture events instead of the mirror,
  with a visible "EXAMPLE DATA" banner. It's used for the screenshot.

## Verify
- From the root these exit 0: `pnpm lint`, `pnpm typecheck`, `pnpm test`,
  `pnpm --filter @sentinel/web build`.
- Screenshot at 1280px wide:
  - start `next dev` (or `next start` after build) on a free port;
  - capture both the live page (`/`) and `/?fixtures=1` with headless Chrome, Playwright or
    whatever is available;
  - save PNGs to `/private/tmp/claude-501/s/172143841682/scratchpad/web-*.png`;
  - look at them yourself and fix anything ugly or broken;
  - **stop the server afterwards.**

## Do not
- Do not touch `apps/api`, `examples`, `shared/` (JSON schemas), `PLAN.md`, `docs/` or `prompts/`.
- Do not read or create any `.env` file, and do not commit.
- Leave no processes running.

## Report
Files changed, test counts, the checks, the screenshot paths, and anything you couldn't do.

# Deploy: API on Railway, web on Vercel

Both are configured from dashboards; no CLI is needed. Secrets are pasted from your local root
`.env`. **Never** paste buyer or trader keys (`BUYER_*`, `TRADER_*`) into either service. There is
no `MCP_PAYER_*` any more, because the hosted MCP endpoint holds no payer key.

## 1. API on Railway

1. New project → **Deploy from GitHub repo** → `naz3eh/Sentinel` (after the push). Railway reads
   `railway.json` at the repo root:
   - build `pnpm install --frozen-lockfile` (Railpack, Node 22 from `engines`);
   - start `pnpm --filter @sentinel/api start`;
   - health check `/health`.
   Leave **Root Directory** empty (the repo root), because the API imports the workspace package
   `@sentinel/shared`.
2. **Volume:** service → Settings → Volumes → add a volume with mount path **`/data`**. The SQLite
   idempotency store lives there, so a paid check replays correctly after a restart. Run **one
   replica**: SQLite on a volume is single-writer.
3. **Networking:** Settings → Networking → **Generate Domain**. Railway sets `PORT`; the server
   reads it. Note the URL, e.g. `https://sentinel-api-production.up.railway.app`. Call it
   `API_URL` below.
4. **Variables** (Raw Editor). The values come from your local root `.env` unless shown here:

| Variable | Value |
|---|---|
| `HEDERA_NETWORK` | `hedera:testnet` |
| `HEDERA_OPERATOR_ID` | from `.env` (`0.0.11735699`) |
| `HEDERA_OPERATOR_KEY` | from `.env` (secret) |
| `HCS_TOPIC_ID` | `0.0.11749094` |
| `SELLER_ACCOUNT_ID` | from `.env` (empty means the operator) |
| `X402_FACILITATOR_URL` | `https://x402.org/facilitator` |
| `X402_PRICE_USDC` | `0.01` |
| `PAYMENT_USDC_TOKEN_ID` | `0.0.429274` |
| `SWAP_USDC_TOKEN_ID` | `0.0.429274` |
| `WHBAR_TOKEN_ID` | `0.0.15058` |
| `MIRROR_NODE_URL` | `https://testnet.mirrornode.hedera.com` |
| `TEAM_ACCOUNT_IDS` | from `.env` (the test buyer), **plus the trader account(s)** used in the demo, comma-separated |
| `INTERNAL_EVENTS_SECRET` | from `.env` (secret; the trader's `.env.trader` needs the same value) |
| `IDEMPOTENCY_DB_PATH` | **`/data/idempotency.sqlite`** |
| `CHECK_SOURCE` | `live` |
| `CORS_ORIGINS` | your Vercel URL, e.g. `https://sentinel-xyz.vercel.app` (empty allows any origin) |
| `HEDERA_TESTNET_RPC_URL` | optional; empty uses public hashio |

Do **not** set:
- `HCS_SMOKE_TOPIC_ID` (scripts only);
- `SEPOLIA_RPC_URL`, `ENS_NAME`, `NEXT_PUBLIC_*` (web and ENS only);
- `CHECK_SERVICE_URL` (the trader's setting, not the API's);
- any `BUYER_*` / `TRADER_*`.

5. **Check** (from your machine):
   ```sh
   curl -s $API_URL/health
   curl -s -X POST "$API_URL/v1/check?mode=sample" -H 'content-type: application/json' \
     -d '{"direction":"HBAR_TO_USDC","amountIn":"500000000","limits":{"maxPriceImpactBps":100,"maxSlippageBps":50}}'
   curl -s -o /dev/null -w '%{http_code}\n' -X POST $API_URL/v1/check -H 'content-type: application/json' \
     -d '{"direction":"HBAR_TO_USDC","amountIn":"500000000","limits":{"maxPriceImpactBps":100,"maxSlippageBps":50}}'   # 402
   ```
   The deploy log should show `paid mode: 0.01 USDC (0.0.429274) to 0.0.11735699`, the
   `HCS audit log: topic 0.0.11749094` line, and `idempotency store: /data/idempotency.sqlite`.

## 2. Web on Vercel

1. New Project → import `naz3eh/Sentinel`. Set:
   - **Root Directory** `apps/web`, and keep "Include files outside the root directory" on (it
     needs `packages/shared`);
   - Framework Next.js;
   - Install command `pnpm install --frozen-lockfile`;
   - Build command default (`next build`).
2. **Environment variables** (Production). All are public:

| Variable | Value |
|---|---|
| `NEXT_PUBLIC_API_URL` | `API_URL` from Railway |
| `NEXT_PUBLIC_HCS_TOPIC_ID` | `0.0.11749094` |
| `NEXT_PUBLIC_HEDERA_NETWORK` | `hedera:testnet` |
| `NEXT_PUBLIC_MIRROR_NODE_URL` | `https://testnet.mirrornode.hedera.com` |
| `NEXT_PUBLIC_SELLER_ACCOUNT_ID` | `0.0.11735699` |
| `NEXT_PUBLIC_CHECK_PRICE_USDC` | `0.01` |
| `NEXT_PUBLIC_ENS_NAME` | the ENS name from step 7 (leave the default until then) |
| `NEXT_PUBLIC_SEPOLIA_RPC_URL` | optional public Sepolia RPC (never a keyed URL; empty uses publicnode) |

3. After the first deploy, copy the Vercel URL into Railway's `CORS_ORIGINS` and redeploy the API.
4. **Check:** open the URL in a clean browser. Decisions and Books load from the mirror, and "Run
   free check" returns a live testnet report.

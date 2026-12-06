# Buy a Sentinel check with your own account

Sentinel sells one pre-trade check (HBAR/USDC on SaucerSwap) for a small USDC fee, paid over
[x402](https://x402.org) on Hedera testnet. This folder is a standalone client: copy it anywhere,
`npm install`, and pay with your own testnet account.

Everything here is **testnet only**. A check costs 0.01 USDC by default, and the script refuses to
pay more than `MAX_PRICE_USDC`.

## 1. Create a testnet account

Go to [portal.hedera.com](https://portal.hedera.com), create a **testnet** account with an
**ECDSA** key, and note the account ID (`0.0.x`) and the private key (hex or DER).

## 2. Associate USDC

Hedera accounts must be associated with a token before they can hold it. On testnet, Sentinel is
paid in **SaucerSwap's test USDC `0.0.5449`** (not Circle's `0.0.429274`: Circle's testnet faucet
did not deliver for us, and Circle USDC has no SaucerSwap testnet pool). If your account has
unlimited automatic associations (the portal default for new accounts), the swap in step 3
associates it for you. Otherwise, after step 4 (the `.env` file), run:

```sh
npm run associate
```

`associate-usdc.ts` checks the mirror node first and only submits a `TokenAssociateTransaction`
(a tiny HBAR fee) if the account is not associated yet.

## 3. Get test USDC (0.0.5449)

Swap some test HBAR for USDC at [testnet.saucerswap.finance](https://testnet.saucerswap.finance):
connect a wallet holding your testnet account, swap HBAR → USDC, and check that the token you
receive is **`0.0.5449`**. A few HBAR is plenty: the test pool prices HBAR far above market
(about 2.4 USDC per HBAR), and one check costs 0.01.

## 4. Fill in `.env`

```sh
cp .env.example .env
```

```sh
BUYER_ACCOUNT_ID=0.0.1234567
BUYER_KEY=<your private key>
SENTINEL_URL=http://localhost:8787
MAX_PRICE_USDC=0.05
```

`.env` stays in this folder and is git-ignored. The scripts read only this file. Your key is used
locally to sign one USDC transfer and is never sent or printed.

## 5. Buy a check

```sh
npm install
npm run buy
```

The default request is HBAR_TO_USDC, 100 HBAR, max price impact 100 bps (1%), slippage 50 bps.
Override it with flags:

```sh
npm run buy -- --amount-hbar 50000
npm run buy -- --direction USDC_TO_HBAR --amount-usdc 25
npm run buy -- --json        # the raw JSON response
npm run buy -- --replay      # re-send the last paid request with the same payment: same result, no new charge
```

Expected output:

```text
paying 0.01 USDC to 0.0.<seller> on hedera:testnet from 0.0.<you>
verdict:      ACCEPT (OK)
reason:       <one-sentence explanation>
settlementId: 0.0.<feePayer>@<seconds>.<nanos>
HashScan:     https://hashscan.io/testnet/transaction/0.0.<feePayer>-<seconds>-<nanos>
payer:        0.0.<you>
reportHash:   sha256:<64 hex>
```

Common errors:

- `BUYER_ACCOUNT_ID and BUYER_KEY not set`: fill in `.env` (step 4).
- `... is not associated with USDC 0.0.5449`: run `npm run associate` (step 2).
- `... does not hold enough testnet USDC`: swap HBAR for 0.0.5449 on SaucerSwap testnet (step 3).
- `refused to pay: ...`: the server asked for something other than at most `MAX_PRICE_USDC` USDC
  (`0.0.5449`) on `hedera:testnet`. Nothing was signed.

## 6. Calling it over MCP

Sentinel also serves an MCP endpoint (Streamable HTTP, stateless) at `<SENTINEL_URL>/mcp` with one
tool, `sentinel_check`. Its inputs are `direction`, `amountIn` (a whole-number string in the input
token's smallest unit: 100 HBAR = `"10000000000"`), `limits` (`maxPriceImpactBps`,
`maxSlippageBps`, optional `maxOracleDeviationBps`, `maxSourceAgeSeconds`), optional `requestId`,
and optional `mode: "sample"`.

```ts
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';

const client = new Client({ name: 'my-agent', version: '1.0.0' });
await client.connect(new StreamableHTTPClientTransport(new URL('http://localhost:8787/mcp')));
const result = await client.callTool({
  name: 'sentinel_check',
  arguments: {
    direction: 'HBAR_TO_USDC',
    amountIn: '10000000000', // 100 HBAR
    limits: { maxPriceImpactBps: 100, maxSlippageBps: 50 },
    mode: 'sample', // drop this for a paid check
  },
});
console.log(result.content); // verdict line, key numbers, reportHash, settlementId
await client.close();
```

(`npm install @modelcontextprotocol/client` first; it is not a dependency of this folder.)

Note: the hosted MCP server pays with **Sentinel's own** payer account, so those checks are
Sentinel's team traffic, not yours. If the server has no payer configured, the tool returns a free
sample and says so on its first line. To pay with **your own** account, use the REST flow above
(`npm run buy`).

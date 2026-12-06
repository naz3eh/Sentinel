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

Hedera accounts must be associated with a token before they can hold it. Sentinel is paid in
**Circle USDC `0.0.429274`** on testnet. If your account has unlimited automatic associations (the
portal default for new ECDSA accounts), the faucet transfer in step 3 associates it for you.
Otherwise, after step 4 (the `.env` file), run:

```sh
npm run associate
```

`associate-usdc.ts` checks the mirror node first and only submits a `TokenAssociateTransaction`
(a tiny HBAR fee) if the account is not associated yet.

## 3. Get test USDC

Open [faucet.circle.com](https://faucet.circle.com), select **Hedera Testnet**, and paste your
`0.0.x` account ID (not the EVM address). Check on HashScan that **`0.0.429274`** arrived; the
faucet can take a few minutes, and it is rate-limited.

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
- `... is not associated with USDC 0.0.429274`: run `npm run associate` (step 2).
- `... does not hold enough testnet USDC`: use the Circle faucet (step 3).
- `refused to pay: ...`: the server asked for something other than at most `MAX_PRICE_USDC` USDC
  (`0.0.429274`) on `hedera:testnet`. Nothing was signed.

## 6. Calling it over MCP

Sentinel also serves an MCP endpoint (Streamable HTTP, stateless) at `<SENTINEL_URL>/mcp` with one
tool, `sentinel_check`. **You pay with your own account**, using the official
[x402 MCP transport](https://github.com/x402-foundation/x402/blob/main/specs/transports-v2/mcp.md); the
hosted server holds no payer key and never spends its own funds.

```sh
npm run buy:mcp
npm run buy:mcp -- --amount-hbar 50000
npm run buy:mcp -- --json    # the raw tool result
```

`buy-a-check-mcp.ts` reads the same `.env` (steps 1 to 4) and applies the same spend guard as
`npm run buy`. What happens:

1. It calls `sentinel_check` without payment. The result has `isError: true` and the x402
   `PaymentRequired` terms in `structuredContent` (the same terms as the REST 402; the same JSON is
   in `content[0].text`).
2. It checks the terms (network `hedera:testnet`, scheme `exact`, asset USDC `0.0.429274`, amount at
   most `MAX_PRICE_USDC`) and your USDC balance, then signs one USDC transfer with `@x402/hedera`.
3. It calls the tool again with the signed `PaymentPayload` in `params._meta["x402/payment"]`.
   Sentinel verifies and settles it exactly like the REST flow and returns the report, with the
   settlement in `_meta["x402/payment-response"]`.

It prints the same lines as `npm run buy` (verdict, settlementId, HashScan link, payer,
reportHash). The client is `createx402MCPClient` from `@x402/mcp`, so any MCP agent can do the same:

```ts
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createClientHederaSigner } from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import { createx402MCPClient } from '@x402/mcp';

const signer = createClientHederaSigner(accountId, privateKey, { network: 'hedera:testnet' });
const client = createx402MCPClient({
  name: 'my-agent',
  version: '1.0.0',
  schemes: [{ network: 'hedera:testnet', client: new ExactHederaScheme(signer) }],
  autoPayment: true,
  onPaymentRequested: ({ paymentRequired }) => /* check the terms */ true,
});
await client.connect(new StreamableHTTPClientTransport(new URL('http://localhost:8787/mcp')));
const result = await client.callTool('sentinel_check', {
  direction: 'HBAR_TO_USDC',
  amountIn: '10000000000', // 100 HBAR, in the input token's smallest unit
  limits: { maxPriceImpactBps: 100, maxSlippageBps: 50 },
});
console.log(result.structuredContent, result.paymentResponse?.transaction);
await client.close();
```

Tool inputs: `direction`, `amountIn` (a whole-number string in the input token's smallest unit:
100 HBAR = `"10000000000"`), `limits` (`maxPriceImpactBps`, `maxSlippageBps`, optional
`maxOracleDeviationBps`, `maxSourceAgeSeconds`), optional `requestId`, and optional
`mode: "sample"` for a free, unpaid sample (labelled `SAMPLE MODE` on its first line).

Re-sending the same payment for the same request returns the stored result without a second
charge. Re-using a payment for a different request is refused with a tool error ("payment already
used for a different request").

// Buy one Sentinel pre-trade check over MCP, paying with YOUR OWN Hedera testnet account.
//
//   npm run buy:mcp                         # 100 HBAR -> USDC, 1% max impact, 0.5% slippage
//   npm run buy:mcp -- --amount-hbar 50000
//   npm run buy:mcp -- --direction USDC_TO_HBAR --amount-usdc 25
//   npm run buy:mcp -- --json               # print the raw tool result
//
// Uses the official x402 MCP transport (@x402/mcp) over Streamable HTTP at {SENTINEL_URL}/mcp:
//   1. call sentinel_check without payment: the result is isError with the PaymentRequired terms;
//   2. check the terms (network hedera:testnet, scheme exact, asset USDC 0.0.429274, payTo from the
//      terms, amount at most MAX_PRICE_USDC) and the USDC balance, then sign with @x402/hedera;
//   3. call again with the PaymentPayload in _meta["x402/payment"]. The result carries the report
//      and _meta["x402/payment-response"] (the settlement).
//
// SPENDS TESTNET USDC (0.01 by default). Your key never leaves this machine and is never printed.
// Reads ONLY ./.env next to this file, like buy-a-check.ts (same variables, same spend guard).
import { pathToFileURL } from 'node:url';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { PaymentRequirements } from '@x402/core/types';
import { createClientHederaSigner } from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/client';
import { createx402MCPClient, type x402MCPToolCallResult } from '@x402/mcp';
import {
  NETWORK,
  USDC,
  USDC_DECIMALS,
  UserError,
  formatResult,
  fromRawUnits,
  guardRequirement,
  insufficientHelp,
  notAssociatedHelp,
  parseArgs,
  readEnv,
  usdcBalance,
} from './buy-a-check.js';

export const MCP_TOOL_NAME = 'sentinel_check';

const textOf = (r: { content: unknown }): string =>
  ((r.content as { type: string; text?: string }[] | undefined) ?? [])
    .filter((c) => c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n');

/** Pure: the paid tool result as the lines this script prints. Throws on a bad shape. */
export function formatMcpResult(r: Pick<x402MCPToolCallResult, 'structuredContent'>): string {
  return formatResult(r.structuredContent);
}

async function main(): Promise<void> {
  const cli = parseArgs(process.argv.slice(2));
  if (cli.replay)
    throw new UserError('--replay is only for the REST flow (npm run buy -- --replay)');
  const env = readEnv();

  const refusals: string[] = [];
  const guard = (r: PaymentRequirements): boolean => {
    const g = guardRequirement(r, env.maxPriceRaw);
    if (!g.ok) refusals.push(g.reason);
    return g.ok;
  };
  const signer = createClientHederaSigner(env.accountId, env.key, { network: NETWORK });
  const client = createx402MCPClient({
    name: 'sentinel-buy-a-check-mcp',
    version: '0.1.0',
    schemes: [{ network: NETWORK, client: new ExactHederaScheme(signer) }],
    // Spend controls: only USDC on testnet, at most MAX_PRICE_USDC per payment.
    spendControls: {
      maxAmountPerPayment: false,
      allowedAssets: [{ network: NETWORK, asset: USDC, maxAmountPerPayment: env.maxPriceRaw }],
    },
    // Policy: the full guard, recording why anything was refused.
    policies: [(_v, reqs) => reqs.filter(guard)],
    autoPayment: true,
    // Step 2: look at the terms before anything is signed.
    onPaymentRequested: async ({ paymentRequired }) => {
      const r = paymentRequired.accepts.find((a) => guardRequirement(a, env.maxPriceRaw).ok);
      if (!r) {
        paymentRequired.accepts.forEach(guard);
        if (refusals.length === 0) refusals.push('the server offered no payment terms');
        return false;
      }
      console.error(
        `paying ${fromRawUnits(r.amount, USDC_DECIMALS)} USDC to ${r.payTo} on ${r.network} from ${env.accountId}`,
      );
      const bal = await usdcBalance(env.accountId);
      if (bal === 'not-associated') {
        refusals.push(notAssociatedHelp(env.accountId));
        return false;
      }
      if (typeof bal === 'bigint' && bal < BigInt(r.amount)) {
        refusals.push(insufficientHelp(env.accountId, r.amount));
        return false;
      }
      return true;
    },
  });

  const url = new URL(`${env.sentinelUrl}/mcp`);
  const args = {
    direction: cli.direction,
    amountIn: cli.amountIn,
    limits: { maxPriceImpactBps: 100, maxSlippageBps: 50 },
  };
  let result: x402MCPToolCallResult;
  try {
    await client.connect(new StreamableHTTPClientTransport(url));
    result = await client.callTool(MCP_TOOL_NAME, args, { timeout: 120_000 });
  } catch (err) {
    const msg = String(err);
    if (refusals.length > 0) throw new UserError(`refused to pay: ${refusals[0]}`);
    if (/spendControls/.test(msg)) {
      throw new UserError(
        `refused to pay: the terms ask for something other than at most ${fromRawUnits(env.maxPriceRaw, USDC_DECIMALS)} USDC (${USDC}) on ${NETWORK}`,
      );
    }
    if (/fetch failed|ECONNREFUSED|ENOTFOUND/.test(msg)) {
      throw new UserError(`could not reach ${url.href}. Is the Sentinel API running?`);
    }
    throw err;
  } finally {
    await client.close().catch(() => {});
  }

  if (cli.json) {
    console.log(JSON.stringify(result, null, 2));
    if (result.isError) process.exitCode = 1;
    return;
  }
  if (result.isError) {
    const why = textOf(result).replace(/[\u0000-\u001f\u007f]+/g, ' ');
    throw new UserError(
      `${result.paymentMade ? 'the paid call failed' : 'the call failed'}: ${why.slice(0, 400)}`,
    );
  }
  console.log(formatMcpResult(result));
  if (result.paymentResponse) {
    console.log(
      `settled:      ${result.paymentResponse.success ? 'yes' : 'no'} (x402/payment-response)`,
    );
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((err: unknown) => {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}

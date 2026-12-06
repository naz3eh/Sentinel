// Buy one Sentinel pre-trade check with YOUR OWN Hedera testnet account, over x402.
//
//   npm install
//   cp .env.example .env    # then fill it in
//   npm run buy             # 100 HBAR -> USDC, 1% max impact, 0.5% slippage
//   npm run buy -- --amount-hbar 50000
//   npm run buy -- --direction USDC_TO_HBAR --amount-usdc 25
//   npm run buy -- --json   # print the raw response
//   npm run buy -- --replay # re-send the last paid request with the SAME payment (no new charge)
//
// SPENDS TESTNET USDC: one check costs what the server asks (0.01 USDC by default). Before it signs
// anything the script checks the 402: network hedera:testnet, scheme exact, asset USDC 0.0.429274,
// amount at most MAX_PRICE_USDC. Anything else is refused. Your key never leaves this machine and is
// never printed: only a signed transfer is sent, and the facilitator submits it.
//
// Reads ONLY ./.env next to this file (BUYER_ACCOUNT_ID, BUYER_KEY, SENTINEL_URL, MAX_PRICE_USDC).
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PrivateKey } from '@hiero-ledger/sdk';
import { x402Client } from '@x402/core/client';
import { wrapFetchWithPayment } from '@x402/fetch';
import { createClientHederaSigner } from '@x402/hedera';
import { ExactHederaScheme } from '@x402/hedera/exact/client';

export const NETWORK = 'hedera:testnet';
/** Circle USDC on Hedera testnet: what Sentinel takes (get it at faucet.circle.com). */
export const USDC = '0.0.429274';
export const USDC_DECIMALS = 6;
export const HBAR_DECIMALS = 8;
export const MIRROR_URL = 'https://testnet.mirrornode.hedera.com';
export const CIRCLE_FAUCET = 'https://faucet.circle.com';
export const DEFAULT_SENTINEL_URL = 'http://localhost:8787';
export const DEFAULT_MAX_PRICE_USDC = '0.05';

const ENV_PATH = fileURLToPath(new URL('./.env', import.meta.url));
const ENTITY_ID = /^0\.0\.[0-9]+$/;
const TX_ID = /^0\.0\.[0-9]+@[0-9]+\.[0-9]+$/;

export class UserError extends Error {}

/** Decimal string -> raw integer units, string math only. `toRawUnits('0.05', 6) === '50000'`. */
export function toRawUnits(decimal: string, decimals: number): string {
  const m = /^([0-9]+)(?:\.([0-9]+))?$/.exec(decimal.trim());
  if (!m) throw new UserError(`"${decimal}" is not a plain decimal number`);
  const frac = m[2] ?? '';
  if (frac.length > decimals) {
    throw new UserError(`"${decimal}" has more than ${decimals} decimal places`);
  }
  const raw = ((m[1] ?? '') + frac.padEnd(decimals, '0')).replace(/^0+/, '');
  if (raw === '') throw new UserError(`"${decimal}" must be greater than zero`);
  return raw;
}

/** Raw integer units -> decimal string. `fromRawUnits('10000', 6) === '0.01'`. */
export function fromRawUnits(raw: string, decimals: number): string {
  const s = BigInt(raw)
    .toString()
    .padStart(decimals + 1, '0');
  const frac = s.slice(s.length - decimals).replace(/0+$/, '');
  const whole = s.slice(0, s.length - decimals);
  return frac ? `${whole}.${frac}` : whole;
}

/** DER hex (starts with 30) or raw ECDSA hex, with or without 0x. Errors never include the key. */
export function parseKey(raw: string): PrivateKey {
  const text = raw.trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]+$/.test(text)) throw new UserError('BUYER_KEY is not hex (value not shown)');
  try {
    return text.length > 64 && text.startsWith('30')
      ? PrivateKey.fromStringDer(text)
      : PrivateKey.fromStringECDSA(text);
  } catch {
    throw new UserError('BUYER_KEY is not a valid ECDSA or DER private key (value not shown)');
  }
}

export type GuardResult = { ok: true } | { ok: false; reason: string };

/**
 * Pure check of one x402 payment requirement before anything is signed: testnet, exact scheme,
 * USDC 0.0.429274, and an amount of at most `maxPriceRaw` (raw USDC units).
 */
export function guardRequirement(
  r: { network: string; scheme: string; asset: string; amount: string; payTo: string },
  maxPriceRaw: string,
): GuardResult {
  if (r.network !== NETWORK)
    return { ok: false, reason: `network is ${r.network}, not ${NETWORK}` };
  if (r.scheme !== 'exact') return { ok: false, reason: `scheme is ${r.scheme}, not exact` };
  if (r.asset !== USDC) return { ok: false, reason: `asset is ${r.asset}, not USDC ${USDC}` };
  if (!/^[0-9]{1,30}$/.test(r.amount) || BigInt(r.amount) <= 0n) {
    return { ok: false, reason: `amount "${r.amount}" is not a positive whole number` };
  }
  if (BigInt(r.amount) > BigInt(maxPriceRaw)) {
    return {
      ok: false,
      reason: `price ${fromRawUnits(r.amount, USDC_DECIMALS)} USDC is above MAX_PRICE_USDC ${fromRawUnits(maxPriceRaw, USDC_DECIMALS)}`,
    };
  }
  if (!ENTITY_ID.test(r.payTo)) return { ok: false, reason: `payTo ${r.payTo} is not 0.0.N` };
  return { ok: true };
}

/** `0.0.X@s.n` -> `0.0.X-s-n` (the mirror node and HashScan format). */
export function toMirrorTxId(id: string): string {
  const m = /^(0\.0\.[0-9]+)@([0-9]+)\.([0-9]+)$/.exec(id);
  if (!m) throw new Error(`"${id}" is not a Hedera transaction ID`);
  return `${m[1]}-${m[2]}-${m[3]}`;
}

export const hashscanTxUrl = (txId: string): string =>
  `https://hashscan.io/testnet/transaction/${toMirrorTxId(txId)}`;

interface PaidResponse {
  report: { verdict: string; reasonCode: string; reason: string; reportHash: string };
  settlement: { settlementId: string; payer: string };
}

function asPaidResponse(body: unknown): PaidResponse {
  const b = body as Partial<PaidResponse> | null;
  const r = b?.report;
  const s = b?.settlement;
  const ok =
    !!r &&
    !!s &&
    ['accept', 'resize', 'wait'].includes(r.verdict) &&
    typeof r.reasonCode === 'string' &&
    /^[A-Z_]{1,40}$/.test(r.reasonCode) &&
    typeof r.reason === 'string' &&
    r.reason.length <= 280 &&
    typeof r.reportHash === 'string' &&
    /^sha256:[0-9a-f]{64}$/.test(r.reportHash) &&
    typeof s.settlementId === 'string' &&
    TX_ID.test(s.settlementId) &&
    typeof s.payer === 'string' &&
    /^(0\.0\.[0-9]+)?$/.test(s.payer);
  if (!ok) throw new Error('Sentinel returned a response in an unexpected shape');
  return b as PaidResponse;
}

/** Pure: the paid /v1/check response as the lines this script prints. Throws on a bad shape. */
export function formatResult(body: unknown): string {
  const { report, settlement } = asPaidResponse(body);
  const reason = report.reason.replace(/[\u0000-\u001f\u007f]+/g, ' ');
  return [
    `verdict:      ${report.verdict.toUpperCase()} (${report.reasonCode})`,
    `reason:       ${reason}`,
    `settlementId: ${settlement.settlementId}`,
    `HashScan:     ${hashscanTxUrl(settlement.settlementId)}`,
    `payer:        ${settlement.payer || '(not reported)'}`,
    `reportHash:   ${report.reportHash}`,
  ].join('\n');
}

export interface CliOptions {
  direction: 'HBAR_TO_USDC' | 'USDC_TO_HBAR';
  amountIn: string;
  json: boolean;
  replay: boolean;
}

/** Where the last paid request is saved for --replay (gitignored; holds no key material). */
const LAST_PAYMENT_PATH = new URL('./.last-payment.json', import.meta.url);

interface SavedPayment {
  url: string;
  body: string;
  paymentSignature: string;
}

/**
 * Re-send the last paid request with the same PAYMENT-SIGNATURE. Sentinel recognises the payment
 * and returns the stored result (X-Sentinel-Replay: true) without settling again, so this costs
 * nothing. No key is needed.
 */
async function replay(json: boolean): Promise<void> {
  if (!existsSync(LAST_PAYMENT_PATH))
    throw new UserError('nothing to replay: run a paid check first');
  const saved = JSON.parse(readFileSync(LAST_PAYMENT_PATH, 'utf8')) as SavedPayment;
  const res = await fetch(saved.url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'PAYMENT-SIGNATURE': saved.paymentSignature },
    body: saved.body,
    signal: AbortSignal.timeout(30_000),
  });
  const text = await res.text();
  console.error(
    `replay: HTTP ${res.status}, X-Sentinel-Replay: ${res.headers.get('X-Sentinel-Replay') ?? 'absent'}`,
  );
  if (json || res.status !== 200) {
    console.log(text);
    if (res.status !== 200) process.exitCode = 1;
    return;
  }
  console.log(formatResult(JSON.parse(text)));
}

/** Parse CLI flags into the request. Default: HBAR_TO_USDC, 100 HBAR. */
export function parseArgs(argv: string[]): CliOptions {
  const get = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    if (i >= 0) return argv[i + 1];
    return argv.find((a) => a.startsWith(`${name}=`))?.slice(name.length + 1);
  };
  const direction = get('--direction') ?? 'HBAR_TO_USDC';
  if (direction !== 'HBAR_TO_USDC' && direction !== 'USDC_TO_HBAR') {
    throw new UserError('--direction must be HBAR_TO_USDC or USDC_TO_HBAR');
  }
  const hbar = get('--amount-hbar');
  const usdc = get('--amount-usdc');
  let amountIn: string;
  if (direction === 'HBAR_TO_USDC') {
    if (usdc !== undefined) throw new UserError('use --amount-hbar with HBAR_TO_USDC');
    amountIn = toRawUnits(hbar ?? '100', HBAR_DECIMALS);
  } else {
    if (hbar !== undefined) throw new UserError('use --amount-usdc with USDC_TO_HBAR');
    amountIn = toRawUnits(usdc ?? '10', USDC_DECIMALS);
  }
  return { direction, amountIn, json: argv.includes('--json'), replay: argv.includes('--replay') };
}

export interface Env {
  accountId: string;
  key: PrivateKey;
  sentinelUrl: string;
  maxPriceRaw: string;
}

/** Read ./.env (only that file) and validate it. Errors never include the key. */
export function readEnv(): Env {
  if (existsSync(ENV_PATH)) process.loadEnvFile(ENV_PATH);
  const accountId = process.env.BUYER_ACCOUNT_ID?.trim() ?? '';
  const rawKey = process.env.BUYER_KEY ?? '';
  const missing = [!accountId && 'BUYER_ACCOUNT_ID', !rawKey.trim() && 'BUYER_KEY'].filter(Boolean);
  if (missing.length > 0) {
    throw new UserError(
      `${missing.join(' and ')} not set. Copy .env.example to .env in ${fileURLToPath(new URL('.', import.meta.url))} and fill it in.`,
    );
  }
  if (!ENTITY_ID.test(accountId)) {
    throw new UserError(`BUYER_ACCOUNT_ID must look like 0.0.1234567 (got "${accountId}")`);
  }
  const sentinelUrl = (process.env.SENTINEL_URL?.trim() || DEFAULT_SENTINEL_URL).replace(
    /\/+$/,
    '',
  );
  try {
    new URL(sentinelUrl);
  } catch {
    throw new UserError(`SENTINEL_URL is not a URL: "${sentinelUrl}"`);
  }
  const maxPriceRaw = toRawUnits(
    process.env.MAX_PRICE_USDC?.trim() || DEFAULT_MAX_PRICE_USDC,
    USDC_DECIMALS,
  );
  return { accountId, key: parseKey(rawKey), sentinelUrl, maxPriceRaw };
}

/** USDC balance from the mirror node, or 'not-associated'. Undefined if the mirror can't answer. */
export async function usdcBalance(
  accountId: string,
): Promise<bigint | 'not-associated' | undefined> {
  try {
    const res = await fetch(`${MIRROR_URL}/api/v1/accounts/${accountId}/tokens?token.id=${USDC}`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return undefined;
    const j = (await res.json()) as { tokens?: { token_id: string; balance: number }[] };
    const t = (j.tokens ?? []).find((x) => x.token_id === USDC);
    return t ? BigInt(t.balance) : 'not-associated';
  } catch {
    return undefined;
  }
}

export const notAssociatedHelp = (id: string) =>
  `${id} is not associated with USDC ${USDC}. Run: npm run associate`;
export const insufficientHelp = (id: string, need?: string) =>
  `${id} does not hold enough testnet USDC${need ? ` (needs ${fromRawUnits(need, USDC_DECIMALS)})` : ''}. ` +
  `Get some at ${CIRCLE_FAUCET}: choose Hedera Testnet and paste ${id} (the 0.0.x ID, not the EVM address).`;

async function main(): Promise<void> {
  const cli = parseArgs(process.argv.slice(2));
  if (cli.replay) return replay(cli.json);
  const env = readEnv();

  const refusals: string[] = [];
  const signer = createClientHederaSigner(env.accountId, env.key, { network: NETWORK });
  const client = new x402Client()
    .register(NETWORK, new ExactHederaScheme(signer))
    // Spend controls: only USDC on testnet, at most MAX_PRICE_USDC per payment.
    .setSpendControls({
      maxAmountPerPayment: false,
      allowedAssets: [{ network: NETWORK, asset: USDC, maxAmountPerPayment: env.maxPriceRaw }],
    })
    // Policy: the full guard, recording why anything was refused.
    .registerPolicy((_v, reqs) =>
      reqs.filter((r) => {
        const g = guardRequirement(r, env.maxPriceRaw);
        if (!g.ok) refusals.push(g.reason);
        return g.ok;
      }),
    )
    // Last stop before signing: association and balance, from the mirror node.
    .onBeforePaymentCreation(async ({ selectedRequirements: r }) => {
      const g = guardRequirement(r, env.maxPriceRaw);
      if (!g.ok) {
        refusals.push(g.reason);
        return { abort: true, reason: g.reason };
      }
      console.error(
        `paying ${fromRawUnits(r.amount, USDC_DECIMALS)} USDC to ${r.payTo} on ${r.network} from ${env.accountId}`,
      );
      const bal = await usdcBalance(env.accountId);
      if (bal === 'not-associated') {
        refusals.push(notAssociatedHelp(env.accountId));
        return { abort: true, reason: 'not associated' };
      }
      if (typeof bal === 'bigint' && bal < BigInt(r.amount)) {
        refusals.push(insufficientHelp(env.accountId, r.amount));
        return { abort: true, reason: 'insufficient USDC' };
      }
      return undefined;
    });
  // Record the payment header we send, so --replay can re-send the exact same payment.
  let sentPayment: string | undefined;
  const recordingFetch: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    sentPayment = req.headers.get('PAYMENT-SIGNATURE') ?? sentPayment;
    return fetch(req);
  };
  const pay = wrapFetchWithPayment(recordingFetch, client);

  const body = {
    direction: cli.direction,
    amountIn: cli.amountIn,
    limits: { maxPriceImpactBps: 100, maxSlippageBps: 50 },
  };
  let res: Response;
  try {
    res = await pay(`${env.sentinelUrl}/v1/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(90_000),
    });
  } catch (err) {
    const msg = String(err);
    if (refusals.length > 0) throw new UserError(`refused to pay: ${refusals[0]}`);
    if (/spendControls/.test(msg)) {
      throw new UserError(
        `refused to pay: the 402 asks for something other than at most ${fromRawUnits(env.maxPriceRaw, USDC_DECIMALS)} USDC (${USDC}) on ${NETWORK}`,
      );
    }
    if (/fetch failed|ECONNREFUSED|ENOTFOUND/.test(msg)) {
      throw new UserError(`could not reach ${env.sentinelUrl}. Is the Sentinel API running?`);
    }
    throw err;
  }

  const text = await res.text();
  if (res.status === 200 && sentPayment) {
    const saved: SavedPayment = {
      url: `${env.sentinelUrl}/v1/check`,
      body: JSON.stringify(body),
      paymentSignature: sentPayment,
    };
    writeFileSync(LAST_PAYMENT_PATH, JSON.stringify(saved));
  }
  if (cli.json) {
    console.log(text);
    if (res.status !== 200) process.exitCode = 1;
    return;
  }
  if (res.status === 200) {
    console.log(formatResult(JSON.parse(text)));
    return;
  }
  let code = '';
  let message = '';
  try {
    const j = JSON.parse(text) as { error?: unknown; message?: unknown };
    code = typeof j.error === 'string' ? j.error : '';
    message = typeof j.message === 'string' ? j.message : '';
  } catch {
    // not JSON
  }
  if (res.status === 402) {
    if (/insufficient/i.test(code)) throw new UserError(insufficientHelp(env.accountId));
    if (/associat/i.test(code)) throw new UserError(notAssociatedHelp(env.accountId));
    throw new UserError(
      `the payment was not accepted${code ? `: ${code}` : ''}. Nothing was charged.`,
    );
  }
  throw new UserError(
    `Sentinel answered HTTP ${res.status} ${code}${message ? `: ${message}` : ''}`,
  );
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  main().catch((err: unknown) => {
    console.error(`error: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}

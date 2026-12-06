// READ-ONLY demo preflight for the treasury recording. Never signs, never publishes, never pays.
//
//   pnpm demo:preflight                 # both: refusal now, swap after faucet funding
//   pnpm demo:preflight --for refusal   # before the refusal take
//   pnpm demo:preflight --for swap      # after funding, before the swap take
//   options: --funding-usdc 20  (projection used by --for both while the trader holds no USDC)
//
// Reads: Hedera mirror REST, JSON-RPC (pool, router, Chainlink, gas price), the API's GET /health,
// an unpaid POST /v1/check (answers 402, nothing is stored or charged), an unauthenticated empty
// POST /internal/events (answers 401 before any parsing or publishing), the same route with the
// trader's bearer and the body `{}` (fails event validation with 400; nothing is published), and
// the model's /models.
// Exit 0 only when the requested target is GO. Secrets are never printed.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { decodePaymentRequiredHeader } from '@x402/core/http';
import { HederaEntityId } from '@sentinel/shared';
import { parseUnits } from 'viem';
import { runMarketCheck } from '../src/markets/check.js';
import { parseOperatorKey } from '../src/hedera/client.js';
import { loadTraderEnv, parseCaps, RUN_REQUIRED } from '../src/treasury/env.js';
import { Journal } from '../src/treasury/journal.js';
import { network, propose, tokens, type Balances, type Direction } from '../src/treasury/policy.js';
import {
  render,
  summarize,
  type PreflightFacts,
  type Probe,
  type Target,
} from '../src/treasury/preflight.js';
import { serviceUrl } from '../src/treasury/services.js';
import { checkBody } from '../src/treasury/worker.js';

const MIRROR = 'https://testnet.mirrornode.hedera.com';
const DEFAULT_TOPIC = '0.0.11749094';
/** Planned size when no account/caps are configured yet: the demo's suggested per-trade cap. */
const FALLBACK_PLAN = 5000000000n;

const { values } = parseArgs({
  options: {
    for: { type: 'string', default: 'both' },
    'funding-usdc': { type: 'string', default: '20' },
  },
});
const target = values.for as Target;
if (!['refusal', 'swap', 'both'].includes(target)) {
  console.error('error: --for must be refusal, swap or both');
  process.exit(2);
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 200);
async function probe<T>(fn: () => Promise<T>): Promise<Probe<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (e) {
    return { ok: false, error: message(e) };
  }
}
async function get(url: string, init: RequestInit = {}) {
  return fetch(url, { redirect: 'error', signal: AbortSignal.timeout(10000), ...init });
}
async function mirror<T>(path: string): Promise<T | null> {
  const res = await get(MIRROR + path, { headers: { accept: 'application/json' } });
  if (res.status === 404) return null;
  if (!res.ok) throw new Error('mirror HTTP ' + res.status);
  return (await res.json()) as T;
}
const big = (n: unknown) => {
  if (typeof n !== 'number' || !Number.isSafeInteger(n)) throw new Error('imprecise mirror amount');
  return BigInt(n);
};

async function main() {
  let envFile: { path: string; loaded: boolean };
  try {
    envFile = loadTraderEnv();
  } catch (e) {
    console.error('error: ' + message(e));
    process.exit(1);
  }
  const env = process.env;
  const { caps, invalid } = parseCaps(env);
  const missing = RUN_REQUIRED.filter((k) => !env[k]);
  const facts: PreflightFacts = { envFile, missing, invalid: [...invalid] };
  facts.caps = caps;

  // Static validation (values never printed).
  const id = (k: string) => {
    const v = env[k];
    if (!v) return undefined;
    if (!HederaEntityId.safeParse(v).success) {
      facts.invalid.push(k + ' is not a 0.0.N account ID');
      return undefined;
    }
    return v;
  };
  const account = id('TRADER_ACCOUNT_ID');
  const seller = id('SELLER_ACCOUNT_ID');
  facts.traderAccount = account;
  facts.sellerAccount = seller;
  let publicKey: string | undefined;
  if (env.TRADER_KEY)
    try {
      publicKey = parseOperatorKey(env.TRADER_KEY, 'TRADER_KEY').publicKey.toStringRaw();
    } catch (e) {
      facts.invalid.push(message(e));
    }
  const url = (k: string, path: (u: URL) => string) => {
    const v = env[k];
    if (!v) return undefined;
    try {
      return serviceUrl(v, path(new URL(v)));
    } catch (e) {
      facts.invalid.push(k + ': ' + message(e));
      return undefined;
    }
  };
  const checkUrl = url('CHECK_SERVICE_URL', () => '/v1/check');
  const base = checkUrl ? new URL(checkUrl).origin : undefined;
  const modelUrl = url('TRADER_MODEL_URL', (u) => u.pathname);

  // Account, key and USDC.
  let balances: Balances | undefined;
  if (account) {
    facts.account = await probe(async () => {
      const a = await mirror<{
        deleted: boolean;
        balance: { balance: number };
        key: { _type: string; key: string } | null;
      }>('/api/v1/accounts/' + account);
      if (!a) throw new Error(account + ' does not exist on testnet');
      const keyMatches =
        !publicKey || !a.key || !['ED25519', 'ECDSA_SECP256K1'].includes(a.key._type)
          ? null
          : a.key.key.toLowerCase() === publicKey.toLowerCase();
      return { hbar: big(a.balance.balance), deleted: a.deleted, keyMatches };
    });
    facts.association = await probe(async () => {
      const t = await mirror<{ tokens: { token_id: string; balance: number }[] }>(
        '/api/v1/accounts/' + account + '/tokens?token.id=' + tokens.usdc,
      );
      const row = t?.tokens.find((x) => x.token_id === tokens.usdc);
      return { associated: !!row, usdc: row ? big(row.balance) : 0n };
    });
    if (facts.account.ok && facts.association.ok)
      balances = {
        hbar: facts.account.value.hbar,
        usdc: facts.association.value.usdc,
        associated: facts.association.value.associated,
        allowance: 0n,
      };

    // Journal (opened read-only; a missing file means a clean 24-hour budget).
    const path = resolve(env.TRADER_DB_PATH ?? 'data/treasury.sqlite');
    facts.journal = await probe(async () => {
      if (!existsSync(path))
        return { path, exists: false, spent: { hbar: 0n, usdc: 0n }, unresolved: [] };
      const j = new Journal(path, account, { readonly: true });
      try {
        return {
          path,
          exists: true,
          spent: j.spent(Date.now()),
          unresolved: j
            .all()
            .filter((r) => r.status === 'pending' || r.status === 'allowance_pending')
            .map((r) => r.id),
        };
      } finally {
        j.close();
      }
    });
    const stop = resolve(env.TRADER_STOP_FILE ?? path + '.stop');
    facts.stopFile = { path: stop, exists: existsSync(stop) };
  }
  const spent = facts.journal?.ok ? facts.journal.value.spent : { hbar: 0n, usdc: 0n };

  // Live market: the worker's 1-HBAR mark, then the planned size and the largest passing size.
  const stamp = Date.now().toString(36);
  const sample = (suffix: string, direction: Direction, amountIn: string) =>
    runMarketCheck(
      {
        requestId: 'preflight-' + stamp + suffix,
        network,
        amountIn,
        tokenIn: direction === 'HBAR_TO_USDC' ? '0.0.0' : tokens.usdc,
        tokenOut: direction === 'HBAR_TO_USDC' ? tokens.usdc : '0.0.0',
      },
      'sample',
      env.HEDERA_TESTNET_RPC_URL,
    );
  const markReport = await probe(() => sample('-mark', 'HBAR_TO_USDC', '100000000'));
  facts.mark = markReport.ok ? { ok: true, value: summarize(markReport.value) } : markReport;

  let plan: { direction: Direction; amountIn: string } | undefined;
  if (caps && balances && markReport.ok) {
    const mark = markReport.value;
    facts.refusalProposal = await probe(async () => propose(balances, caps, spent, mark));
    const need = 3n * caps.checkPrice;
    const funding =
      target === 'both' && balances.usdc < need
        ? parseUnits(values['funding-usdc'] ?? '20', 6)
        : 0n;
    facts.swapUsdc = { balance: balances.usdc + funding, projectedFunding: funding };
    facts.swapProposal = await probe(async () =>
      propose({ ...balances, usdc: balances.usdc + funding }, caps, spent, mark),
    );
    if (facts.swapProposal.ok && facts.swapProposal.value) plan = facts.swapProposal.value;
  } else if (markReport.ok) {
    // Not configured yet: still show the live sizing for the per-trade cap (or the suggested one).
    facts.planAssumed = true;
    plan = {
      direction: 'HBAR_TO_USDC',
      amountIn: String(caps?.hbarPerTrade ?? FALLBACK_PLAN),
    };
  }
  if (plan?.direction === 'HBAR_TO_USDC') {
    const p = plan;
    const first = await probe(() => sample('-check', p.direction, p.amountIn));
    facts.firstCheck = first.ok ? { ok: true, value: summarize(first.value) } : first;
    const passing = first.ok ? first.value.largestPassingSize : null;
    if (first.ok && first.value.verdict === 'resize' && passing) {
      const second = await probe(() => sample('-resize', p.direction, passing));
      facts.secondCheck = second.ok ? { ok: true, value: summarize(second.value) } : second;
    }
  }

  // API.
  if (base && checkUrl) {
    facts.health = await probe(async () => {
      const res = await get(serviceUrl(base, '/health'));
      const body = (await res.json().catch(() => null)) as { ok?: boolean } | null;
      if (!res.ok || body?.ok !== true) throw new Error('HTTP ' + res.status);
      return true as const;
    });
    facts.challenge = await probe(async () => {
      const res = await get(checkUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(
          checkBody({
            direction: 'HBAR_TO_USDC',
            amountIn: plan?.amountIn ?? '100000000',
            requestId: 'preflight-' + stamp + '-402',
          }),
        ),
      });
      if (res.status !== 402) return { status: res.status };
      const req = decodePaymentRequiredHeader(res.headers.get('PAYMENT-REQUIRED') ?? '');
      const offer =
        req.accepts.find((a) => a.network === network && a.asset === tokens.usdc) ?? req.accepts[0];
      return {
        status: 402,
        x402Version: req.x402Version,
        network: offer?.network,
        asset: offer?.asset,
        payTo: offer?.payTo,
        amount: offer?.amount,
        feePayer: offer?.extra?.feePayer === undefined ? undefined : String(offer.extra.feePayer),
        resourceMatches: req.resource?.url === checkUrl,
      };
    });
    facts.internalEvents = await probe(async () => {
      const res = await get(serviceUrl(base, '/internal/events'), { method: 'POST', body: '' });
      return res.status;
    });
    if (env.INTERNAL_EVENTS_SECRET && facts.internalEvents.ok && facts.internalEvents.value === 401)
      facts.internalEventsAuth = await probe(async () => {
        // `{}` fails event validation (400) after the bearer check and before any publishing.
        const res = await get(serviceUrl(base, '/internal/events'), {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            authorization: 'Bearer ' + env.INTERNAL_EVENTS_SECRET,
          },
          body: '{}',
        });
        return res.status;
      });
  }
  const topic = env.HCS_TOPIC_ID ?? DEFAULT_TOPIC;
  facts.topic = await probe(async () => {
    const t = await mirror<{ topic_id: string; deleted: boolean }>('/api/v1/topics/' + topic);
    if (!t) throw new Error(topic + ' not found');
    return { id: t.topic_id, deleted: t.deleted };
  });

  // Model: GET {base}/models next to the chat-completions URL. Any non-auth answer means reachable.
  if (modelUrl) {
    facts.model = await probe(async () => {
      const u = new URL(modelUrl);
      u.pathname = u.pathname.replace(/\/chat\/completions\/?$/, '') + '/models';
      u.search = '';
      const res = await get(u.toString(), {
        headers: env.TRADER_MODEL_KEY ? { authorization: 'Bearer ' + env.TRADER_MODEL_KEY } : {},
      });
      if (res.status === 401 || res.status === 403)
        throw new Error('HTTP ' + res.status + ': TRADER_MODEL_KEY rejected or missing');
      if (res.status >= 500) throw new Error('HTTP ' + res.status);
      let listed: boolean | null = null;
      if (res.ok) {
        const body = (await res.json().catch(() => null)) as { data?: { id: string }[] } | null;
        if (Array.isArray(body?.data)) listed = body.data.some((m) => m.id === env.TRADER_MODEL);
      }
      return { status: res.status, listed };
    });
  }

  facts.gasPriceTinybars = await probe(async () => {
    const res = await get(env.HEDERA_TESTNET_RPC_URL ?? 'https://testnet.hashio.io/api', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_gasPrice', params: [] }),
    });
    const body = (await res.json()) as { result?: string };
    if (!body.result) throw new Error('no gas price');
    return BigInt(body.result) / 10000000000n;
  });

  const { text, exitCode } = render(facts, target);
  console.log('Sentinel demo preflight (' + network + ', read-only) ' + new Date().toISOString());
  console.log(text);
  process.exitCode = exitCode;
}

main().catch((e) => {
  console.error('error: preflight failed: ' + message(e));
  process.exitCode = 1;
});

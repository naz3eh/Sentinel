// Discover: resolve Sentinel's ENSIP-26 agent records for an ENS name on Sepolia.
// Reads go through viem's Universal Resolver support (viem >= 2.35 handles ENSv2 and CCIP Read), so
// no resolver address is hardcoded here. Every text record is untrusted input: only the expected
// fields are parsed, each is validated and length-capped, and nothing here is ever fed to a prompt
// or a signer. Values are rendered as plain text by React.
import { createPublicClient, http, type PublicClient } from 'viem';
import { sepolia } from 'viem/chains';
import { normalize } from 'viem/ens';
import { config } from './config';

/** Text record keys Sentinel publishes. The first two are ENSIP-26; the rest are our own. */
export const ENS_KEYS = {
  context: 'agent-context',
  mcp: 'agent-endpoint[mcp]',
  endpoint: 'agent-endpoint[http]',
  price: 'com.sentinel.price',
  seller: 'com.sentinel.seller',
  topic: 'com.sentinel.hcs-topic',
  network: 'com.sentinel.network',
  description: 'description',
} as const;

/** SLIP-44 coin type for Hedera HBAR (ENSIP-9 multichain address record). */
export const HBAR_COIN_TYPE = 3030n;

export type RecordField = keyof typeof ENS_KEYS;
export type RawRecords = Partial<Record<RecordField, string | null>> & {
  /** Decoded HBAR address record (coin type 3030), `0.0.N`, or null when unset or undecodable. */
  hbarAddress?: string | null;
};

export const MAX_URL_LEN = 256;
export const MAX_SHORT_LEN = 64;
export const MAX_CONTEXT_LEN = 1024;
const MAX_DESC_LEN = 200;

export interface AgentContext {
  service: string | null;
  v: number | null;
  desc: string | null;
  network: string | null;
  pay: string | null;
}

export interface SentinelRecords {
  /** POST endpoint for one check, or null when none is known. */
  endpoint: string | null;
  mcp: string | null;
  /** Price per check, with units. */
  price: string | null;
  /** Seller account: the name's HBAR address record (coin type 3030). */
  seller: string | null;
  /** Set when com.sentinel.seller disagrees with the HBAR address record (or only one is set). */
  sellerWarning: string | null;
  /** The name's `description` text record, plain text, capped; display-only. */
  description: string | null;
  topic: string | null;
  /** `ens`: read from ENS; `stub`: this deployment's settings (no name, no RPC, or no records). */
  source: 'stub' | 'ens';
  /** The normalized name that was looked up, if any. */
  name: string | null;
  network: string | null;
  context: AgentContext | null;
  /** Per-field problem: missing or failed validation. Only set for ENS lookups. */
  errors: Partial<Record<RecordField | 'hbarAddress', string>>;
  /** Why the lookup did not produce ENS records (shown next to stub values or empty fields). */
  lookupError: string | null;
  /** Link to the name in the Sepolia ENS app. */
  appUrl: string | null;
}

type Check<T> = { ok: true; value: T } | { ok: false; error: string };

/** https only, no credentials, at most MAX_URL_LEN characters. */
export function validateHttpsUrl(v: string | null | undefined): Check<string> {
  if (v == null || v.trim() === '') return { ok: false, error: 'not set' };
  const t = v.trim();
  if (t.length > MAX_URL_LEN) return { ok: false, error: `longer than ${MAX_URL_LEN} characters` };
  let u: URL;
  try {
    u = new URL(t);
  } catch {
    return { ok: false, error: 'not a valid URL' };
  }
  if (u.protocol !== 'https:') return { ok: false, error: 'must use https' };
  if (u.username || u.password) return { ok: false, error: 'must not contain credentials' };
  if (!u.hostname) return { ok: false, error: 'has no host' };
  return { ok: true, value: u.href };
}

export function validateHederaId(v: string | null | undefined): Check<string> {
  if (v == null || v.trim() === '') return { ok: false, error: 'not set' };
  const t = v; // exact match, no trimming: `^0.0.N$`
  if (t.length > MAX_SHORT_LEN)
    return { ok: false, error: `longer than ${MAX_SHORT_LEN} characters` };
  if (!/^0\.0\.\d{1,12}$/.test(t)) return { ok: false, error: 'not a Hedera ID (0.0.N)' };
  return { ok: true, value: t };
}

const NETWORKS = new Set(['hedera:testnet', 'hedera:mainnet']);

export function validateNetwork(v: string | null | undefined): Check<string> {
  if (v == null || v.trim() === '') return { ok: false, error: 'not set' };
  const t = v.trim();
  if (!NETWORKS.has(t)) return { ok: false, error: 'not hedera:testnet or hedera:mainnet' };
  return { ok: true, value: t };
}

/** e.g. `0.01 USDC (0.0.429274)`. */
export function validatePrice(v: string | null | undefined): Check<string> {
  if (v == null || v.trim() === '') return { ok: false, error: 'not set' };
  const t = v.trim();
  if (t.length > MAX_SHORT_LEN)
    return { ok: false, error: `longer than ${MAX_SHORT_LEN} characters` };
  if (!/^\d{1,6}(\.\d{1,6})? USDC \(0\.0\.\d{1,12}\)$/.test(t)) {
    return { ok: false, error: 'not in the form "0.01 USDC (0.0.N)"' };
  }
  return { ok: true, value: t };
}

const shortToken = (x: unknown, max: number): string | null =>
  typeof x === 'string' && x.length <= max && /^[A-Za-z0-9:._-]+$/.test(x) ? x : null;

/** Parse the agent-context JSON, keeping only the expected fields. Free text is capped and stripped
 *  of control characters; it is display-only. */
export function parseAgentContext(v: string | null | undefined): Check<AgentContext> {
  if (v == null || v.trim() === '') return { ok: false, error: 'not set' };
  if (v.length > MAX_CONTEXT_LEN)
    return { ok: false, error: `longer than ${MAX_CONTEXT_LEN} characters` };
  let obj: unknown;
  try {
    obj = JSON.parse(v);
  } catch {
    return { ok: false, error: 'not JSON' };
  }
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return { ok: false, error: 'not a JSON object' };
  }
  const o = obj as Record<string, unknown>;
  const desc =
    typeof o.desc === 'string'
      ? o.desc.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, MAX_DESC_LEN)
      : null;
  const network = shortToken(o.network, 32);
  return {
    ok: true,
    value: {
      service: shortToken(o.service, 32),
      v: typeof o.v === 'number' && Number.isInteger(o.v) && o.v >= 0 && o.v < 1000 ? o.v : null,
      desc,
      network: network && NETWORKS.has(network) ? network : null,
      pay: shortToken(o.pay, 16),
    },
  };
}

/**
 * Decode an ENSIP-9 HBAR address record (20 bytes: shard uint32, realm uint64, num uint64) to
 * `0.0.N`. Only shard 0 / realm 0 is accepted, and the result must match `^0\.0\.\d+$` exactly.
 */
export function decodeHbarAddress(hex: string | null | undefined): Check<string> {
  if (hex == null || hex === '0x' || hex === '') return { ok: false, error: 'not set' };
  if (!/^0x[0-9a-fA-F]{40}$/.test(hex)) return { ok: false, error: 'not a 20-byte HBAR address' };
  const h = hex.slice(2);
  const shard = BigInt('0x' + h.slice(0, 8));
  const realm = BigInt('0x' + h.slice(8, 24));
  const num = BigInt('0x' + h.slice(24, 40));
  if (shard !== 0n || realm !== 0n)
    return { ok: false, error: `not 0.0.N (shard ${shard}, realm ${realm})` };
  const id = `0.0.${num}`;
  return /^0\.0\.\d+$/.test(id) ? { ok: true, value: id } : { ok: false, error: 'not 0.0.N' };
}

/** Plain-text description: control characters stripped, capped. Display-only. */
function plainText(v: string | null | undefined, max: number): string | null {
  if (v == null) return null;
  const t = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim();
  return t ? t.slice(0, max) : null;
}

/** Validate raw text records into Sentinel's fields, with an error per bad or missing field. */
export function parseSentinelRecords(
  raw: RawRecords,
): Pick<
  SentinelRecords,
  | 'endpoint'
  | 'mcp'
  | 'price'
  | 'seller'
  | 'sellerWarning'
  | 'description'
  | 'topic'
  | 'network'
  | 'context'
  | 'errors'
> {
  const errors: SentinelRecords['errors'] = {};
  // The seller is the HBAR address record; com.sentinel.seller is a cross-check only.
  const hbar = raw.hbarAddress ?? null;
  const textSeller = raw.seller == null || raw.seller === '' ? null : validateHederaId(raw.seller);
  let sellerWarning: string | null = null;
  if (hbar && textSeller?.ok && textSeller.value !== hbar) {
    sellerWarning = `HBAR address record (${hbar}) and com.sentinel.seller (${textSeller.value}) differ: do not pay until they match`;
  } else if (hbar && textSeller && !textSeller.ok) {
    sellerWarning = `com.sentinel.seller is invalid (${textSeller.error}); using the HBAR address record`;
  } else if (!hbar && textSeller?.ok) {
    sellerWarning = 'No HBAR address record: com.sentinel.seller is unconfirmed';
  }
  if (!hbar) errors.seller = errors.hbarAddress ?? 'HBAR address record not set';
  const take = <T>(field: RecordField, r: Check<T>): T | null => {
    if (r.ok) return r.value;
    errors[field] = r.error;
    return null;
  };
  return {
    context: take('context', parseAgentContext(raw.context)),
    endpoint: take('endpoint', validateHttpsUrl(raw.endpoint)),
    mcp: take('mcp', validateHttpsUrl(raw.mcp)),
    price: take('price', validatePrice(raw.price)),
    seller: hbar,
    sellerWarning,
    description: plainText(raw.description, MAX_DESC_LEN),
    topic: take('topic', validateHederaId(raw.topic)),
    network: take('network', validateNetwork(raw.network)),
    errors,
  };
}

/** ENSv2 readiness: any dot-separated input is a possible ENS name (not only `.eth`). */
export function looksLikeEnsName(input: string): boolean {
  const t = input.trim();
  return t.includes('.') && t.length > 2 && !t.startsWith('.') && !t.endsWith('.');
}

export const ensAppUrl = (name: string): string =>
  `https://sepolia.app.ens.domains/${encodeURIComponent(name)}`;

const PUBLIC_SEPOLIA_RPC = 'https://ethereum-sepolia-rpc.publicnode.com';

function stub(name: string | null, lookupError: string | null): SentinelRecords {
  const api = config.apiUrl;
  return {
    endpoint: api ? `${api}/v1/check` : null,
    mcp: api ? `${api}/mcp` : null,
    price: `${config.priceUsdc} USDC per check`,
    seller: config.sellerAccountId ?? null,
    sellerWarning: null,
    description: null,
    topic: config.topicId,
    source: 'stub',
    name,
    network: config.network,
    context: null,
    errors: {},
    lookupError,
    appUrl: name ? ensAppUrl(name) : null,
  };
}

function empty(name: string, lookupError: string, link = true): SentinelRecords {
  return {
    endpoint: null,
    mcp: null,
    price: null,
    seller: null,
    sellerWarning: null,
    description: null,
    topic: null,
    source: 'ens',
    name,
    network: null,
    context: null,
    errors: {},
    lookupError,
    appUrl: link ? ensAppUrl(name) : null,
  };
}

let client: PublicClient | null = null;
function sepoliaClient(): PublicClient | null {
  const rpc = config.sepoliaRpcUrl ?? PUBLIC_SEPOLIA_RPC;
  if (!rpc) return null;
  client ??= createPublicClient({ chain: sepolia, transport: http(rpc, { timeout: 15_000 }) });
  return client;
}

/**
 * Resolve the Sentinel service records for an ENS name on Sepolia.
 * `source: 'ens'` when the name resolved; `'stub'` (this deployment's own settings) when there is
 * no name or no RPC, or when the configured default name has no records yet. Any other name that
 * does not resolve returns empty fields with `lookupError` set, never our own settings.
 */
export async function resolveSentinel(name: string): Promise<SentinelRecords> {
  const input = name.trim();
  if (!input) return stub(null, null);
  if (!looksLikeEnsName(input)) return stub(null, `"${input.slice(0, 64)}" is not a name (no dot)`);
  let normalized: string;
  try {
    normalized = normalize(input);
  } catch {
    return empty(input.slice(0, 255), 'Not a valid ENS name (normalization failed)', false);
  }
  const c = sepoliaClient();
  if (!c) return stub(normalized, 'No Sepolia RPC configured');
  const isDefault = normalized === config.ensName;

  const fields = Object.keys(ENS_KEYS) as RecordField[];
  // viem returns null for a missing resolver or record; a rejection is a real RPC or gateway error.
  const [settled, coin] = await Promise.all([
    Promise.allSettled(fields.map((f) => c.getEnsText({ name: normalized, key: ENS_KEYS[f] }))),
    c
      .getEnsAddress({ name: normalized, coinType: HBAR_COIN_TYPE })
      .then((v) => ({ ok: true as const, v }))
      .catch(() => ({ ok: false as const, v: null })),
  ]);
  const hbarCheck = coin.ok ? decodeHbarAddress(coin.v) : null;
  if (settled.every((s) => s.status === 'rejected')) {
    const msg = 'Could not reach Sepolia to resolve the name';
    return isDefault ? stub(normalized, msg) : empty(normalized, msg);
  }
  const raw: RawRecords = {};
  const failed: RecordField[] = [];
  settled.forEach((s, i) => {
    const f = fields[i]!;
    if (s.status === 'fulfilled') raw[f] = s.value ?? null;
    else failed.push(f);
  });
  raw.hbarAddress = hbarCheck?.ok ? hbarCheck.value : null;
  if (failed.length === 0 && fields.every((f) => raw[f] == null) && !raw.hbarAddress) {
    const msg = `${normalized} has no Sentinel records on Sepolia`;
    return isDefault ? stub(normalized, msg) : empty(normalized, msg);
  }
  const parsed = parseSentinelRecords(raw);
  for (const f of failed) parsed.errors[f] = 'lookup failed';
  if (!coin.ok) parsed.errors.seller = 'HBAR address lookup failed';
  else if (hbarCheck && !hbarCheck.ok)
    parsed.errors.seller = `HBAR address record: ${hbarCheck.error}`;
  return {
    ...parsed,
    source: 'ens',
    name: normalized,
    lookupError: null,
    appUrl: ensAppUrl(normalized),
  };
}

// Hedera mirror-node REST reader and HashScan links. Browser-safe: no node:* imports and no import of
// the package index (which pulls in node:crypto). apps/web imports this via `@sentinel/shared/mirror`.
// Uses fetch only, with a per-request timeout.
import { HcsEvent } from './hcs-event.js';

export const DEFAULT_TESTNET_MIRROR_URL = 'https://testnet.mirrornode.hedera.com';
export const DEFAULT_MIRROR_TIMEOUT_MS = 10_000;
/** The mirror node caps one page of topic messages at 100. */
const MAX_PAGE = 100;

/** The subset of `fetch` this module uses, so tests can pass a fake. */
export type FetchLike = (
  url: string,
  init?: { signal?: AbortSignal; headers?: Record<string, string> },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface MirrorOptions {
  /** Defaults to the global fetch. */
  fetch?: FetchLike;
  /** Per-request timeout. Default 10 s. */
  timeoutMs?: number;
}

export type MirrorNetwork = 'hedera:testnet' | 'hedera:mainnet' | 'testnet' | 'mainnet';

const SDK_TX_ID = /^(\d+\.\d+\.\d+)@(\d+)\.(\d+)$/;
const MIRROR_TX_ID = /^\d+\.\d+\.\d+-\d+-\d+$/;

/** `0.0.X@s.n` -> `0.0.X-s-n` (the mirror REST format). Idempotent. Throws on anything else. */
export function toMirrorTxId(id: string): string {
  if (MIRROR_TX_ID.test(id)) return id;
  const m = SDK_TX_ID.exec(id);
  if (!m) throw new Error(`"${id}" is not a Hedera transaction ID`);
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/** `0.0.X-s-n` -> `0.0.X@s.n` (the SDK / HCS event format). Idempotent. */
export function toSdkTxId(id: string): string {
  if (SDK_TX_ID.test(id)) return id;
  if (!MIRROR_TX_ID.test(id)) throw new Error(`"${id}" is not a Hedera transaction ID`);
  const [entity, s, n] = id.split('-');
  return `${entity}@${s}.${n}`;
}

const hashscanNet = (network: MirrorNetwork): string => network.replace(/^hedera:/, '');

/** HashScan link for a transaction. Accepts either ID format; HashScan resolves the mirror form. */
export function hashscanTxUrl(network: MirrorNetwork, txId: string): string {
  return `https://hashscan.io/${hashscanNet(network)}/transaction/${toMirrorTxId(txId)}`;
}

export function hashscanTopicUrl(network: MirrorNetwork, topicId: string): string {
  return `https://hashscan.io/${hashscanNet(network)}/topic/${topicId}`;
}

export function hashscanAccountUrl(network: MirrorNetwork, accountId: string): string {
  return `https://hashscan.io/${hashscanNet(network)}/account/${accountId}`;
}

class MirrorHttpError extends Error {
  constructor(
    readonly status: number,
    url: string,
  ) {
    super(`mirror node returned HTTP ${status} for ${url}`);
  }
}

async function getJson(
  url: string,
  opts: MirrorOptions,
): Promise<{ status: number; body: unknown }> {
  const f: FetchLike = opts.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const res = await f(url, {
    signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_MIRROR_TIMEOUT_MS),
    headers: { accept: 'application/json' },
  });
  if (res.status === 404) return { status: 404, body: undefined };
  if (!res.ok) throw new MirrorHttpError(res.status, url);
  return { status: res.status, body: await res.json() };
}

const trimSlash = (u: string): string => u.replace(/\/+$/, '');

// ---------------------------------------------------------------------------------------------
// Topic messages
// ---------------------------------------------------------------------------------------------

export interface TopicEvent {
  event: HcsEvent;
  seq: number;
  consensusTimestamp: string;
  payer: string;
}

export interface InvalidTopicMessage {
  seq: number;
  reason: string;
}

export interface ReadTopicEventsOptions extends MirrorOptions {
  /** Most messages to read in total (following pages). Default 25. */
  limit?: number;
  order?: 'asc' | 'desc';
  /** Only messages after this sequence number (asc) or before it (desc). */
  after?: number;
  /** Resume from a previous result's `next` instead of building a query. */
  next?: string;
}

export interface ReadTopicEventsResult {
  events: TopicEvent[];
  invalid: InvalidTopicMessage[];
  /** The mirror's `links.next` for the last page read, or null when there is nothing more. */
  next: string | null;
}

interface RawTopicMessage {
  consensus_timestamp?: unknown;
  message?: unknown;
  payer_account_id?: unknown;
  sequence_number?: unknown;
}

function decodeBase64Utf8(b64: string): string {
  // atob throws on characters outside the base64 alphabet; fatal TextDecoder rejects bad UTF-8.
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

/** Decode one topic message. Topic content is untrusted: failures are returned, never thrown. */
export function decodeTopicMessage(
  m: RawTopicMessage,
): { ok: true; value: TopicEvent } | { ok: false; value: InvalidTopicMessage } {
  const seq = typeof m.sequence_number === 'number' ? m.sequence_number : -1;
  const bad = (reason: string) => ({ ok: false as const, value: { seq, reason } });
  if (typeof m.message !== 'string') return bad('message is missing');
  let text: string;
  try {
    text = decodeBase64Utf8(m.message);
  } catch {
    return bad('message is not valid base64 UTF-8');
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return bad('message is not valid JSON');
  }
  const parsed = HcsEvent.safeParse(json);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .slice(0, 5)
      .map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`)
      .join('; ');
    return bad(`schema: ${detail}`);
  }
  return {
    ok: true,
    value: {
      event: parsed.data,
      seq,
      consensusTimestamp: String(m.consensus_timestamp ?? ''),
      payer: String(m.payer_account_id ?? ''),
    },
  };
}

/**
 * Read HCS events from a topic, following `links.next` until `limit` messages are read or the
 * topic has no more. Invalid messages land in `invalid`; nothing in the topic can make this throw.
 * Transport errors (timeouts, HTTP 5xx) do throw.
 */
export async function readTopicEvents(
  baseUrl: string,
  topicId: string,
  opts: ReadTopicEventsOptions = {},
): Promise<ReadTopicEventsResult> {
  const base = trimSlash(baseUrl);
  const order = opts.order ?? 'asc';
  let remaining = Math.max(1, Math.floor(opts.limit ?? 25));
  const events: TopicEvent[] = [];
  const invalid: InvalidTopicMessage[] = [];

  let url: URL;
  if (opts.next) {
    url = new URL(opts.next, base + '/');
  } else {
    url = new URL(`${base}/api/v1/topics/${encodeURIComponent(topicId)}/messages`);
    url.searchParams.set('order', order);
    // Sequence numbers start at 1 and the mirror rejects `gt:0` with HTTP 400, so an `after` of
    // 0 or less in asc order means "from the start" (no filter). In desc order nothing can come
    // before sequence number 1.
    if (opts.after !== undefined) {
      if (order === 'desc' && opts.after <= 1) return { events: [], invalid: [], next: null };
      if (order === 'desc' || opts.after >= 1) {
        url.searchParams.set('sequencenumber', `${order === 'asc' ? 'gt' : 'lt'}:${opts.after}`);
      }
    }
  }

  let next: string | null = null;
  for (;;) {
    url.searchParams.set('limit', String(Math.min(remaining, MAX_PAGE)));
    const { status, body } = await getJson(url.toString(), opts);
    if (status === 404) throw new Error(`topic ${topicId} not found on ${base}`);
    const page = body as { messages?: unknown; links?: { next?: unknown } };
    const messages = Array.isArray(page.messages) ? (page.messages as RawTopicMessage[]) : [];
    for (const m of messages) {
      const d = decodeTopicMessage(m);
      if (d.ok) events.push(d.value);
      else invalid.push(d.value);
    }
    remaining -= messages.length;
    next = typeof page.links?.next === 'string' ? page.links.next : null;
    if (!next || remaining <= 0 || messages.length === 0) break;
    url = new URL(next, base + '/');
  }
  return { events, invalid, next };
}

// ---------------------------------------------------------------------------------------------
// Transactions
// ---------------------------------------------------------------------------------------------

export interface MirrorTokenTransfer {
  tokenId: string;
  account: string;
  /** Signed raw amount as a decimal string. */
  amount: string;
}

export interface MirrorTransfer {
  account: string;
  /** Signed tinybars as a decimal string. */
  amount: string;
}

export type MirrorTransaction =
  | { found: false }
  | {
      found: true;
      /** e.g. `SUCCESS`, `INSUFFICIENT_TOKEN_BALANCE`. */
      result: string;
      consensusTimestamp: string;
      /** Tinybars, as a decimal string. */
      chargedFee: string;
      tokenTransfers: MirrorTokenTransfer[];
      transfers: MirrorTransfer[];
    };

interface RawTx {
  transaction_id?: unknown;
  nonce?: unknown;
  scheduled?: unknown;
  result?: unknown;
  consensus_timestamp?: unknown;
  charged_tx_fee?: unknown;
  token_transfers?: unknown;
  transfers?: unknown;
}

const str = (v: unknown): string => (v === null || v === undefined ? '' : String(v));

/**
 * Look a transaction up on the mirror. `{ found: false }` on 404 (unknown, or not yet ingested).
 * Accepts either ID format. When several entries share the ID (duplicates or child transactions),
 * the user-submitted one (nonce 0, not scheduled) wins, preferring a SUCCESS entry.
 */
export async function getTransaction(
  baseUrl: string,
  txId: string,
  opts: MirrorOptions = {},
): Promise<MirrorTransaction> {
  const id = toMirrorTxId(txId);
  const url = `${trimSlash(baseUrl)}/api/v1/transactions/${id}`;
  const { status, body } = await getJson(url, opts);
  if (status === 404) return { found: false };
  const list = (body as { transactions?: unknown }).transactions;
  const txs = Array.isArray(list) ? (list as RawTx[]) : [];
  const top = txs.filter((t) => (t.nonce ?? 0) === 0 && t.scheduled !== true);
  const pool = top.length > 0 ? top : txs;
  const tx = pool.find((t) => t.result === 'SUCCESS') ?? pool[0];
  if (!tx) return { found: false };
  const tokenTransfers = Array.isArray(tx.token_transfers)
    ? (tx.token_transfers as Record<string, unknown>[]).map((t) => ({
        tokenId: str(t.token_id),
        account: str(t.account),
        amount: str(t.amount),
      }))
    : [];
  const transfers = Array.isArray(tx.transfers)
    ? (tx.transfers as Record<string, unknown>[]).map((t) => ({
        account: str(t.account),
        amount: str(t.amount),
      }))
    : [];
  return {
    found: true,
    result: str(tx.result),
    consensusTimestamp: str(tx.consensus_timestamp),
    chargedFee: str(tx.charged_tx_fee),
    tokenTransfers,
    transfers,
  };
}

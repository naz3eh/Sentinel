import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { HcsEvent } from '../src/hcs-event.js';
import {
  getTransaction,
  hashscanAccountUrl,
  hashscanTopicUrl,
  hashscanTxUrl,
  readTopicEvents,
  toMirrorTxId,
  toSdkTxId,
  type FetchLike,
} from '../src/mirror.js';

// All network calls go to a fake fetch. IDs below are EXAMPLE values.
const BASE = 'https://mirror.example';
const TOPIC = '0.0.5005';
const sharedDir = fileURLToPath(new URL('../../../shared/', import.meta.url));
const examples = JSON.parse(
  readFileSync(sharedDir + 'examples/hcs-events.example.json', 'utf8'),
) as HcsEvent[];

const b64 = (s: string): string => Buffer.from(s, 'utf8').toString('base64');
const msg = (seq: number, message: string) => ({
  consensus_timestamp: `1764943200.${String(seq).padStart(9, '0')}`,
  message,
  payer_account_id: '0.0.1111',
  sequence_number: seq,
  topic_id: TOPIC,
});

interface Route {
  status: number;
  body?: unknown;
}
function fakeFetch(routes: (url: URL) => Route): { fetch: FetchLike; urls: URL[] } {
  const urls: URL[] = [];
  const fetch: FetchLike = async (u) => {
    const url = new URL(u);
    urls.push(url);
    const r = routes(url);
    return { ok: r.status >= 200 && r.status < 300, status: r.status, json: async () => r.body };
  };
  return { fetch, urls };
}

describe('txId conversion and HashScan links', () => {
  it('converts @ format to the mirror format, idempotently, and back', () => {
    expect(toMirrorTxId('0.0.1234@1700000000.123456789')).toBe('0.0.1234-1700000000-123456789');
    expect(toMirrorTxId('0.0.1234-1700000000-123456789')).toBe('0.0.1234-1700000000-123456789');
    expect(toMirrorTxId(toMirrorTxId('0.0.9@1.000000001'))).toBe('0.0.9-1-000000001');
    expect(toSdkTxId('0.0.1234-1700000000-123456789')).toBe('0.0.1234@1700000000.123456789');
    expect(toSdkTxId('0.0.1234@1700000000.123456789')).toBe('0.0.1234@1700000000.123456789');
    expect(() => toMirrorTxId('nope')).toThrow();
    expect(() => toMirrorTxId('0.0.1@1700000000')).toThrow();
  });

  it('builds HashScan links for both network spellings', () => {
    expect(hashscanTxUrl('hedera:testnet', '0.0.1@1700000000.5')).toBe(
      'https://hashscan.io/testnet/transaction/0.0.1-1700000000-5',
    );
    expect(hashscanTopicUrl('mainnet', TOPIC)).toBe('https://hashscan.io/mainnet/topic/0.0.5005');
    expect(hashscanAccountUrl('hedera:testnet', '0.0.7')).toBe(
      'https://hashscan.io/testnet/account/0.0.7',
    );
  });
});

describe('readTopicEvents', () => {
  it('decodes valid events and follows links.next across pages', async () => {
    const pages: Record<string, Route> = {
      first: {
        status: 200,
        body: {
          messages: [
            msg(1, b64(JSON.stringify(examples[0]))),
            msg(2, b64(JSON.stringify(examples[1]))),
          ],
          links: { next: `/api/v1/topics/${TOPIC}/messages?limit=2&order=asc&sequencenumber=gt:2` },
        },
      },
      second: {
        status: 200,
        body: { messages: [msg(3, b64(JSON.stringify(examples[2])))], links: { next: null } },
      },
    };
    const { fetch, urls } = fakeFetch((u) =>
      u.searchParams.get('sequencenumber') === 'gt:2' ? pages.second! : pages.first!,
    );
    const r = await readTopicEvents(BASE, TOPIC, { limit: 10, order: 'asc', fetch });
    expect(r.invalid).toEqual([]);
    expect(r.events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(r.events.map((e) => e.event)).toEqual(examples);
    expect(r.events[0]).toMatchObject({
      payer: '0.0.1111',
      consensusTimestamp: '1764943200.000000001',
    });
    expect(r.next).toBeNull();
    expect(urls).toHaveLength(2);
    expect(urls[0]!.pathname).toBe(`/api/v1/topics/${TOPIC}/messages`);
    expect(urls[0]!.searchParams.get('limit')).toBe('10');
    // The follow-up page asks only for what is still wanted.
    expect(urls[1]!.searchParams.get('limit')).toBe('8');
  });

  it('never sends sequencenumber=gt:0 (the real mirror answers 400)', async () => {
    const { fetch, urls } = fakeFetch((u) =>
      u.searchParams.get('sequencenumber') === 'gt:0'
        ? { status: 400, body: { _status: { messages: [{ message: 'Invalid parameter' }] } } }
        : { status: 200, body: { messages: [msg(1, b64(JSON.stringify(examples[0])))] } },
    );
    const asc = await readTopicEvents(BASE, TOPIC, { limit: 5, order: 'asc', after: 0, fetch });
    expect(asc.events.map((e) => e.seq)).toEqual([1]);
    expect(urls[0]!.searchParams.has('sequencenumber')).toBe(false);

    const desc = await readTopicEvents(BASE, TOPIC, { limit: 5, order: 'desc', after: 1, fetch });
    expect(desc.events).toEqual([]);
    expect(urls).toHaveLength(1); // nothing precedes seq 1, so no request
  });

  it('stops at limit and returns next for resuming; after maps to sequencenumber', async () => {
    const { fetch, urls } = fakeFetch(() => ({
      status: 200,
      body: {
        messages: [msg(6, b64(JSON.stringify(examples[0])))],
        links: { next: `/api/v1/topics/${TOPIC}/messages?limit=1&sequencenumber=lt:6&order=desc` },
      },
    }));
    const r = await readTopicEvents(BASE + '/', TOPIC, {
      limit: 1,
      order: 'desc',
      after: 7,
      fetch,
    });
    expect(r.events).toHaveLength(1);
    expect(r.next).toContain('sequencenumber=lt:6');
    expect(urls).toHaveLength(1);
    expect(urls[0]!.searchParams.get('sequencenumber')).toBe('lt:7');
    expect(urls[0]!.searchParams.get('order')).toBe('desc');

    await readTopicEvents(BASE, TOPIC, { next: r.next!, limit: 1, fetch });
    expect(urls[1]!.searchParams.get('sequencenumber')).toBe('lt:6');
  });

  it('reports invalid base64, JSON and schema messages without throwing', async () => {
    const { fetch } = fakeFetch(() => ({
      status: 200,
      body: {
        messages: [
          msg(1, '%%%not base64%%%'),
          msg(2, b64('{"v": "0.1.0", oops')),
          msg(3, b64(JSON.stringify({ ...examples[1], txId: undefined }))),
          msg(4, b64(JSON.stringify(examples[2]))),
          { sequence_number: 5 },
          msg(6, Buffer.from([0xff, 0xfe, 0xfd]).toString('base64')),
        ],
        links: { next: null },
      },
    }));
    const r = await readTopicEvents(BASE, TOPIC, { fetch });
    expect(r.events.map((e) => e.seq)).toEqual([4]);
    expect(r.invalid.map((i) => i.seq)).toEqual([1, 2, 3, 5, 6]);
    expect(r.invalid[0]!.reason).toMatch(/base64/);
    expect(r.invalid[1]!.reason).toMatch(/JSON/);
    expect(r.invalid[2]!.reason).toMatch(/^schema: txId/);
    expect(r.invalid[3]!.reason).toMatch(/missing/);
    expect(r.invalid[4]!.reason).toMatch(/UTF-8/);
  });

  it('throws on a transport error (not topic content)', async () => {
    const { fetch } = fakeFetch(() => ({ status: 503 }));
    await expect(readTopicEvents(BASE, TOPIC, { fetch })).rejects.toThrow(/503/);
  });
});

describe('getTransaction', () => {
  const TX = '0.0.9185802@1700000000.123456789';
  const MIRROR_TX = '0.0.9185802-1700000000-123456789';

  it('returns found: false on 404', async () => {
    const { fetch, urls } = fakeFetch(() => ({ status: 404, body: { _status: {} } }));
    expect(await getTransaction(BASE, TX, { fetch })).toEqual({ found: false });
    expect(urls[0]!.pathname).toBe(`/api/v1/transactions/${MIRROR_TX}`);
  });

  it('maps the mirror shape and prefers the user-submitted SUCCESS entry', async () => {
    const { fetch } = fakeFetch(() => ({
      status: 200,
      body: {
        transactions: [
          {
            transaction_id: MIRROR_TX,
            nonce: 0,
            scheduled: false,
            result: 'DUPLICATE_TRANSACTION',
            consensus_timestamp: '1.1',
            charged_tx_fee: 1,
            token_transfers: [],
            transfers: [],
          },
          {
            transaction_id: MIRROR_TX,
            nonce: 0,
            scheduled: false,
            result: 'SUCCESS',
            consensus_timestamp: '1700000001.000000002',
            charged_tx_fee: 123456,
            token_transfers: [
              { token_id: '0.0.429274', account: '0.0.7777', amount: -10000, is_approval: false },
              { token_id: '0.0.429274', account: '0.0.1234', amount: 10000, is_approval: false },
            ],
            transfers: [{ account: '0.0.9185802', amount: -123456, is_approval: false }],
          },
          {
            transaction_id: MIRROR_TX,
            nonce: 1,
            scheduled: false,
            result: 'SUCCESS',
            consensus_timestamp: '9.9',
          },
        ],
      },
    }));
    expect(await getTransaction(BASE, TX, { fetch })).toEqual({
      found: true,
      result: 'SUCCESS',
      consensusTimestamp: '1700000001.000000002',
      chargedFee: '123456',
      tokenTransfers: [
        { tokenId: '0.0.429274', account: '0.0.7777', amount: '-10000' },
        { tokenId: '0.0.429274', account: '0.0.1234', amount: '10000' },
      ],
      transfers: [{ account: '0.0.9185802', amount: '-123456' }],
    });
  });

  it('throws on a non-404 error status', async () => {
    const { fetch } = fakeFetch(() => ({ status: 500 }));
    await expect(getTransaction(BASE, TX, { fetch })).rejects.toThrow(/500/);
  });
});

describe('browser safety', () => {
  it('mirror.ts and hcs-event.ts import nothing from node:* or the index', () => {
    for (const f of ['mirror.ts', 'hcs-event.ts', 'common.ts']) {
      const src = readFileSync(fileURLToPath(new URL(`../src/${f}`, import.meta.url)), 'utf8');
      const imports = [...src.matchAll(/from '([^']+)'/g)].map((m) => m[1]);
      expect(imports.filter((i) => i!.startsWith('node:') || i === './index.js')).toEqual([]);
      expect(src).not.toMatch(/\bBuffer\./);
    }
  });
});

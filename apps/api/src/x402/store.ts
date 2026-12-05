import type { CheckReport } from '@sentinel/shared';

/** A 200 response exactly as first sent, so a replay can return it byte-for-byte. */
export interface StoredResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export type IdempotencyState = 'reserved' | 'completed' | 'uncertain';

interface EntryBase {
  bodyHash: string;
  /** The buyer's payment transaction (`0.0.X@s.n`), parsed from the signed bytes, if it parsed. */
  payTxId?: string;
  /** Epoch milliseconds. */
  createdAt: number;
  updatedAt: number;
}

export type IdempotencyEntry =
  | (EntryBase & { state: 'reserved' })
  /** Settle threw and the mirror could not say whether the payment landed. */
  | (EntryBase & { state: 'uncertain'; report?: CheckReport })
  | (EntryBase & { state: 'completed'; response: StoredResponse });

/**
 * One entry per x402 payment (keyed by the hash of the signed payment), so a payment buys
 * exactly one check and a retry of the same request gets the same answer.
 */
export interface IdempotencyStore {
  get(key: string): Promise<IdempotencyEntry | undefined>;
  /** Atomic put-if-absent. Returns false if the key already has an entry in any state. */
  reserve(key: string, bodyHash: string, payTxId?: string): Promise<boolean>;
  /** Mark a key as done and keep the response for replays. */
  complete(key: string, bodyHash: string, response: StoredResponse): Promise<void>;
  /** Drop a reserved or uncertain entry, so the buyer can retry. Completed entries stay. */
  release(key: string): Promise<void>;
  /** Settlement outcome unknown: keep the entry (and the report, if any) for a later retry. */
  markUncertain(key: string, report?: CheckReport): Promise<void>;
  /**
   * Compare-and-set an uncertain or stale reserved entry back to a fresh `reserved`, so only one
   * request recovers it. Returns false if the entry changed since `seen` was read.
   */
  claim(key: string, seen: Pick<IdempotencyEntry, 'state' | 'updatedAt'>): Promise<boolean>;
}

export interface StoreOptions {
  /** Clock in epoch ms. Tests inject one to age reservations. */
  now?: () => number;
}

/** Single-process store. Entries live for the life of the process. */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<string, IdempotencyEntry>();
  private readonly now: () => number;

  constructor(opts: StoreOptions = {}) {
    this.now = opts.now ?? Date.now;
  }

  async get(key: string): Promise<IdempotencyEntry | undefined> {
    const e = this.entries.get(key);
    return e && structuredClone(e);
  }

  async reserve(key: string, bodyHash: string, payTxId?: string): Promise<boolean> {
    // No await between the check and the set, so this is atomic on the event loop.
    if (this.entries.has(key)) return false;
    const t = this.now();
    this.entries.set(key, {
      state: 'reserved',
      bodyHash,
      ...(payTxId !== undefined ? { payTxId } : {}),
      createdAt: t,
      updatedAt: t,
    });
    return true;
  }

  async complete(key: string, bodyHash: string, response: StoredResponse): Promise<void> {
    const prev = this.entries.get(key);
    const t = this.now();
    this.entries.set(key, {
      state: 'completed',
      bodyHash,
      response,
      ...(prev?.payTxId !== undefined ? { payTxId: prev.payTxId } : {}),
      createdAt: prev?.createdAt ?? t,
      updatedAt: t,
    });
  }

  async release(key: string): Promise<void> {
    const e = this.entries.get(key);
    if (e && e.state !== 'completed') this.entries.delete(key);
  }

  async markUncertain(key: string, report?: CheckReport): Promise<void> {
    const e = this.entries.get(key);
    if (!e || e.state === 'completed') return;
    const { bodyHash, payTxId, createdAt } = e;
    this.entries.set(key, {
      state: 'uncertain',
      bodyHash,
      ...(payTxId !== undefined ? { payTxId } : {}),
      ...(report !== undefined ? { report } : {}),
      createdAt,
      updatedAt: this.now(),
    });
  }

  async claim(key: string, seen: Pick<IdempotencyEntry, 'state' | 'updatedAt'>): Promise<boolean> {
    const e = this.entries.get(key);
    if (!e || e.state === 'completed' || e.state !== seen.state || e.updatedAt !== seen.updatedAt) {
      return false;
    }
    const { bodyHash, payTxId, createdAt } = e;
    this.entries.set(key, {
      state: 'reserved',
      bodyHash,
      ...(payTxId !== undefined ? { payTxId } : {}),
      createdAt,
      updatedAt: Math.max(this.now(), e.updatedAt + 1),
    });
    return true;
  }
}

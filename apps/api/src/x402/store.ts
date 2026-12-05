/** A 200 response exactly as first sent, so a replay can return it byte-for-byte. */
export interface StoredResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

export type IdempotencyEntry =
  | { state: 'reserved'; bodyHash: string }
  | { state: 'completed'; bodyHash: string; response: StoredResponse };

/**
 * One entry per x402 payment (keyed by the hash of the signed payment), so a payment buys
 * exactly one check and a retry of the same request gets the same answer.
 */
export interface IdempotencyStore {
  get(key: string): Promise<IdempotencyEntry | undefined>;
  /** Atomic put-if-absent. Returns false if the key is already reserved or completed. */
  reserve(key: string, bodyHash: string): Promise<boolean>;
  /** Mark a reserved key as done and keep the response for replays. */
  complete(key: string, bodyHash: string, response: StoredResponse): Promise<void>;
  /** Drop a reservation after a failure, so the buyer can retry with a fresh payment. */
  release(key: string): Promise<void>;
}

/** Single-process store. Entries live for the life of the process. */
export class InMemoryIdempotencyStore implements IdempotencyStore {
  private readonly entries = new Map<string, IdempotencyEntry>();

  async get(key: string): Promise<IdempotencyEntry | undefined> {
    return this.entries.get(key);
  }

  async reserve(key: string, bodyHash: string): Promise<boolean> {
    // No await between the check and the set, so this is atomic on the event loop.
    if (this.entries.has(key)) return false;
    this.entries.set(key, { state: 'reserved', bodyHash });
    return true;
  }

  async complete(key: string, bodyHash: string, response: StoredResponse): Promise<void> {
    this.entries.set(key, { state: 'completed', bodyHash, response });
  }

  async release(key: string): Promise<void> {
    const e = this.entries.get(key);
    if (e?.state === 'reserved') this.entries.delete(key);
  }
}

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CheckReport } from '@sentinel/shared';
import Database from 'better-sqlite3';
import type {
  IdempotencyEntry,
  IdempotencyState,
  IdempotencyStore,
  StoreOptions,
  StoredResponse,
} from './store.js';

interface Row {
  key: string;
  state: IdempotencyState;
  body_hash: string;
  /** completed: the StoredResponse; uncertain: `{ report }` or null; reserved: null. */
  response: string | null;
  pay_tx_id: string | null;
  created_at: number;
  updated_at: number;
}

function prepareStatements(db: Database.Database) {
  return {
    get: db.prepare<[string], Row>('SELECT * FROM idempotency WHERE key = ?'),
    reserve: db.prepare<[string, string, string | null, number, number]>(
      `INSERT OR IGNORE INTO idempotency (key, state, body_hash, response, pay_tx_id, created_at, updated_at)
       VALUES (?, 'reserved', ?, NULL, ?, ?, ?)`,
    ),
    complete: db.prepare<[string, string, string, number, number]>(
      `INSERT INTO idempotency (key, state, body_hash, response, pay_tx_id, created_at, updated_at)
       VALUES (?, 'completed', ?, ?, NULL, ?, ?)
       ON CONFLICT (key) DO UPDATE SET
         state = 'completed', body_hash = excluded.body_hash, response = excluded.response,
         updated_at = excluded.updated_at`,
    ),
    release: db.prepare<[string]>(`DELETE FROM idempotency WHERE key = ? AND state != 'completed'`),
    markUncertain: db.prepare<[string | null, number, string]>(
      `UPDATE idempotency SET state = 'uncertain', response = ?, updated_at = ?
       WHERE key = ? AND state != 'completed'`,
    ),
    claim: db.prepare<[number, string, string, number]>(
      `UPDATE idempotency SET state = 'reserved', response = NULL, updated_at = ?
       WHERE key = ? AND state = ? AND state != 'completed' AND updated_at = ?`,
    ),
  };
}

/**
 * Idempotency store that survives restarts (a Railway volume in production). One table keyed by
 * the payment key. better-sqlite3 is synchronous, so each method is one atomic statement.
 */
export class SqliteIdempotencyStore implements IdempotencyStore {
  private readonly db: Database.Database;
  private readonly now: () => number;
  private readonly stmt: ReturnType<typeof prepareStatements>;

  /** `path` is a file path or `:memory:`. The parent directory is created if missing. */
  constructor(path: string, opts: StoreOptions = {}) {
    if (path !== ':memory:' && !path.startsWith('file:')) {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.now = opts.now ?? Date.now;
    this.db = new Database(path);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('busy_timeout = 5000');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS idempotency (
        key        TEXT PRIMARY KEY,
        state      TEXT NOT NULL CHECK (state IN ('reserved', 'completed', 'uncertain')),
        body_hash  TEXT NOT NULL,
        response   TEXT,
        pay_tx_id  TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      )
    `);
    this.stmt = prepareStatements(this.db);
  }

  async get(key: string): Promise<IdempotencyEntry | undefined> {
    const row = this.stmt.get.get(key);
    if (!row) return undefined;
    const base = {
      bodyHash: row.body_hash,
      ...(row.pay_tx_id !== null ? { payTxId: row.pay_tx_id } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    switch (row.state) {
      case 'completed':
        return {
          state: 'completed',
          ...base,
          response: JSON.parse(row.response ?? 'null') as StoredResponse,
        };
      case 'uncertain': {
        const saved = row.response ? (JSON.parse(row.response) as { report?: CheckReport }) : {};
        return { state: 'uncertain', ...base, ...(saved.report ? { report: saved.report } : {}) };
      }
      default:
        return { state: 'reserved', ...base };
    }
  }

  async reserve(key: string, bodyHash: string, payTxId?: string): Promise<boolean> {
    const t = this.now();
    return this.stmt.reserve.run(key, bodyHash, payTxId ?? null, t, t).changes === 1;
  }

  async complete(key: string, bodyHash: string, response: StoredResponse): Promise<void> {
    const t = this.now();
    this.stmt.complete.run(key, bodyHash, JSON.stringify(response), t, t);
  }

  async release(key: string): Promise<void> {
    this.stmt.release.run(key);
  }

  async markUncertain(key: string, report?: CheckReport): Promise<void> {
    this.stmt.markUncertain.run(report ? JSON.stringify({ report }) : null, this.now(), key);
  }

  async claim(key: string, seen: Pick<IdempotencyEntry, 'state' | 'updatedAt'>): Promise<boolean> {
    const t = Math.max(this.now(), seen.updatedAt + 1);
    return this.stmt.claim.run(t, key, seen.state, seen.updatedAt).changes === 1;
  }

  close(): void {
    this.db.close();
  }
}

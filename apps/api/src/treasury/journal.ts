import Database from 'better-sqlite3';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { CheckReport, HcsEvent } from '@sentinel/shared';
import type { PublishResult } from '../hedera/publisher.js';
import type { ModelIntent, Spend } from './policy.js';

export type Fill = {
  status: 'filled' | 'failed';
  received: string;
  spent: string;
  fee: string;
  consensus: string;
  result: string;
};
export type Run = {
  id: string;
  at: number;
  status: 'planning' | 'allowance_pending' | 'refused' | 'pending' | 'filled' | 'failed';
  reports: CheckReport[];
  reason?: string;
  intent?: ModelIntent;
  balances?: { hbar: string; usdc: string };
  targetUsdcBps?: number;
  allowance?: {
    id: string;
    amount: string;
    feeCap: string;
    receipt?: { result: string; fee: string; consensus: string };
  };
  proposal?: { direction: CheckReport['direction']; amountIn: string };
  tx?: {
    id: string;
    input: string;
    sellHbar: boolean;
    feeCap: string;
    minOut: string;
    deadline: number;
    report: CheckReport;
  };
  fill?: Fill;
  history?: string[];
  proof?: { event: HcsEvent; receipt?: PublishResult }[];
};
type Payment = {
  requestId: string;
  body: string;
  signature: string;
  cost: string;
  at: number;
  settlement: string | null;
};
export class Journal {
  private db: Database.Database;
  private guard: Database.Database;
  private readonly inspectOnly: boolean;
  /** `readonly` opens an existing journal for inspection: no files are created or written. */
  constructor(path: string, account: string, opts: { readonly?: boolean } = {}) {
    this.inspectOnly = opts.readonly === true;
    if (this.inspectOnly) {
      this.db = new Database(path, { readonly: true, fileMustExist: true });
      this.guard = this.db;
      const owner = this.db.prepare('SELECT account FROM owner').get() as
        { account: string } | undefined;
      if (owner && owner.account !== account) throw new Error('State belongs to another trader');
      return;
    }
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new Database(path);
    this.guard = new Database(path + '.lock.sqlite', { timeout: 0 });
    this.db.pragma('synchronous = FULL');
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS owner (slot INTEGER PRIMARY KEY CHECK(slot=1),account TEXT NOT NULL); CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, data TEXT NOT NULL); CREATE TABLE IF NOT EXISTS payments(requestId TEXT PRIMARY KEY,body TEXT NOT NULL,signature TEXT NOT NULL,cost TEXT NOT NULL,at INTEGER NOT NULL,settlement TEXT)',
    );
    this.db.prepare('INSERT OR IGNORE INTO owner VALUES(1,?)').run(account);
    if (
      (this.db.prepare('SELECT account FROM owner').get() as { account: string }).account !==
      account
    )
      throw new Error('State belongs to another trader');
  }
  async exclusive<T>(fn: () => Promise<T>) {
    // Separate from the journal so each state transition survives a process crash.
    this.guard.exec('BEGIN IMMEDIATE');
    try {
      return await fn();
    } finally {
      this.guard.exec('ROLLBACK');
    }
  }
  close() {
    if (!this.inspectOnly) this.guard.close();
    this.db.close();
  }
  all(): Run[] {
    return (
      this.db.prepare('SELECT data FROM runs ORDER BY rowid').all() as { data: string }[]
    ).map((r) => JSON.parse(r.data));
  }
  save(r: Run) {
    this.db
      .prepare('INSERT INTO runs VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data')
      .run(r.id, JSON.stringify(r));
  }
  spent(now: number): Spend {
    const sum = { hbar: 0n, usdc: 0n };
    for (const r of this.all()) {
      if (r.allowance) {
        const rec = r.allowance.receipt;
        if (!rec || Number(rec.consensus.split('.')[0]) * 1000 > now - 86400000)
          sum.hbar += BigInt(rec?.fee ?? r.allowance.feeCap);
      }
      if (!r.tx || (r.status !== 'pending' && !r.fill)) continue;
      if (r.fill && Number(r.fill.consensus.split('.')[0]) * 1000 <= now - 86400000) continue;
      const amount = BigInt(r.fill?.spent ?? r.tx.input);
      if (r.tx.sellHbar) sum.hbar += amount;
      else sum.usdc += amount;
      sum.hbar += BigInt(r.fill?.fee ?? r.tx.feeCap);
    }
    for (const p of this.db
      .prepare('SELECT cost FROM payments WHERE at > ? OR settlement IS NULL')
      .all(now - 86400000) as { cost: string }[])
      sum.usdc += BigInt(p.cost);
    return sum;
  }
  paymentReceipts() {
    return this.db.prepare('SELECT requestId, cost, settlement FROM payments').all() as Pick<
      Payment,
      'requestId' | 'cost' | 'settlement'
    >[];
  }
  payment(id: string) {
    return this.db.prepare('SELECT * FROM payments WHERE requestId=?').get(id) as
      Payment | undefined;
  }
  reservePayment(p: Omit<Payment, 'settlement'>) {
    this.db
      .prepare('INSERT INTO payments VALUES(@requestId,@body,@signature,@cost,@at,NULL)')
      .run(p);
  }
  settled(id: string, tx: string) {
    this.db.prepare('UPDATE payments SET settlement=? WHERE requestId=?').run(tx, id);
  }
}

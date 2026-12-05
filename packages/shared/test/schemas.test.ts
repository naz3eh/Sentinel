import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import { describe, expect, it } from 'vitest';
import {
  CheckReport,
  CheckReportWithoutHash,
  HCS_MAX_BYTES,
  HcsEvent,
  computeReportHash,
  serializeHcsEvent,
  verifyReportHash,
  withReportHash,
} from '../src/index.js';

const sharedDir = fileURLToPath(new URL('../../../shared/', import.meta.url));
const readJson = (rel: string): unknown => JSON.parse(readFileSync(sharedDir + rel, 'utf8'));

const checkReportSchema = readJson('check-report.schema.json') as object;
const hcsEventSchema = readJson('hcs-event.schema.json') as object;
const exampleReport = readJson('examples/check-report.example.json') as CheckReport;
const exampleEvents = readJson('examples/hcs-events.example.json') as HcsEvent[];

// ajv-formats is CJS with only a default export; under NodeNext its types come through as the
// module namespace, so unwrap .default (present at runtime too via module.exports.default).
const addFormats = addFormatsModule.default;
// strictRequired is off: the schema's allOf/if/then names properties defined at the top level,
// which is valid JSON Schema but trips ajv's extra lint.
const ajv = new Ajv2020({ strict: true, strictRequired: false, allErrors: true });
addFormats(ajv);
const ajvReport = ajv.compile(checkReportSchema);
const ajvEvent = ajv.compile(hcsEventSchema);

const clone = <T>(v: T): T => structuredClone(v);

type Validator = (v: unknown) => boolean;
const reportValidators: [string, Validator][] = [
  ['zod', (v) => CheckReport.safeParse(v).success],
  ['ajv', (v) => ajvReport(v) as boolean],
];
const eventValidators: [string, Validator][] = [
  ['zod', (v) => HcsEvent.safeParse(v).success],
  ['ajv', (v) => ajvEvent(v) as boolean],
];

const decisionEvent = exampleEvents.find((e) => e.type === 'decision')!;
const swapEvent = exampleEvents.find((e) => e.type === 'swap_result')!;

describe.each(reportValidators)('check report (%s)', (_name, valid) => {
  it('accepts the example', () => {
    expect(valid(exampleReport)).toBe(true);
  });

  it('accepts a valid accept/OK variant', () => {
    expect(valid({ ...clone(exampleReport), verdict: 'accept', reasonCode: 'OK' })).toBe(true);
  });

  it('accepts a valid wait/ORACLE_STALE variant with largestPassingSize = null', () => {
    const r = { ...clone(exampleReport), verdict: 'wait', reasonCode: 'ORACLE_STALE' };
    expect(valid({ ...r, largestPassingSize: null })).toBe(true);
  });

  it('rejects accept + PRICE_IMPACT_EXCEEDED', () => {
    expect(valid({ ...clone(exampleReport), verdict: 'accept' })).toBe(false);
  });

  it('rejects resize with largestPassingSize = null', () => {
    expect(valid({ ...clone(exampleReport), largestPassingSize: null })).toBe(false);
  });

  it('rejects resize + ORACLE_STALE', () => {
    expect(valid({ ...clone(exampleReport), reasonCode: 'ORACLE_STALE' })).toBe(false);
  });

  it('rejects wait + OK', () => {
    expect(valid({ ...clone(exampleReport), verdict: 'wait', reasonCode: 'OK' })).toBe(false);
  });

  it('rejects a token symbol in place of an ID', () => {
    const r = clone(exampleReport);
    r.tokenIn.id = 'HBAR';
    expect(valid(r)).toBe(false);
  });

  it('rejects a decimal amount', () => {
    expect(valid({ ...clone(exampleReport), amountIn: '5000.5' })).toBe(false);
  });

  it('rejects an unknown top-level property', () => {
    expect(valid({ ...clone(exampleReport), extra: 1 })).toBe(false);
  });

  it('rejects an unknown nested property', () => {
    const r = clone(exampleReport) as unknown as { limits: Record<string, unknown> };
    r.limits.extra = 1;
    expect(valid(r)).toBe(false);
  });

  it('rejects a missing required field', () => {
    const r = clone(exampleReport) as Partial<CheckReport>;
    delete r.verdict;
    expect(valid(r)).toBe(false);
  });
});

describe.each(eventValidators)('hcs event (%s)', (_name, valid) => {
  it.each(exampleEvents.map((e) => [e.type, e] as const))('accepts example %s', (_t, e) => {
    expect(valid(e)).toBe(true);
  });

  it('rejects a swap_result without receivedOut', () => {
    const e = clone(swapEvent) as Partial<HcsEvent>;
    delete e.receivedOut;
    expect(valid(e)).toBe(false);
  });

  it('rejects a decision without verdict', () => {
    const e = clone(decisionEvent) as Partial<HcsEvent>;
    delete e.verdict;
    expect(valid(e)).toBe(false);
  });

  it('rejects a token symbol as amount.asset', () => {
    const e = clone(decisionEvent);
    e.amount.asset = 'HBAR';
    expect(valid(e)).toBe(false);
  });

  it('rejects a decimal amount.raw', () => {
    const e = clone(decisionEvent);
    e.amount.raw = '5000.5';
    expect(valid(e)).toBe(false);
  });

  it('rejects an unknown extra property', () => {
    expect(valid({ ...clone(decisionEvent), extra: 1 })).toBe(false);
  });

  it('accepts a txId at the digit caps', () => {
    const txId = `0.0.${'9'.repeat(10)}@${'9'.repeat(12)}.${'9'.repeat(9)}`;
    expect(valid({ ...clone(swapEvent), txId })).toBe(true);
  });

  it('rejects a txId with 13 seconds digits', () => {
    expect(valid({ ...clone(swapEvent), txId: `0.0.1111@${'1'.repeat(13)}.0` })).toBe(false);
  });
});

describe('CheckReportWithoutHash', () => {
  it('accepts the example minus reportHash', () => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { reportHash: _h, ...rest } = clone(exampleReport);
    expect(CheckReportWithoutHash.safeParse(rest).success).toBe(true);
  });

  it('rejects the example with reportHash (strict)', () => {
    expect(CheckReportWithoutHash.safeParse(clone(exampleReport)).success).toBe(false);
  });

  it('applies the verdict mapping', () => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { reportHash: _h, ...rest } = clone(exampleReport);
    expect(
      CheckReportWithoutHash.safeParse({ ...rest, verdict: 'wait', reasonCode: 'OK' }).success,
    ).toBe(false);
  });
});

describe('serializeHcsEvent', () => {
  it.each(exampleEvents.map((e) => [e.type, e] as const))(
    'example %s fits in one HCS chunk',
    (_t, e) => {
      const s = serializeHcsEvent(e);
      expect(Buffer.byteLength(s, 'utf8')).toBeLessThanOrEqual(HCS_MAX_BYTES);
      expect(JSON.parse(s)).toEqual(e);
    },
  );

  it('throws on an oversized event', () => {
    // txId is now capped, so it can no longer inflate an event. Strings are still capped in
    // characters, not bytes: JSON.stringify escapes a control character to 6 bytes (\u0001), so
    // counterparty.id (max 80) and settlementId (max 100) alone reach 1080 bytes.
    const big: HcsEvent = {
      ...clone(swapEvent),
      counterparty: { id: '\u0001'.repeat(80), team: false },
      settlementId: '\u0001'.repeat(100),
    };
    expect(HcsEvent.safeParse(big).success).toBe(true);
    expect(ajvEvent(big)).toBe(true);
    expect(() => serializeHcsEvent(big)).toThrow(/byte limit/);
  });

  it('throws on an invalid event', () => {
    const e = clone(swapEvent) as Partial<HcsEvent>;
    delete e.txId;
    expect(() => serializeHcsEvent(e as HcsEvent)).toThrow();
  });
});

describe('reportHash', () => {
  it('is stable under key reordering', () => {
    const reversed = Object.fromEntries(
      Object.entries(exampleReport).reverse(),
    ) as unknown as CheckReport;
    reversed.limits = Object.fromEntries(
      Object.entries(exampleReport.limits).reverse(),
    ) as CheckReport['limits'];
    expect(JSON.stringify(reversed)).not.toBe(JSON.stringify(exampleReport));
    expect(computeReportHash(reversed)).toBe(computeReportHash(exampleReport));
  });

  it('ignores the existing reportHash field', () => {
    const r = { ...clone(exampleReport), reportHash: 'sha256:' + '0'.repeat(64) };
    expect(computeReportHash(r)).toBe(computeReportHash(exampleReport));
  });

  it('changes when any field changes', () => {
    const base = computeReportHash(exampleReport);
    const mutations: ((r: CheckReport) => void)[] = [
      (r) => (r.amountIn = '500000000001'),
      (r) => (r.verdict = 'accept'),
      (r) => (r.reason = r.reason + ' '),
      (r) => (r.limits.maxSlippageBps = 51),
      (r) => (r.quotes[0]!.amountOut = '1795001'),
      (r) => (r.oracle.feeds[0]!.stale = true),
      (r) => (r.largestPassingSize = null),
      (r) => (r.tokenOut.decimals = 7),
    ];
    for (const m of mutations) {
      const r = clone(exampleReport);
      m(r);
      expect(computeReportHash(r)).not.toBe(base);
    }
  });

  it('every top-level field contributes to the hash', () => {
    const base = computeReportHash(exampleReport);
    for (const key of Object.keys(exampleReport)) {
      if (key === 'reportHash') continue;
      const r = clone(exampleReport) as unknown as Record<string, unknown>;
      r[key] = '__changed__';
      expect(computeReportHash(r as unknown as CheckReport), key).not.toBe(base);
    }
  });

  it('withReportHash produces a schema-valid report that verifies', () => {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    const { reportHash: _h, ...rest } = clone(exampleReport);
    const r = withReportHash(rest);
    expect(verifyReportHash(r)).toBe(true);
    expect(CheckReport.safeParse(r).success).toBe(true);
    expect(ajvReport(r)).toBe(true);
    expect(verifyReportHash({ ...r, amountIn: '1' })).toBe(false);
  });

  it('example fixture reportHash matches computeReportHash', () => {
    expect(computeReportHash(exampleReport)).toBe(exampleReport.reportHash);
  });
});

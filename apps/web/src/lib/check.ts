// "Try a check": build a POST /v1/check body and call the free sample mode.
// Type-only import: erased at build, so the package index (node:crypto) never reaches the browser.
import type { CheckReport } from '@sentinel/shared';
import { toRaw } from './units';

export type Direction = 'HBAR_TO_USDC' | 'USDC_TO_HBAR';

export interface CheckForm {
  direction: Direction;
  /** Size in tokenIn's human units, e.g. `100` HBAR. */
  size: string;
  maxPriceImpactBps: string;
  maxSlippageBps: string;
  maxOracleDeviationBps: string;
}

export interface CheckBody {
  direction: Direction;
  amountIn: string;
  limits: {
    maxPriceImpactBps: number;
    maxSlippageBps: number;
    maxOracleDeviationBps?: number;
  };
}

export const inputDecimals = (d: Direction): number => (d === 'HBAR_TO_USDC' ? 8 : 6);
export const inputUnit = (d: Direction): string => (d === 'HBAR_TO_USDC' ? 'HBAR' : 'USDC');

function bps(v: string, label: string, optional: boolean): number | undefined | string {
  const t = v.trim();
  if (t === '' && optional) return undefined;
  if (!/^\d{1,6}$/.test(t) || Number(t) > 100000) return `${label} must be a whole number of bps`;
  return Number(t);
}

export function buildCheckBody(f: CheckForm): { ok: true; body: CheckBody } | { ok: false; error: string } {
  const amountIn = toRaw(f.size, inputDecimals(f.direction));
  if (!amountIn) {
    return { ok: false, error: `Size must be a positive amount of ${inputUnit(f.direction)}` };
  }
  const impact = bps(f.maxPriceImpactBps, 'Max price impact', false);
  const slip = bps(f.maxSlippageBps, 'Max slippage', false);
  const dev = bps(f.maxOracleDeviationBps, 'Max oracle deviation', true);
  for (const v of [impact, slip, dev]) if (typeof v === 'string') return { ok: false, error: v };
  const limits: CheckBody['limits'] = {
    maxPriceImpactBps: impact as number,
    maxSlippageBps: slip as number,
  };
  if (dev !== undefined) limits.maxOracleDeviationBps = dev as number;
  return { ok: true, body: { direction: f.direction, amountIn, limits } };
}

export type SampleResult =
  | { ok: true; report: CheckReport; raw: unknown }
  | { ok: false; message: string; raw?: unknown };

/** POST the body to a check endpoint (`.../v1/check`, e.g. resolved from ENS) in free sample mode. */
export async function runSampleCheck(endpoint: string, body: CheckBody): Promise<SampleResult> {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return { ok: false, message: `The check endpoint is not a valid URL.` };
  }
  url.searchParams.set('mode', 'sample');
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    return { ok: false, message: `Could not reach the check API at ${url.origin}.` };
  }
  let json: unknown;
  try {
    json = await res.json();
  } catch {
    return { ok: false, message: `The check API answered HTTP ${res.status} without JSON.` };
  }
  const obj = (json ?? {}) as { report?: unknown; message?: unknown };
  if (!res.ok || typeof obj.report !== 'object' || obj.report === null) {
    const msg = typeof obj.message === 'string' ? obj.message : `HTTP ${res.status}`;
    return { ok: false, message: `The check did not complete: ${msg}`, raw: json };
  }
  return { ok: true, report: obj.report as CheckReport, raw: json };
}

export interface SourceAge {
  label: string;
  seconds: number;
  stale?: boolean;
}

/** Age of each data source at report time: oracle feeds, then the pool quote at the asked size. */
export function sourceAges(r: CheckReport): SourceAge[] {
  const ages: SourceAge[] = (r.oracle?.feeds ?? []).map((f) => ({
    label: `Chainlink ${f.pair}`,
    seconds: f.ageSeconds,
    stale: f.stale,
  }));
  const q = r.quotes?.find((x) => x.amountIn === r.amountIn) ?? r.quotes?.[0];
  if (q) {
    const s = Math.round((Date.parse(r.generatedAt) - Date.parse(q.quotedAt)) / 1000);
    if (Number.isFinite(s)) ages.push({ label: 'SaucerSwap quote', seconds: Math.max(0, s) });
  }
  return ages;
}

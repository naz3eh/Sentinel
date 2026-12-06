// Trader configuration. The treasury CLI, the demo preflight and the associate helper read
// apps/api/.env.trader (or TRADER_ENV_FILE) when it exists. Variables already in the environment
// win over the file. Nothing here prints values.
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';
import type { Caps } from './policy.js';

export const DEFAULT_TRADER_ENV_FILE = fileURLToPath(new URL('../../.env.trader', import.meta.url));

type Env = Record<string, string | undefined>;

export function traderEnvPath(env: Env = process.env) {
  return resolve(env.TRADER_ENV_FILE || DEFAULT_TRADER_ENV_FILE);
}

/**
 * Same precedence as process.loadEnvFile: a key already set in `env` is never overwritten.
 * A blank value in the file counts as unset, so `TRADER_STOP_FILE=` cannot become the working
 * directory (which exists, and would read as an active kill switch).
 */
export function mergeEnvText(env: Env, text: string) {
  const applied: string[] = [];
  for (const [key, value] of Object.entries(parseEnv(text))) {
    if (env[key] !== undefined || !value) continue;
    env[key] = value;
    applied.push(key);
  }
  return applied;
}

/**
 * Load the trader env file into `env`. A missing default file is fine (real env vars may be set).
 * A TRADER_ENV_FILE that points nowhere is an error, so a typo cannot silently drop the config.
 */
export function loadTraderEnv(env: Env = process.env) {
  const path = traderEnvPath(env);
  if (!existsSync(path)) {
    if (env.TRADER_ENV_FILE) throw new Error('TRADER_ENV_FILE points to a missing file: ' + path);
    return { path, loaded: false, applied: [] as string[] };
  }
  return { path, loaded: true, applied: mergeEnvText(env, readFileSync(path, 'utf8')) };
}

/** Settings `treasury run` refuses to start without. */
export const RUN_REQUIRED = [
  'TRADER_ACCOUNT_ID',
  'TRADER_KEY',
  'CHECK_SERVICE_URL',
  'SELLER_ACCOUNT_ID',
  'INTERNAL_EVENTS_SECRET',
  'TRADER_MODEL_URL',
  'TRADER_MODEL',
  'TRADER_CHECK_MAX_USDC',
  'TRADER_HBAR_PER_TRADE',
  'TRADER_USDC_PER_TRADE',
  'TRADER_HBAR_PER_DAY',
  'TRADER_USDC_PER_DAY',
  'TRADER_HBAR_RESERVE',
  'TRADER_MAX_FEE',
] as const;

/** Parse the spending caps exactly as `treasury run` always has, collecting every problem. */
export function parseCaps(env: Env = process.env): {
  caps?: Caps;
  missing: string[];
  invalid: string[];
} {
  const missing: string[] = [],
    invalid: string[] = [];
  const atomic = (k: string) => {
    const name = 'TRADER_' + k;
    const v = env[name];
    if (!v) {
      missing.push(name);
      return 0n;
    }
    if (!/^[1-9]\d{0,17}$/.test(v)) {
      invalid.push(k + ' must be a positive atomic amount');
      return 0n;
    }
    return BigInt(v);
  };
  const bps = (k: string, def: number) => {
    const v = Number(env[k] ?? def);
    if (!Number.isInteger(v) || v < 0 || v > 10000) invalid.push('Invalid ' + k);
    return v;
  };
  const caps: Caps = {
    checkPrice: atomic('CHECK_MAX_USDC'),
    targetUsdcBps: bps('TRADER_TARGET_USDC_BPS', 5000),
    bandBps: bps('TRADER_BAND_BPS', 100),
    hbarPerTrade: atomic('HBAR_PER_TRADE'),
    usdcPerTrade: atomic('USDC_PER_TRADE'),
    hbarPerDay: atomic('HBAR_PER_DAY'),
    usdcPerDay: atomic('USDC_PER_DAY'),
    reserve: atomic('HBAR_RESERVE'),
    fee: atomic('MAX_FEE'),
  };
  return missing.length || invalid.length ? { missing, invalid } : { caps, missing, invalid };
}

/** The CLI's form: the first problem as an Error, same messages as before. */
export function readCaps(env: Env = process.env): Caps {
  const { caps, missing, invalid } = parseCaps(env);
  if (caps) return caps;
  throw new Error(missing.length ? 'Set ' + missing[0] : invalid[0]);
}

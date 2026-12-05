// Shared helpers for the operator scripts. Loads the repo-root .env, validates it with the API's
// own config schema, and never prints key material.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig, type Config } from '../src/config.js';

export const ROOT_ENV_PATH = fileURLToPath(new URL('../../../.env', import.meta.url));
export const USDC_TESTNET = '0.0.429274';

export function fail(msg: string): never {
  console.error(`error: ${msg}`);
  process.exit(1);
}

/**
 * Load the repo-root .env (if present) into process.env, then validate. Exits with a clear message
 * when the file is missing and the needed variables are not already in the environment.
 */
export function loadScriptConfig(required: (keyof Config)[] = []): Config {
  const hasFile = existsSync(ROOT_ENV_PATH);
  if (hasFile) process.loadEnvFile(ROOT_ENV_PATH);
  let config: Config;
  try {
    config = loadConfig(process.env);
  } catch (err) {
    fail((err as Error).message);
  }
  const envName: Partial<Record<keyof Config, string>> = {
    operatorId: 'HEDERA_OPERATOR_ID',
    operatorKey: 'HEDERA_OPERATOR_KEY',
    hcsTopicId: 'HCS_TOPIC_ID',
  };
  const missing = required.filter((k) => !config[k]).map((k) => envName[k] ?? k);
  if (missing.length > 0) {
    fail(
      `${missing.join(', ')} not set. ` +
        (hasFile
          ? `Add ${missing.length > 1 ? 'them' : 'it'} to ${ROOT_ENV_PATH}.`
          : `No .env found at ${ROOT_ENV_PATH}. Copy .env.example to .env and fill it in.`),
    );
  }
  return config;
}

export function flag(name: string): boolean {
  return process.argv.slice(2).includes(name);
}

export function option(name: string): string | undefined {
  const args = process.argv.slice(2);
  const i = args.indexOf(name);
  if (i >= 0) return args[i + 1];
  const eq = args.find((a) => a.startsWith(`${name}=`));
  return eq?.slice(name.length + 1);
}

/** GET a mirror REST path. Returns undefined on 404. */
export async function mirrorGet<T>(config: Config, path: string): Promise<T | undefined> {
  const url = `${config.mirrorNodeUrl.replace(/\/+$/, '')}${path}`;
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (res.status === 404) return undefined;
  if (!res.ok) throw new Error(`mirror node returned HTTP ${res.status} for ${url}`);
  return (await res.json()) as T;
}

export interface MirrorAccount {
  account: string;
  key: { _type: string; key: string } | null;
  balance: { balance: number; timestamp: string };
}

export async function isAssociated(
  config: Config,
  account: string,
  token: string,
): Promise<boolean> {
  const r = await mirrorGet<{ tokens: { token_id: string }[] }>(
    config,
    `/api/v1/accounts/${account}/tokens?token.id=${token}`,
  );
  return (r?.tokens ?? []).some((t) => t.token_id === token);
}

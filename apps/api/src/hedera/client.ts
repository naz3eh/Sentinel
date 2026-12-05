import { AccountId, Client, PrivateKey } from '@hiero-ledger/sdk';
import type { Config } from '../config.js';

/**
 * Parse the operator key from env. DER (hex starting with `30`) goes through fromStringDer; raw hex
 * (with or without `0x`) is treated as ECDSA secp256k1. Errors never include the key.
 */
export function parseOperatorKey(raw: string): PrivateKey {
  const text = raw.trim().replace(/^0x/i, '');
  if (!/^[0-9a-fA-F]+$/.test(text)) {
    throw new Error('HEDERA_OPERATOR_KEY is not hex or DER hex (value not shown)');
  }
  try {
    // A raw secp256k1 key is 32 bytes (64 hex chars); DER encodings are longer and start with 30.
    return text.length > 64 && text.startsWith('30')
      ? PrivateKey.fromStringDer(text)
      : PrivateKey.fromStringECDSA(text);
  } catch {
    throw new Error(
      'HEDERA_OPERATOR_KEY could not be parsed as an ECDSA or DER key (value not shown)',
    );
  }
}

/** A testnet or mainnet client with the operator set. Throws (without the key) if unset or bad. */
export function createHederaClient(
  config: Pick<Config, 'network' | 'operatorId' | 'operatorKey'>,
): Client {
  if (!config.operatorId || !config.operatorKey) {
    throw new Error('HEDERA_OPERATOR_ID and HEDERA_OPERATOR_KEY must both be set');
  }
  const key = parseOperatorKey(config.operatorKey);
  const client = config.network === 'hedera:mainnet' ? Client.forMainnet() : Client.forTestnet();
  client.setOperator(AccountId.fromString(config.operatorId), key);
  return client;
}

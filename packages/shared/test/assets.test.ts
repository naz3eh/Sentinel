import { describe, expect, it } from 'vitest';
import {
  ASSETS,
  assetLabel,
  assetSymbol,
  formatAmount,
  getAsset,
  isRevenueAsset,
} from '../src/assets.js';
import * as index from '../src/index.js';
import {
  ORACLE_DEVIATION_CEILING_BPS,
  POLICY_VERSION,
  TESTNET_DEVIATION_NOTE,
  oracleDeviationCeilingBps,
  policyVersionFor,
} from '../src/policy.js';

describe('asset registry', () => {
  it('takes payments in Circle USDC on testnet; SaucerSwap test USDC has no role', () => {
    expect(isRevenueAsset('hedera:testnet', '0.0.429274')).toBe(true);
    expect(isRevenueAsset('testnet', '0.0.429274')).toBe(true);
    expect(isRevenueAsset('hedera:testnet', '0.0.5449')).toBe(false);
    for (const id of ['0.0.0', '0.0.15058', '0.0.456858', '0.0.999']) {
      expect(isRevenueAsset('hedera:testnet', id)).toBe(false);
    }
    expect(isRevenueAsset('hedera:mainnet', '0.0.456858')).toBe(true);
    expect(isRevenueAsset('hedera:mainnet', '0.0.429274')).toBe(false);
    expect(isRevenueAsset('hedera:mainnet', '0.0.5449')).toBe(false);
    expect(isRevenueAsset('hedera:previewnet', '0.0.429274')).toBe(false);
  });

  it('has exact labels, roles and decimals', () => {
    expect(assetLabel('hedera:testnet', '0.0.5449')).toBe('SaucerSwap test USDC (0.0.5449)');
    expect(assetLabel('hedera:testnet', '0.0.429274')).toBe('Circle USDC (0.0.429274)');
    expect(assetLabel('hedera:testnet', '0.0.0')).toBe('HBAR');
    expect(assetLabel('hedera:testnet', '0.0.15058')).toBe('WHBAR (0.0.15058)');
    expect(assetLabel('hedera:mainnet', '0.0.456858')).toBe('Circle USDC (0.0.456858)');
    expect(assetLabel('mainnet', '0.0.0')).toBe('HBAR');
    expect(getAsset('hedera:testnet', '0.0.0')).toMatchObject({ decimals: 8, roles: ['native'] });
    expect(getAsset('hedera:testnet', '0.0.15058')).toMatchObject({
      symbol: 'WHBAR',
      decimals: 8,
      roles: ['wrapped'],
    });
    expect(getAsset('hedera:testnet', '0.0.5449')).toMatchObject({ decimals: 6, roles: [] });
    expect(getAsset('hedera:testnet', '0.0.429274')).toMatchObject({
      decimals: 6,
      roles: ['payment', 'swap'],
    });
    expect(getAsset('hedera:mainnet', '0.0.456858')).toMatchObject({
      decimals: 6,
      roles: ['payment', 'swap'],
    });
    for (const table of Object.values(ASSETS)) {
      for (const [id, a] of Object.entries(table)) expect(a.id).toBe(id);
    }
    expect(Object.isFrozen(ASSETS['hedera:testnet']['0.0.5449']!.roles)).toBe(true);
  });

  it('gives an unknown ID no symbol and a neutral label', () => {
    expect(assetLabel('hedera:testnet', '0.0.123')).toBe('Unknown token (0.0.123)');
    expect(assetSymbol('hedera:testnet', '0.0.123')).toBeUndefined();
    expect(getAsset('hedera:testnet', '0.0.123')).toBeUndefined();
    // Known on one network is unknown on the other; nothing is guessed from a symbol.
    expect(assetLabel('hedera:mainnet', '0.0.5449')).toBe('Unknown token (0.0.5449)');
    expect(assetSymbol('hedera:mainnet', '0.0.429274')).toBeUndefined();
    expect(getAsset('hedera:testnet', 'USDC')).toBeUndefined();
    expect(getAsset('hedera:testnet', 'toString')).toBeUndefined();
    expect(assetSymbol('hedera:testnet', '0.0.5449')).toBe('USDC');
  });

  it('formatAmount uses integer string math', () => {
    expect(formatAmount('0', 6)).toBe('0');
    expect(formatAmount('000', 6)).toBe('0');
    expect(formatAmount('-0', 6)).toBe('0');
    expect(formatAmount('1', 6)).toBe('0.000001');
    expect(formatAmount('10000', 6)).toBe('0.01');
    expect(formatAmount('1000000', 6)).toBe('1');
    expect(formatAmount('1500000', 6)).toBe('1.5');
    expect(formatAmount('00123', 2)).toBe('1.23');
    expect(formatAmount('-1', 8)).toBe('-0.00000001');
    expect(formatAmount('-150000000', 8)).toBe('-1.5');
    expect(formatAmount('42', 0)).toBe('42');
    expect(formatAmount(123456789n, 8)).toBe('1.23456789');
    // Beyond Number precision.
    expect(formatAmount('123456789012345678901234567890', 18)).toBe(
      '123456789012.34567890123456789',
    );
    expect(formatAmount('9007199254740993', 0)).toBe('9007199254740993');
    for (const bad of ['', '1.5', '1e6', ' 1', '+1', 'abc', '--1']) {
      expect(() => formatAmount(bad, 6)).toThrow(/not an integer/);
    }
    for (const d of [-1, 1.5, 37, Number.NaN])
      expect(() => formatAmount('1', d)).toThrow(/decimals/);
  });

  it('is exported from the package index', () => {
    expect(index.assetLabel).toBe(assetLabel);
    expect(index.isRevenueAsset).toBe(isRevenueAsset);
    expect(index.POLICY_VERSION).toBe(POLICY_VERSION);
  });
});

describe('policy constants', () => {
  it('has a per-network policy version and oracle-deviation ceiling', () => {
    expect(POLICY_VERSION).toEqual({
      'hedera:testnet': 'v1-direct-1-testnet',
      'hedera:mainnet': 'v1-direct-1',
    });
    expect(policyVersionFor('hedera:testnet')).toBe('v1-direct-1-testnet');
    expect(policyVersionFor('hedera:mainnet')).toBe('v1-direct-1');
    expect(ORACLE_DEVIATION_CEILING_BPS).toEqual({ 'hedera:testnet': 1000, 'hedera:mainnet': 150 });
    expect(oracleDeviationCeilingBps('hedera:testnet')).toBe(1000);
    expect(oracleDeviationCeilingBps('hedera:mainnet')).toBe(150);
    expect(TESTNET_DEVIATION_NOTE).toMatch(/Testnet pool is ~7% off market price/);
  });
});

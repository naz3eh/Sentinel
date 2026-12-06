// Offline unit tests for the pure parts of buy-a-check-mcp.ts. No network, no keys, no payments.
import { describe, expect, it } from 'vitest';
import { formatMcpResult } from './buy-a-check-mcp.js';

describe('formatMcpResult', () => {
  const structuredContent = {
    report: {
      verdict: 'accept',
      reasonCode: 'OK',
      reason: 'MOCK: within limits.',
      reportHash: `sha256:${'b'.repeat(64)}`,
    },
    settlement: {
      settlementId: '0.0.9185802@1700000000.123456789', // EXAMPLE tx id
      payer: '0.0.7777', // EXAMPLE account
    },
    sample: false,
  };

  it('prints the paid tool result like the REST flow', () => {
    expect(formatMcpResult({ structuredContent }).split('\n')).toEqual([
      'verdict:      ACCEPT (OK)',
      'reason:       MOCK: within limits.',
      'settlementId: 0.0.9185802@1700000000.123456789',
      'HashScan:     https://hashscan.io/testnet/transaction/0.0.9185802-1700000000-123456789',
      'payer:        0.0.7777',
      `reportHash:   sha256:${'b'.repeat(64)}`,
    ]);
  });

  it('rejects a sample or a payment-required result', () => {
    expect(() =>
      formatMcpResult({ structuredContent: { ...structuredContent, settlement: null } }),
    ).toThrow(/unexpected shape/);
    expect(() => formatMcpResult({ structuredContent: { x402Version: 2, accepts: [] } })).toThrow(
      /unexpected shape/,
    );
  });
});

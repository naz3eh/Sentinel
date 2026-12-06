import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import {
  AccountId,
  ContractExecuteTransaction,
  PrivateKey,
  Transaction,
  TransactionId,
} from '@hiero-ledger/sdk';
import { CheckReport, verifyReportHash, withReportHash, serializeHcsEvent } from '@sentinel/shared';
import { decodeFunctionData, parseAbi } from 'viem';
import { evaluateMarket } from '../src/markets/policy.js';
import { createMarketService } from '../src/check/live.js';
import {
  cycle,
  recover,
  chooseIntent,
  type WorkerPorts,
  type Order,
} from '../src/treasury/worker.js';
import { Journal, type Run } from '../src/treasury/journal.js';
import {
  bindReport,
  permit,
  propose,
  tokens,
  type Caps,
  type Balances,
} from '../src/treasury/policy.js';
import { buildSwap, reconcile, swapCall } from '../src/treasury/chain.js';

const ms = 1796484051000;
const trader = '0.0.12345',
  txid = trader + '@1796484050.000000001';
const asset = '0x0000000000000000000000000000000000000001';
const caps: Caps = {
  checkPrice: 10000n,
  targetUsdcBps: 5000,
  bandBps: 100,
  hbarPerTrade: 1000000000n,
  usdcPerTrade: 1000000n,
  hbarPerDay: 2000000000n,
  usdcPerDay: 3000000n,
  fee: 100000000n,
  reserve: 200000000n,
};
const balance: Balances = { hbar: 10300000000n, usdc: 100000n, associated: true, allowance: 0n };
const order: Order = {
  requestId: 'test-order-0001',
  direction: 'HBAR_TO_USDC',
  amountIn: '1000000000',
};
function report(o: Order = order, mode: 'sample' | 'paid' = 'paid', reserve = 10000000000000n) {
  const input = BigInt(o.amountIn),
    sell = o.direction === 'HBAR_TO_USDC';
  const unit = sell ? 100000000n : 1000000n;
  const quote = (n: bigint) => ({ input: n, output: sell ? n / 2000n : n * 2000n });
  return evaluateMarket(
    {
      requestId: o.requestId,
      network: 'hedera:testnet',
      tokenIn: sell ? '0.0.0' : tokens.usdc,
      tokenOut: sell ? tokens.usdc : '0.0.0',
      amountIn: o.amountIn,
    },
    {
      block: 1n,
      blockHash: '0x123',
      timestamp: ms / 1000,
      pool: asset,
      inputReserve: reserve,
      quotes: [...new Set([input < unit ? input : unit, input])].map(quote),
      hbar: {
        address: asset,
        answer: 5000000n,
        decimals: 8,
        updatedAt: ms / 1000 - 1,
        cadence: 86400,
      },
      usdc: {
        address: asset,
        answer: 100000000n,
        decimals: 8,
        updatedAt: ms / 1000 - 1,
        cadence: 86400,
      },
    },
    mode,
    ms / 1000,
  );
}
function harness() {
  const path = join(mkdtempSync(join(tmpdir(), 'sentinel-test-')), 'treasury.sqlite');
  const j = new Journal(path, trader);
  const send = vi.fn(async () => {});
  const p: WorkerPorts = {
    now: () => ms,
    stopped: () => false,
    balances: async () => balance,
    quote: async (o) => report(o, 'sample'),
    buy: async (o) => report(o),
    decide: async () => ({
      action: 'swap',
      reason: 'USDC is below target',
      amountIn: '1000000000',
    }),
    prepare: async () => ({ id: txid, send }),
    receipt: async () => null,
    publish: async (e) => {
      serializeHcsEvent(e);
      return { topicId: '0.0.555', sequenceNumber: 1, txId: txid };
    },
  };
  return { p, j, path, send };
}
describe('treasury decisions and restart behavior (simulated ledger)', () => {
  it('retains an uncertain original ID and budget across restart and a publishing outage', async () => {
    const { p, j, path, send } = harness();
    send.mockRejectedValueOnce(new Error('unknown submission'));
    await expect(cycle('restart-0001', j, p, caps)).rejects.toThrow('unknown submission');
    expect(j.all()[0]).toMatchObject({ status: 'pending', tx: { id: txid } });
    j.close();
    const next = new Journal(path, trader);
    expect(next.spent(ms + 2 * 86400000).hbar).toBe(caps.hbarPerTrade + caps.fee);
    await expect(cycle('another-0001', next, p, caps)).rejects.toThrow('outstanding');
    p.receipt = async () => ({
      status: 'filled',
      result: 'SUCCESS',
      spent: '1000000000',
      received: '500000',
      fee: '25',
      consensus: '1796484052.0',
    });
    const pub = p.publish;
    p.publish = async (e) => {
      if (e.type === 'swap_result') throw new Error('HCS offline');
      return pub(e);
    };
    await expect(cycle('restart-0001', next, p, caps)).rejects.toThrow('HCS offline');
    expect(next.all()[0]?.status).toBe('filled');
    p.publish = pub;
    const done = await cycle('restart-0001', next, p, caps);
    expect(done.proof?.every((e) => e.receipt)).toBe(true);
    expect(next.spent(ms).hbar).toBe(1000000025n);
    expect(next.spent(ms + 2 * 86400000).hbar).toBe(0n);
    expect(send).toHaveBeenCalledTimes(1);
    next.close();
  });
  it('enforces a kill switch flipped during preparation and refuses a stale report', async () => {
    for (const reason of ['KILL_SWITCH', 'REPORT_EXPIRED']) {
      const { j, p, send } = harness();
      const prepare = p.prepare;
      p.prepare = async (...args) => {
        const tx = await prepare(...args);
        if (reason === 'KILL_SWITCH') p.stopped = () => true;
        else p.now = () => ms + 60000;
        return tx;
      };
      expect((await cycle('blocked-0001', j, p, caps)).reason).toBe(reason);
      expect(send).not.toHaveBeenCalled();
      j.close();
    }
  });
  it('refuses an immediate swap even if the model copies the correct smaller size', async () => {
    const r = report(order, 'paid', 10000000000n);
    const decide = vi.fn(async () => ({
      action: 'swap',
      amountIn: r.largestPassingSize,
      reason: 'Use the reduced size',
    }));
    expect((await chooseIntent(decide, r, {})).refusal).toBe('INVALID_INTENT');
    expect(decide).toHaveBeenCalledWith(
      expect.objectContaining({
        permittedIntents: [
          { action: 'wait', amountIn: '0' },
          { action: 'resize', amountIn: r.largestPassingSize },
        ],
      }),
    );
  });
  it('requires a new paid report at the resized amount and a fresh local check before signing', async () => {
    const { j, p, send } = harness();
    const bought: Order[] = [];
    p.buy = async (o) => {
      bought.push(o);
      return report(o, 'paid', 10000000000n);
    };
    p.decide = async () => ({
      action: 'resize',
      amountIn: '100000000',
      reason: 'The full proposal exceeds the reserve limit',
    });
    const run = await cycle('resize-test-01', j, p, caps);
    expect(bought.map((o) => o.requestId)).toEqual([
      'resize-test-01-check',
      'resize-test-01-resize',
    ]);
    expect(run.tx).toMatchObject({
      input: '100000000',
      report: { mode: 'sample', requestId: 'resize-test-01-fresh' },
    });
    expect(run.proof?.[0]?.event).toMatchObject({ action: 'refuse', verdict: 'resize' });
    expect(send).toHaveBeenCalledOnce();
    j.close();
  });
  it('grants the exact reverse allowance once, recovers it, then rechecks before the swap', async () => {
    const { p, j, path, send } = harness();
    let allowance = 0n;
    p.balances = async () => ({ ...balance, usdc: 20000000n, allowance });
    const grant = vi.fn(async () => {});
    p.prepareAllowance = async (amount) => {
      expect(amount).toBe(1000000n);
      return { id: trader + '@1796484048.123456789', send: grant };
    };
    p.decide = async () => ({
      action: 'swap',
      amountIn: '1000000',
      reason: 'The USDC allocation is above target',
    });
    const bought: string[] = [];
    p.buy = async (o) => {
      bought.push(o.requestId);
      return report(o);
    };
    p.approvalReceipt = async () => null;
    expect((await cycle('reverse-0001', j, p, caps)).status).toBe('allowance_pending');
    expect(j.spent(ms).hbar).toBe(caps.fee);
    expect((await cycle('reverse-0001', j, p, caps)).status).toBe('allowance_pending');
    expect(send).not.toHaveBeenCalled();
    j.close();
    const reopened = new Journal(path, trader);
    allowance = 1000000n;
    p.approvalReceipt = async () => ({ result: 'SUCCESS', fee: '7', consensus: '1796484050.1' });
    expect((await cycle('reverse-0001', reopened, p, caps)).status).toBe('pending');
    expect(bought).toEqual(['reverse-0001-check', 'reverse-0001-renew']);
    expect(reopened.spent(ms)).toEqual({ hbar: 7n + caps.fee, usdc: 1000000n });
    expect(grant).toHaveBeenCalledOnce();
    expect(send).toHaveBeenCalledOnce();
    reopened.close();
  });
  it('prevents oversized model output, tampered paid data and a second worker', async () => {
    const { j, path, p, send } = harness();
    const other = new Journal(path, trader);
    await j.exclusive(async () => {
      await expect(other.exclusive(async () => 1)).rejects.toThrow(/locked/);
    });
    other.close();
    p.decide = async () => ({
      action: 'swap',
      amountIn: '1000000001',
      reason: 'More than the quoted size',
    });
    expect((await cycle('invalid-model', j, p, caps)).reason).toBe('INVALID_INTENT');
    p.buy = async (o) => ({ ...report(o), expectedOutput: '100000000000000' });
    await expect(cycle('bad-hash-0001', j, p, caps)).rejects.toThrow('bind');
    expect(send).not.toHaveBeenCalled();
    j.close();
  });
  it('stores an HCS-linked refusal for pool disagreement and a balanced treasury', async () => {
    const { j, p, send } = harness();
    p.buy = async (o) =>
      withReportHash({
        ...report(o),
        verdict: 'wait',
        reasonCode: 'ORACLE_DEVIATION',
        largestPassingSize: null,
        oracleDeviationBps: 699,
      });
    const wait = await cycle('wait-oracle-01', j, p, caps);
    expect(wait.reason).toBe('ORACLE_DEVIATION');
    expect(wait.proof?.[0]?.receipt).toBeDefined();
    p.balances = async () => ({ ...balance, usdc: 5000000n });
    expect((await cycle('balanced-0001', j, p, caps)).reason).toBe('NO_REBALANCE');
    expect(send).not.toHaveBeenCalled();
    j.close();
  });
  it('keeps input and fees in budget through failure and recovery', async () => {
    const { j, p } = harness();
    await cycle('failure-test', j, p, caps);
    p.receipt = async () => ({
      status: 'failed',
      result: 'CONTRACT_REVERT_EXECUTED',
      consensus: '1796484052.0',
      spent: '0',
      received: '0',
      fee: '42',
    });
    await j.exclusive(() => recover(j, p));
    expect(j.all()[0]?.proof?.at(-1)?.event).toMatchObject({
      type: 'swap_result',
      receivedOut: '0',
      reasonCode: 'SWAP_FAILED',
    });
    expect(j.spent(ms)).toEqual({ hbar: 42n, usdc: 0n });
    j.close();
  });
});
describe('signer and wallet deltas', () => {
  it('uses fixed router, path, recipient, fee, TTL, calldata and native units in offline signed SDK bytes', async () => {
    const recipient = '0x0000000000000000000000000000000000003039';
    for (const direction of ['HBAR_TO_USDC', 'USDC_TO_HBAR'] as const) {
      const r = report({ ...order, direction });
      const call = swapCall(r, recipient, BigInt(r.minOutput), ms / 1000 + 45);
      const id = TransactionId.fromString(txid);
      const tx = buildSwap(id, call, 220000, 25000n)
        .setNodeAccountIds([AccountId.fromString('0.0.3')])
        .freeze();
      const signed = await tx.sign(PrivateKey.generateED25519());
      const decoded = Transaction.fromBytes(signed.toBytes()) as ContractExecuteTransaction;
      expect(decoded.contractId?.toString()).toBe('0.0.19264');
      expect(decoded.transactionId?.toString()).toBe(txid);
      expect(decoded.transactionValidDuration).toBe(90);
      expect(decoded.maxTransactionFee?.toTinybars().toString()).toBe('25000');
      expect(decoded.payableAmount?.toTinybars().toString()).toBe(
        direction === 'HBAR_TO_USDC' ? r.amountIn : '0',
      );
      const abis = parseAbi([
        'function swapExactETHForTokens(uint256,address[],address,uint256)',
        'function swapExactTokensForETH(uint256,uint256,address[],address,uint256)',
      ]);
      const data = decodeFunctionData({ abi: abis, data: call.data });
      expect(data.args?.at(-1)).toBe(BigInt(ms / 1000 + 45));
      expect(data.args?.at(-2)?.toString().toLowerCase()).toBe(recipient);
      expect(data.functionName).toBe(
        direction === 'HBAR_TO_USDC' ? 'swapExactETHForTokens' : 'swapExactTokensForETH',
      );
    }
  });
  it('checks the exact reverse allowance, fee reserve, rolling spend, and target', () => {
    const r = report({ ...order, direction: 'USDC_TO_HBAR', amountIn: '1000000' });
    const b = { ...balance, usdc: 10000000n, allowance: 1000000n };
    expect(permit(r, b, caps, { hbar: 0n, usdc: 0n }, ms)).toBeNull();
    for (const n of [0n, 999999n, 1000001n])
      expect(permit(r, { ...b, allowance: n }, caps, { hbar: 0n, usdc: 0n }, ms)).toBe(
        'EXACT_ALLOWANCE_REQUIRED',
      );
    expect(permit(r, { ...b, hbar: caps.reserve }, caps, { hbar: 0n, usdc: 0n }, ms)).toBe(
      'INSUFFICIENT_BALANCE',
    );
    expect(permit(r, b, caps, { hbar: 0n, usdc: caps.usdcPerDay }, ms)).toBe('SPENDING_LIMIT');
    expect(propose(b, caps, { hbar: 0n, usdc: 0n }, r)?.direction).toBe('USDC_TO_HBAR');
    expect(() => bindReport(r, order.requestId, r.direction, r.amountIn, 'sample')).toThrow();
  });
  it('reconciles parent HBAR, fee, staking rewards, and child USDC for both directions', () => {
    for (const sell of [true, false]) {
      const tx = { id: txid, input: '100', minOut: '80', sellHbar: sell } as NonNullable<Run['tx']>;
      const parent = {
        transaction_id: txid.replace('@', '-').replace('1796484050.', '1796484050-'),
        nonce: 0,
        name: 'CONTRACTCALL',
        scheduled: false,
        result: 'SUCCESS',
        consensus_timestamp: '1796484052.1',
        charged_tx_fee: 12,
        transfers: [{ account: trader, amount: (sell ? -100 : 85) - 12 + 2 }],
        staking_reward_transfers: [{ account: trader, amount: 2 }],
        token_transfers: [],
      };
      const child = {
        ...parent,
        nonce: 1,
        parent_consensus_timestamp: parent.consensus_timestamp,
        charged_tx_fee: 0,
        transfers: [],
        staking_reward_transfers: [],
        token_transfers: [{ account: trader, token_id: tokens.usdc, amount: sell ? 85 : -100 }],
      };
      expect(reconcile([parent, child], trader, tx)).toMatchObject({
        status: 'filled',
        fee: '12',
        spent: '100',
        received: '85',
      });
      expect(() =>
        reconcile([parent, { ...child, parent_consensus_timestamp: 'wrong' }], trader, tx),
      ).toThrow(/deltas/);
    }
  });
});
describe('published market service and saved evidence', () => {
  it('adapts the public request to live network-native token IDs and the frozen wire schema', async () => {
    const read = vi.fn(async () => report(order));
    const service = createMarketService('hedera:testnet', read);
    const response = await service.check({
      ...order,
      mode: 'paid',
      amountIn: '0001000000000',
      limits: { maxPriceImpactBps: 100000, maxSlippageBps: 50000 },
    });
    expect(read.mock.calls[0]).toMatchObject([
      {
        network: 'hedera:testnet',
        tokenIn: '0.0.0',
        tokenOut: tokens.usdc,
        amountIn: '1000000000',
        limits: { maxPriceImpactBps: 100, maxSlippageBps: 50 },
      },
      'paid',
    ]);
    expect(withReportHash(response)).toEqual(report(order));
  });
  it.each([
    ['mainnet-resize', 'resize'],
    ['mainnet-accept', 'accept'],
    ['testnet-wait', 'wait'],
  ])('validates %s as a historical sample', (file, verdict) => {
    const r = CheckReport.parse(
      JSON.parse(readFileSync(new URL('../evidence/' + file + '.json', import.meta.url), 'utf8')),
    );
    expect(verifyReportHash(r)).toBe(true);
    expect(r.mode).toBe('sample');
    expect(r.verdict).toBe(verdict);
  });
});

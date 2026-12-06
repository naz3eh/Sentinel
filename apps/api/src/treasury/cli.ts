import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { hashscanTopicUrl, hashscanTxUrl } from '@sentinel/shared/mirror';
import { HederaEntityId, CheckReport, verifyReportHash } from '@sentinel/shared';
import { runMarketCheck } from '../markets/check.js';
import { createHederaClient, parseOperatorKey } from '../hedera/client.js';
import { chainPorts, lookupFill, lookupApproval } from './chain.js';
import { Journal } from './journal.js';
import { network, tokens, type Caps } from './policy.js';
import { paidBuyer, modelDecision, eventPublisher } from './services.js';
import { cycle, recover, chooseIntent } from './worker.js';

function required(k: string) {
  const v = process.env[k];
  if (!v) throw new Error('Set ' + k);
  return v;
}
function atomic(k: string) {
  const v = required('TRADER_' + k);
  if (!/^[1-9]\d{0,17}$/.test(v)) throw new Error(k + ' must be a positive atomic amount');
  return BigInt(v);
}
function bps(k: string, def: number) {
  const v = Number(process.env[k] ?? def);
  if (!Number.isInteger(v) || v < 0 || v > 10000) throw new Error('Invalid ' + k);
  return v;
}
async function main() {
  const [cmd, id] = process.argv.slice(2);
  if (cmd === 'replay' || cmd === 'rehearse') {
    const model =
      cmd === 'rehearse'
        ? modelDecision(
            required('TRADER_MODEL_URL'),
            required('TRADER_MODEL'),
            process.env.TRADER_MODEL_KEY,
          )
        : undefined;
    for (const file of ['testnet-wait', 'mainnet-resize', 'mainnet-accept']) {
      const r = CheckReport.parse(
        JSON.parse(
          readFileSync(new URL('../../evidence/' + file + '.json', import.meta.url), 'utf8'),
        ),
      );
      if (!verifyReportHash(r) || r.mode !== 'sample')
        throw new Error('Invalid historical evidence');
      const choice = model
        ? await chooseIntent(model, r, {
            scenario: 'offline rehearsal',
            balances: { hbar: '25000000000000', usdc: '1000000' },
            targetUsdcBps: 5000,
          })
        : undefined;
      if (model && !choice?.intent)
        throw new Error('Model did not return a valid structured intent');
      console.log(
        JSON.stringify({
          modelIntent: choice?.intent,
          refusal: choice?.refusal,
          evidence: 'historical market report',
          network: r.network,
          block: r.quotes[0]?.stateRef?.split(':')[0],
          amountIn: r.amountIn,
          expectedOutput: r.expectedOutput,
          verdict: r.verdict,
          reason: r.reason,
          largestPassingSize: r.largestPassingSize,
          reportHash: r.reportHash,
        }),
      );
    }
    return;
  }
  if (!['run', 'recover', 'status'].includes(cmd ?? '') || (cmd === 'run' && !id))
    throw new Error('Usage: treasury replay | rehearse | run <intent-id> | recover | status');
  const account = HederaEntityId.parse(required('TRADER_ACCOUNT_ID'));
  const path = resolve(process.env.TRADER_DB_PATH ?? 'data/treasury.sqlite');
  process.umask(0o077);
  const j = new Journal(path, account);
  try {
    if (cmd === 'status') {
      console.log(
        JSON.stringify(
          j
            .all()
            .filter((r) => !id || r.id === id)
            .map((r) => ({
              ...r,
              checks: j
                .paymentReceipts()
                .filter((pay) =>
                  [r.id + '-check', r.id + '-renew', r.id + '-resize'].includes(pay.requestId),
                ),
              // HBAR/USD and USDC/USD from the latest report: cadence, age when checked, age now.
              feeds: r.reports.at(-1)?.oracle.feeds.map((f) => ({
                pair: f.pair,
                price: f.price,
                updatedAt: f.updatedAt,
                expectedCadenceSeconds: f.expectedCadenceSeconds,
                ageSecondsAtCheck: f.ageSeconds,
                ageSecondsNow: Math.max(
                  0,
                  Math.floor((Date.now() - Date.parse(f.updatedAt)) / 1000),
                ),
                staleAtCheck: f.stale,
              })),
              swapUrl:
                r.tx && r.fill?.status === 'filled' ? hashscanTxUrl(network, r.tx.id) : undefined,
              hcs: r.proof
                ?.filter((p) => p.receipt)
                .map((p) => ({
                  sequence: p.receipt!.sequenceNumber,
                  topic: hashscanTopicUrl(network, p.receipt!.topicId),
                  receipt: hashscanTxUrl(network, p.receipt!.txId),
                })),
            })),
          null,
          2,
        ),
      );
      return;
    }
    const base = required('CHECK_SERVICE_URL');
    const publish = eventPublisher(base, required('INTERNAL_EVENTS_SECRET'));
    if (cmd === 'recover') {
      await j.exclusive(() =>
        recover(j, {
          now: Date.now,
          receipt: (tx) => lookupFill(account, tx),
          approvalReceipt: (id) => lookupApproval(account, id),
          publish,
        }),
      );
      console.log('Recovery complete. See treasury status for receipts.');
      return;
    }
    const key = required('TRADER_KEY');
    const c = createHederaClient({ network, operatorId: account, operatorKey: key });
    try {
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
      const stopped = () => existsSync(resolve(process.env.TRADER_STOP_FILE ?? path + '.stop'));
      const ports = {
        ...chainPorts(account, c, caps.fee, process.env.HEDERA_TESTNET_RPC_URL),
        now: Date.now,
        stopped,
        publish,
        buy: paidBuyer(
          base,
          HederaEntityId.parse(required('SELLER_ACCOUNT_ID')),
          account,
          parseOperatorKey(key),
          caps.checkPrice,
          caps,
          j,
          stopped,
        ),
        decide: modelDecision(
          required('TRADER_MODEL_URL'),
          required('TRADER_MODEL'),
          process.env.TRADER_MODEL_KEY,
        ),
        quote: (o: Parameters<ReturnType<typeof paidBuyer>>[0]) =>
          runMarketCheck(
            {
              requestId: o.requestId,
              network,
              amountIn: o.amountIn,
              tokenIn: o.direction === 'HBAR_TO_USDC' ? '0.0.0' : tokens.usdc,
              tokenOut: o.direction === 'HBAR_TO_USDC' ? tokens.usdc : '0.0.0',
            },
            'sample',
          ),
      };
      const end = Date.now() + 240000;
      for (;;) {
        let r;
        try {
          r = await cycle(id!, j, ports, caps);
        } catch (error) {
          const known = j.all().find((run) => run.id === id);
          if (!known || !['pending', 'allowance_pending'].includes(known.status)) throw error;
          r = known;
        }
        if (!['pending', 'allowance_pending'].includes(r.status) || Date.now() >= end) {
          console.log(
            JSON.stringify(
              {
                id: r.id,
                status: r.status,
                reason: r.reason,
                txId: r.tx?.id,
                allowanceId: r.allowance?.id,
              },
              null,
              2,
            ),
          );
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 2500));
      }
    } finally {
      c.close();
    }
  } finally {
    j.close();
  }
}
main().catch((e) => {
  console.error(e instanceof Error ? e.message : 'Treasury run failed');
  process.exitCode = 1;
});

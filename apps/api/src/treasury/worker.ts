import { formatUnits } from 'viem';
import { HCS_EVENT_VERSION, type CheckReport, type HcsEvent } from '@sentinel/shared';
import {
  bindReport,
  limits,
  ModelIntent,
  permit,
  propose,
  routerId,
  type Balances,
  type Caps,
  type Direction,
} from './policy.js';
import { MarketUnavailable } from '../markets/policy.js';
import { Journal, type Fill, type Run } from './journal.js';
import type { PublishResult } from '../hedera/publisher.js';

export type Order = { direction: Direction; amountIn: string; requestId: string };
export interface WorkerPorts {
  now(): number;
  stopped(): boolean;
  balances(): Promise<Balances>;
  quote(order: Order): Promise<CheckReport>;
  buy(order: Order): Promise<CheckReport>;
  decide(observation: object): Promise<unknown>;
  prepareAllowance?(amount: bigint): Promise<{ id: string; send(): Promise<void> }>;
  approvalReceipt?(id: string): Promise<{ result: string; fee: string; consensus: string } | null>;
  prepare(
    r: CheckReport,
    minOut: bigint,
    deadline: number,
  ): Promise<{ id: string; send(): Promise<void> }>;
  receipt(tx: NonNullable<Run['tx']>): Promise<Fill | null>;
  publish(event: HcsEvent): Promise<PublishResult>;
}

function event(r: CheckReport, reasonCode: string, now: number): HcsEvent {
  return {
    v: HCS_EVENT_VERSION,
    type: 'decision',
    requestId: r.requestId,
    network: r.network,
    time: new Date(now).toISOString(),
    amount: { raw: r.amountIn, asset: r.tokenIn.id, decimals: r.tokenIn.decimals },
    counterparty: { id: routerId, team: false },
    policyVersion: r.policyVersion,
    reasonCode,
    reportHash: r.reportHash,
    verdict: r.verdict,
    action: 'refuse',
  };
}
function queue(run: Run, e: HcsEvent) {
  (run.proof ??= []).push({ event: e });
}

export async function recover(
  journal: Journal,
  ports: Pick<WorkerPorts, 'now' | 'receipt' | 'publish' | 'approvalReceipt'>,
) {
  for (const run of journal.all()) {
    if (run.status === 'allowance_pending' && run.allowance && ports.approvalReceipt) {
      const receipt = await ports.approvalReceipt(run.allowance.id);
      if (receipt) {
        run.allowance.receipt = receipt;
        run.status = receipt.result === 'SUCCESS' ? 'planning' : 'refused';
        if (run.status === 'refused') {
          run.reason = 'ALLOWANCE_FAILED';
          const report = run.reports.at(-1);
          if (report) queue(run, event(report, run.reason, ports.now()));
        }
        journal.save(run);
      }
    }
    if (run.status === 'pending' && run.tx) {
      const fill = await ports.receipt(run.tx);
      if (fill) {
        run.fill = fill;
        run.status = fill.status;
        run.reason = fill.result;
        if (fill.result !== 'EXPIRED_UNSUBMITTED') {
          const r = run.tx.report;
          const e = event(r, fill.status === 'filled' ? 'OK' : 'SWAP_FAILED', ports.now());
          delete e.action;
          delete e.verdict;
          queue(run, {
            ...e,
            type: 'swap_result',
            txId: run.tx.id,
            expectedOut: r.expectedOutput,
            receivedOut: fill.received,
            feeTinybars: fill.fee,
          });
        }
        journal.save(run);
      }
    }
    for (const row of run.proof ?? []) {
      if (row.receipt) continue;
      // Publication failure leaves a durable outbox entry. It never re-enters submission.
      row.receipt = await ports.publish(row.event);
      journal.save(run);
    }
  }
}

export async function chooseIntent(
  decide: WorkerPorts['decide'],
  report: CheckReport,
  treasury: object,
) {
  const allowed = [{ action: 'wait', amountIn: '0' }];
  if (report.verdict !== 'wait' && report.largestPassingSize)
    allowed.push({
      action: report.verdict === 'resize' ? 'resize' : 'swap',
      amountIn: report.largestPassingSize,
    });
  const symbol = report.direction === 'HBAR_TO_USDC' ? 'HBAR' : 'USDC';
  const display = (amount: string) =>
    formatUnits(BigInt(amount), report.tokenIn.decimals) + ' ' + symbol;
  const result = ModelIntent.safeParse(
    await decide({
      ...treasury,
      proposal: { direction: report.direction, amountIn: report.amountIn },
      permittedIntents: allowed,
      requestedSize: display(report.amountIn),
      passingSize: report.largestPassingSize ? display(report.largestPassingSize) : null,
      verdict: report.verdict,
      reason: report.reason,
      largestPassingSize: report.largestPassingSize,
      oracleDeviationBps: report.oracleDeviationBps,
      priceImpactBps: report.priceImpactBps,
    }).catch(() => null),
  );
  const intent = result.data;
  let refusal: string | undefined;
  if (report.verdict === 'wait') refusal = report.reasonCode;
  else if (!intent) refusal = 'INVALID_INTENT';
  else if (intent.action === 'wait')
    refusal = intent.amountIn === '0' ? 'MODEL_WAIT' : 'INVALID_INTENT';
  else if (
    intent.amountIn !== report.largestPassingSize ||
    (report.verdict === 'resize') !== (intent.action === 'resize')
  )
    refusal = 'INVALID_INTENT';
  return { intent, refusal };
}

export async function cycle(id: string, journal: Journal, ports: WorkerPorts, caps: Caps) {
  if (!/^[A-Za-z0-9_-]{8,54}$/.test(id))
    throw new Error('Intent ID must be 8–54 URL-safe characters');
  return journal.exclusive(async () => {
    await recover(journal, ports);
    const all = journal.all();
    const prior = all.find((r) => r.id === id);
    if (prior && prior.status !== 'planning') return prior;
    if (all.some((r) => r.status === 'pending' || r.status === 'allowance_pending'))
      throw new Error('Recover the outstanding swap before starting a new intent');
    const run: Run = prior ?? {
      id,
      at: ports.now(),
      status: 'planning',
      reports: [],
      history: all.slice(-4).map((r) => r.id + ' ' + r.status),
    };
    const refuse = async (why: string, r?: CheckReport) => {
      run.reason = why;
      run.status = 'refused';
      if (r) queue(run, { ...event(r, why, ports.now()), verdict: 'wait' });
      journal.save(run);
      await recover(journal, ports);
      return journal.all().find((saved) => saved.id === run.id)!;
    };
    if (ports.stopped()) return refuse('KILL_SWITCH', run.reports.at(-1));
    const order = (direction: Direction, amountIn: string, suffix: string): Order => ({
      direction,
      amountIn,
      requestId: id + suffix,
    });
    const read = async (o: Order, paid = false) => {
      const mode = paid ? 'paid' : 'sample';
      const cached =
        paid && run.reports.find((r) => r.requestId === o.requestId && r.mode === mode);
      const r = bindReport(
        cached || (await (paid ? ports.buy(o) : ports.quote(o))),
        o.requestId,
        o.direction,
        o.amountIn,
        mode,
      );
      if (!cached) {
        run.reports.push(r);
        journal.save(run);
      }
      return r;
    };
    let mark: CheckReport;
    try {
      mark = await read(order('HBAR_TO_USDC', '100000000', '-mark'));
    } catch (error) {
      if (error instanceof MarketUnavailable) return refuse(error.reasonCode);
      throw error;
    }
    if (mark.oracle.feeds.some((f) => f.stale) || Date.parse(mark.expiresAt) <= ports.now())
      return refuse('ORACLE_STALE', mark);
    const balances = await ports.balances();
    const spent = journal.spent(ports.now());
    run.balances = { hbar: String(balances.hbar), usdc: String(balances.usdc) };
    run.targetUsdcBps = caps.targetUsdcBps;
    const preliminary = propose(balances, caps, spent, mark);
    if (!preliminary && !run.proposal) return refuse('NO_REBALANCE', mark);
    if (balances.usdc < caps.checkPrice || spent.usdc + caps.checkPrice > caps.usdcPerDay)
      return refuse('CHECK_BUDGET', mark);
    // Leave the quoted check price available before sizing a reverse swap. Up to three
    // purchases can occur when both resizing and an exact allowance are required.
    const checkReserve = 3n * caps.checkPrice;
    const reserveForChecks = preliminary?.direction === 'USDC_TO_HBAR';
    const proposal =
      run.proposal ??
      (reserveForChecks
        ? propose(
            { ...balances, usdc: balances.usdc > checkReserve ? balances.usdc - checkReserve : 0n },
            caps,
            { ...spent, usdc: spent.usdc + checkReserve },
            mark,
          )
        : preliminary);
    if (!proposal || (!run.proposal && proposal.direction !== preliminary?.direction))
      return refuse('NO_REBALANCE', mark);
    if (balances.hbar < caps.reserve + caps.fee || spent.hbar + caps.fee > caps.hbarPerDay)
      return refuse('SPENDING_LIMIT', mark);
    if (!balances.associated) return refuse('USDC_ASSOCIATION', mark);
    if (ports.stopped()) return refuse('KILL_SWITCH', mark);
    run.proposal = proposal;
    journal.save(run);
    const afterApproval = run.allowance?.receipt?.result === 'SUCCESS';
    const report = await read(
      order(
        proposal.direction,
        afterApproval ? run.allowance!.amount : proposal.amountIn,
        afterApproval ? '-renew' : '-check',
      ),
      true,
    );
    if (Date.parse(report.expiresAt) <= ports.now()) return refuse('REPORT_EXPIRED', report);
    const choice = await chooseIntent(ports.decide, report, {
      balances: run.balances,
      targetUsdcBps: caps.targetUsdcBps,
      remaining24h: {
        hbar: String(caps.hbarPerDay - spent.hbar),
        usdc: String(caps.usdcPerDay - spent.usdc),
      },
      recent: run.history,
    });
    run.intent = choice.intent;
    journal.save(run);
    if (choice.refusal || !run.intent) return refuse(choice.refusal ?? 'INVALID_INTENT', report);
    let approved = report;
    if (report.verdict === 'resize') {
      queue(run, event(report, report.reasonCode, ports.now()));
      journal.save(run);
      if (ports.stopped()) return refuse('KILL_SWITCH', report);
      approved = await read(order(proposal.direction, run.intent.amountIn, '-resize'), true);
    }
    if (approved.verdict !== 'accept') return refuse(approved.reasonCode, approved);
    let fresh: CheckReport;
    try {
      fresh = await read(order(approved.direction, approved.amountIn, '-fresh'));
    } catch (error) {
      if (error instanceof MarketUnavailable) return refuse(error.reasonCode, approved);
      throw error;
    }
    const current = await ports.balances();
    const latestSpend = journal.spent(ports.now());
    const needsAllowance =
      fresh.direction === 'USDC_TO_HBAR' && current.allowance !== BigInt(fresh.amountIn);
    const canApprove = needsAllowance && ports.prepareAllowance && !run.allowance;
    const signerBalance = canApprove ? { ...current, allowance: BigInt(fresh.amountIn) } : current;
    for (const r of [approved, fresh]) {
      const denial = permit(r, signerBalance, caps, latestSpend, ports.now());
      if (denial) return refuse(denial, r);
    }
    const target = propose(current, caps, latestSpend, fresh);
    if (
      !target ||
      target.direction !== approved.direction ||
      BigInt(target.amountIn) < BigInt(approved.amountIn)
    )
      return refuse('TARGET_CHANGED', fresh);
    const floor =
      BigInt(approved.minOutput) > BigInt(fresh.minOutput)
        ? BigInt(approved.minOutput)
        : BigInt(fresh.minOutput);
    if (floor > BigInt(fresh.expectedOutput)) return refuse('SLIPPAGE_EXCEEDED', fresh);
    const deadline = Math.floor(
      Math.min(Date.parse(fresh.expiresAt), Date.parse(approved.expiresAt)) / 1000,
    );
    if (ports.stopped()) return refuse('KILL_SWITCH', fresh);
    if (canApprove && ports.prepareAllowance) {
      if (
        current.hbar < caps.reserve + 2n * caps.fee ||
        latestSpend.hbar + 2n * caps.fee > caps.hbarPerDay
      )
        return refuse('SPENDING_LIMIT', fresh);
      const amount = BigInt(fresh.amountIn);
      const approval = await ports.prepareAllowance(amount);
      if (ports.stopped()) return refuse('KILL_SWITCH', fresh);
      if (deadline * 1000 <= ports.now()) return refuse('REPORT_EXPIRED', fresh);
      run.status = 'allowance_pending';
      run.allowance = { id: approval.id, amount: String(amount), feeCap: String(caps.fee) };
      journal.save(run);
      await approval.send();
      return run;
    }
    const tx = await ports.prepare(fresh, floor, deadline);
    if (ports.stopped()) return refuse('KILL_SWITCH', fresh);
    if (deadline * 1000 <= ports.now()) return refuse('REPORT_EXPIRED', fresh);
    run.tx = {
      id: tx.id,
      report: fresh,
      input: fresh.amountIn,
      sellHbar: fresh.direction === 'HBAR_TO_USDC',
      feeCap: String(caps.fee),
      minOut: String(floor),
      deadline,
    };
    run.status = 'pending';
    queue(run, { ...event(fresh, 'OK', ports.now()), action: 'swap' });
    journal.save(run); // Original ID and reserved budget are durable before the network sees a signature.
    await tx.send();
    await recover(journal, ports);
    return journal.all().find((r) => r.id === id)!;
  });
}

export const checkBody = (o: Order) => ({ ...o, limits });

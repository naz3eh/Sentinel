import type { TopicEvent } from '@sentinel/shared/mirror';
import { diffBps, outputToken, type TokenRef } from './units';

export type Tone = 'green' | 'amber' | 'red' | 'neutral';

export type Outcome =
  /** A swap_result with reasonCode OK. */
  | 'executed'
  /** A swap_result that failed on-chain. */
  | 'failed'
  /** The agent decided to swap; no swap_result yet. */
  | 'pending'
  /** No trade: refused, or a wait/resize that the agent did not trade. */
  | 'no_trade';

export interface SwapView {
  item: TopicEvent;
  out: TokenRef;
  expectedOut: string;
  receivedOut: string;
  diffBps: number | null;
  feeTinybars: string | null;
}

export interface DecisionGroup {
  requestId: string;
  /** Newest event time in the group (ISO). */
  time: string;
  /** Newest sequence number in the group, for stable ordering. */
  seq: number;
  /** The newest decision event, if any. */
  decision: TopicEvent | null;
  swap: SwapView | null;
  /** Every event in the group, oldest first. */
  items: TopicEvent[];
  outcome: Outcome;
  /** The reason code that explains the outcome. */
  reasonCode: string;
}

export function verdictTone(verdict: string | undefined): Tone {
  if (verdict === 'accept') return 'green';
  if (verdict === 'resize') return 'amber';
  if (verdict === 'wait' || verdict === 'refuse') return 'red';
  return 'neutral';
}

function swapView(item: TopicEvent): SwapView {
  const e = item.event;
  const out = outputToken(e.network, e.amount.asset);
  const expectedOut = e.expectedOut ?? '0';
  const receivedOut = e.receivedOut ?? '0';
  return {
    item,
    out,
    expectedOut,
    receivedOut,
    diffBps: diffBps(expectedOut, receivedOut),
    feeTinybars: e.feeTinybars ?? null,
  };
}

const newer = (a: TopicEvent, b: TopicEvent): boolean =>
  a.event.time === b.event.time ? a.seq > b.seq : a.event.time > b.event.time;

/** `decision` and `swap_result` events grouped by requestId, newest group first. */
export function groupDecisions(events: readonly TopicEvent[]): DecisionGroup[] {
  const byId = new Map<string, TopicEvent[]>();
  for (const item of events) {
    const t = item.event.type;
    if (t !== 'decision' && t !== 'swap_result') continue;
    const list = byId.get(item.event.requestId) ?? [];
    list.push(item);
    byId.set(item.event.requestId, list);
  }

  const groups: DecisionGroup[] = [];
  for (const [requestId, list] of byId) {
    const items = [...list].sort((a, b) => (newer(a, b) ? 1 : newer(b, a) ? -1 : 0));
    const newest = items[items.length - 1] as TopicEvent;
    let decision: TopicEvent | null = null;
    let swapItem: TopicEvent | null = null;
    for (const it of items) {
      if (it.event.type === 'decision') decision = it;
      else swapItem = it;
    }
    const swap = swapItem ? swapView(swapItem) : null;

    let outcome: Outcome;
    let reasonCode: string;
    if (swap) {
      outcome = swap.item.event.reasonCode === 'OK' ? 'executed' : 'failed';
      reasonCode = swap.item.event.reasonCode;
    } else if (decision?.event.action === 'swap') {
      outcome = 'pending';
      reasonCode = decision.event.reasonCode;
    } else {
      outcome = 'no_trade';
      reasonCode = decision?.event.reasonCode ?? 'UNKNOWN';
    }

    groups.push({
      requestId,
      time: newest.event.time,
      seq: newest.seq,
      decision,
      swap,
      items,
      outcome,
      reasonCode,
    });
  }
  return groups.sort((a, b) => (a.time === b.time ? b.seq - a.seq : a.time < b.time ? 1 : -1));
}

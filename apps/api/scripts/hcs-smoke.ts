// SUBMITS FOUR TRANSACTIONS (costs HBAR). End-to-end HCS check against a scratch topic.
//
//   pnpm --filter @sentinel/api run script hcs-smoke [--topic <0.0.N>]   (default HCS_SMOKE_TOPIC_ID)
//   (or, from apps/api: pnpm exec tsx scripts/hcs-smoke.ts --topic <0.0.N>)
//
// Publishes one EXAMPLE event of each type (requestId prefixed "smoketest-"), reads them back with
// readTopicEvents and asserts they are schema-valid and equal to what was sent. Refuses to run
// against HCS_TOPIC_ID (the production audit log); there is no override.
import { randomBytes } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { HCS_EVENT_VERSION, HcsEvent, HederaEntityId } from '@sentinel/shared';
import { hashscanTopicUrl, hashscanTxUrl, readTopicEvents } from '@sentinel/shared/mirror';
import { createHederaClient } from '../src/hedera/client.js';
import { SdkHcsPublisher } from '../src/hedera/publisher.js';
import { fail, loadScriptConfig, option } from './_common.js';

const config = loadScriptConfig(['operatorId', 'operatorKey']);
// Defaults to HCS_SMOKE_TOPIC_ID. EXAMPLE events never go to HCS_TOPIC_ID (the audit log): there
// is no override.
const topicId = option('--topic') ?? process.env.HCS_SMOKE_TOPIC_ID;
if (!topicId || !HederaEntityId.safeParse(topicId).success) {
  fail('set HCS_SMOKE_TOPIC_ID or pass --topic <0.0.N> (a scratch topic, operator as submit key)');
}
if (topicId === config.hcsTopicId) {
  fail(`${topicId} is HCS_TOPIC_ID, the production audit log. The smoke test never writes there.`);
}

const op = config.operatorId!;
const run = randomBytes(4).toString('hex');
const nowS = Math.floor(Date.now() / 1000);
const exampleTx = (n: number) => `${op}@${nowS - 60}.${String(n).padStart(9, '0')}`; // EXAMPLE
const common = {
  v: HCS_EVENT_VERSION,
  network: config.network,
  time: new Date().toISOString(),
  policyVersion: 'smoketest',
  reportHash: `sha256:${'0'.repeat(64)}`,
} as const;
const events: HcsEvent[] = [
  {
    ...common,
    type: 'decision',
    requestId: `smoketest-${run}-d`,
    amount: { raw: '100000000', asset: '0.0.0', decimals: 8 },
    counterparty: { id: op, team: true },
    reasonCode: 'OK',
    verdict: 'accept',
    action: 'none',
  },
  {
    ...common,
    type: 'service_payment',
    requestId: `smoketest-${run}-p`,
    amount: { raw: '10000', asset: config.paymentUsdcTokenId, decimals: 6 },
    counterparty: { id: '0.0.2222', team: false },
    reasonCode: 'OK',
    txId: exampleTx(1),
    settlementId: exampleTx(1),
  },
  {
    ...common,
    type: 'input_expense',
    requestId: `smoketest-${run}-e`,
    amount: { raw: '1000', asset: config.paymentUsdcTokenId, decimals: 6 },
    counterparty: { id: 'data.example.com', team: false },
    reasonCode: 'OK',
    txId: exampleTx(2),
  },
  {
    ...common,
    type: 'swap_result',
    requestId: `smoketest-${run}-s`,
    amount: { raw: '100000000', asset: '0.0.0', decimals: 8 },
    counterparty: { id: '0.0.3333', team: false },
    reasonCode: 'OK',
    txId: exampleTx(3),
    expectedOut: '17700000',
    receivedOut: '17690000',
  },
];

const client = createHederaClient(config);
const published: { seq: number; event: HcsEvent }[] = [];
try {
  const publisher = new SdkHcsPublisher(client, topicId);
  for (const e of events) {
    const r = await publisher.publish(e);
    published.push({ seq: r.sequenceNumber, event: e });
    console.log(
      `published ${e.type.padEnd(15)} seq ${r.sequenceNumber}  ${hashscanTxUrl(config.network, r.txId)}`,
    );
  }
} finally {
  client.close();
}

// The mirror lags consensus by a few seconds.
const after = Math.min(...published.map((p) => p.seq)) - 1;
let read: Awaited<ReturnType<typeof readTopicEvents>> | undefined;
for (let i = 0; i < 15; i++) {
  read = await readTopicEvents(config.mirrorNodeUrl, topicId, { order: 'asc', after, limit: 50 });
  if (published.every((p) => read!.events.some((e) => e.seq === p.seq))) break;
  await new Promise((r) => setTimeout(r, 2000));
}

let ok = true;
for (const p of published) {
  const got = read?.events.find((e) => e.seq === p.seq);
  const equal = got !== undefined && isDeepStrictEqual(got.event, HcsEvent.parse(p.event));
  console.log(
    `read back seq ${p.seq}: ${got ? (equal ? 'valid and equal' : 'DIFFERENT') : 'NOT FOUND (or invalid)'}`,
  );
  ok &&= equal;
}
const ours = new Set(published.map((p) => p.seq));
for (const bad of read?.invalid ?? []) {
  if (ours.has(bad.seq)) console.log(`seq ${bad.seq} invalid: ${bad.reason}`);
}
console.log(`topic  ${hashscanTopicUrl(config.network, topicId)}`);
if (!ok) fail('smoke test failed');
console.log('smoke test passed');

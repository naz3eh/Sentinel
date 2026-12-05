// SUBMITS A TRANSACTION (costs HBAR). Creates the HCS audit-log topic.
//
//   pnpm --filter @sentinel/api run script create-topic [--force] [--write-env]
//   (or, from apps/api: pnpm exec tsx scripts/create-topic.ts [--force] [--write-env])
//
// Submit key = the operator's public key, no admin key (the topic can never be changed or
// deleted), memo "sentinel audit log v0.1.0". Refuses if HCS_TOPIC_ID is already set unless
// --force. Writes HCS_TOPIC_ID= into the root .env only with --write-env.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { TopicCreateTransaction } from '@hiero-ledger/sdk';
import { hashscanTopicUrl, hashscanTxUrl } from '@sentinel/shared/mirror';
import { createHederaClient, parseOperatorKey } from '../src/hedera/client.js';
import { ROOT_ENV_PATH, fail, flag, loadScriptConfig } from './_common.js';

export const TOPIC_MEMO = 'sentinel audit log v0.1.0';

const config = loadScriptConfig(['operatorId', 'operatorKey']);
if (config.hcsTopicId && !flag('--force')) {
  fail(`HCS_TOPIC_ID is already set (${config.hcsTopicId}). Pass --force to create another topic.`);
}

const client = createHederaClient(config);
try {
  const pub = parseOperatorKey(config.operatorKey!).publicKey;
  const response = await new TopicCreateTransaction()
    .setSubmitKey(pub)
    .setTopicMemo(TOPIC_MEMO)
    .execute(client);
  const receipt = await response.getReceipt(client);
  const topicId = receipt.topicId?.toString();
  if (!topicId) fail('the receipt has no topicId');
  const txId = response.transactionId.toString();
  console.log(`created topic  ${topicId} (status ${receipt.status.toString()})`);
  console.log(`transaction    ${hashscanTxUrl(config.network, txId)}`);
  console.log(`topic          ${hashscanTopicUrl(config.network, topicId)}`);

  if (flag('--write-env')) {
    const env = existsSync(ROOT_ENV_PATH) ? readFileSync(ROOT_ENV_PATH, 'utf8') : '';
    const line = `HCS_TOPIC_ID=${topicId}`;
    const next = /^HCS_TOPIC_ID=.*$/m.test(env)
      ? env.replace(/^HCS_TOPIC_ID=.*$/m, line)
      : `${env}${env.endsWith('\n') || env === '' ? '' : '\n'}${line}\n`;
    writeFileSync(ROOT_ENV_PATH, next);
    console.log(`wrote ${line} to ${ROOT_ENV_PATH}`);
  } else {
    console.log(`add to .env:   HCS_TOPIC_ID=${topicId}   (or rerun with --write-env)`);
  }
} finally {
  client.close();
}

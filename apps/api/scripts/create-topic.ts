// SUBMITS A TRANSACTION (costs HBAR). Creates the HCS audit-log topic.
//
//   pnpm --filter @sentinel/api run script create-topic [--smoke] [--force] [--write-env]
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
export const SMOKE_TOPIC_MEMO = 'sentinel smoke test - EXAMPLE data only, not the audit log';

// --smoke creates the throwaway smoke-test topic instead and writes HCS_SMOKE_TOPIC_ID. It never
// touches HCS_TOPIC_ID.
const smoke = flag('--smoke');
const envKey = smoke ? 'HCS_SMOKE_TOPIC_ID' : 'HCS_TOPIC_ID';
const config = loadScriptConfig(['operatorId', 'operatorKey']);
const existing = smoke ? process.env.HCS_SMOKE_TOPIC_ID : config.hcsTopicId;
if (existing && !flag('--force')) {
  fail(`${envKey} is already set (${existing}). Pass --force to create another topic.`);
}

const client = createHederaClient(config);
try {
  const pub = parseOperatorKey(config.operatorKey!).publicKey;
  const response = await new TopicCreateTransaction()
    .setSubmitKey(pub)
    .setTopicMemo(smoke ? SMOKE_TOPIC_MEMO : TOPIC_MEMO)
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
    const line = `${envKey}=${topicId}`;
    const re = new RegExp(`^${envKey}=.*$`, 'm');
    const next = re.test(env)
      ? env.replace(re, line)
      : `${env}${env.endsWith('\n') || env === '' ? '' : '\n'}${line}\n`;
    writeFileSync(ROOT_ENV_PATH, next);
    console.log(`wrote ${line} to ${ROOT_ENV_PATH}`);
  } else {
    console.log(`add to .env:   ${envKey}=${topicId}   (or rerun with --write-env)`);
  }
} finally {
  client.close();
}

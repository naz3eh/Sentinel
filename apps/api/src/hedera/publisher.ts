import { TopicMessageSubmitTransaction, type Client } from '@hiero-ledger/sdk';
import { HcsEvent, serializeHcsEvent } from '@sentinel/shared';
import type { Config } from '../config.js';
import { createHederaClient } from './client.js';

export interface PublishResult {
  topicId: string;
  sequenceNumber: number;
  /** The HCS submit transaction, `0.0.X@s.n`. */
  txId: string;
  consensusTimestamp?: string;
}

export interface HcsPublisher {
  /** False for the DisabledPublisher. */
  readonly enabled: boolean;
  publish(e: HcsEvent): Promise<PublishResult>;
}

/** Submits each event as one HCS message, signed by the operator (the topic's submit key). */
export class SdkHcsPublisher implements HcsPublisher {
  readonly enabled = true;

  constructor(
    private readonly client: Client,
    private readonly topicId: string,
  ) {}

  async publish(e: HcsEvent): Promise<PublishResult> {
    // Validates against the schema and enforces the 1024-byte single-chunk limit.
    const message = serializeHcsEvent(e);
    const tx = new TopicMessageSubmitTransaction({ topicId: this.topicId, message }).setMaxChunks(
      1,
    );
    const response = await tx.execute(this.client);
    const receipt = await response.getReceipt(this.client);
    const seq = receipt.topicSequenceNumber;
    if (seq === null) throw new Error('HCS receipt has no topicSequenceNumber');
    return {
      topicId: this.topicId,
      sequenceNumber: seq.toNumber(),
      txId: response.transactionId.toString(),
    };
  }
}

/** Used when HCS_TOPIC_ID or the operator is not configured. The app still starts. */
export class DisabledPublisher implements HcsPublisher {
  readonly enabled = false;

  constructor(readonly reason: string) {}

  async publish(): Promise<PublishResult> {
    throw new Error(`HCS publishing is disabled: ${this.reason}`);
  }
}

/** Test publisher: validates and serializes like the real one, then keeps events in memory. */
export class FakeHcsPublisher implements HcsPublisher {
  readonly enabled = true;
  readonly events: HcsEvent[] = [];
  /** Set to make the next N publish calls fail. */
  failNext = 0;

  constructor(readonly topicId = '0.0.5005') {}

  async publish(e: HcsEvent): Promise<PublishResult> {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error('FakeHcsPublisher: simulated failure');
    }
    const parsed = HcsEvent.parse(JSON.parse(serializeHcsEvent(e)));
    this.events.push(parsed);
    const seq = this.events.length;
    return {
      topicId: this.topicId,
      sequenceNumber: seq,
      // EXAMPLE tx id, never submitted.
      txId: `0.0.1111@1700000000.${String(seq).padStart(9, '0')}`,
    };
  }
}

export function createPublisher(
  config: Pick<Config, 'network' | 'operatorId' | 'operatorKey' | 'hcsTopicId'>,
): HcsPublisher {
  const missing = [
    !config.hcsTopicId && 'HCS_TOPIC_ID',
    !config.operatorId && 'HEDERA_OPERATOR_ID',
    !config.operatorKey && 'HEDERA_OPERATOR_KEY',
  ].filter(Boolean);
  if (missing.length > 0) return new DisabledPublisher(`${missing.join(', ')} not set`);
  try {
    return new SdkHcsPublisher(createHederaClient(config), config.hcsTopicId!);
  } catch (err) {
    // createHederaClient never puts the key in its messages.
    return new DisabledPublisher((err as Error).message);
  }
}

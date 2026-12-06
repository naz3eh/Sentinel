import { readTopicEvents, type ReadTopicEventsResult } from '@sentinel/shared/mirror';
import { config } from './config';
import { exampleTopicEvents } from './fixtures';

/** Most recent topic messages to read. */
export const READ_LIMIT = 300;

export type DataSource = 'live' | 'fixtures';

export async function loadTopicEvents(source: DataSource): Promise<ReadTopicEventsResult> {
  if (source === 'fixtures') return exampleTopicEvents();
  return readTopicEvents(config.mirrorUrl, config.topicId, { order: 'desc', limit: READ_LIMIT });
}

/** A plain-language message for a failed mirror read. Never a stack trace. */
export function loadErrorMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  if (/not found/i.test(msg)) return `The HCS topic ${config.topicId} was not found on the mirror node.`;
  if (/timeout|abort/i.test(msg)) return 'The Hedera mirror node took too long to answer. Try again.';
  if (/HTTP \d+/.test(msg)) return 'The Hedera mirror node returned an error. Try again in a moment.';
  return 'Could not reach the Hedera mirror node. Check your connection and try again.';
}

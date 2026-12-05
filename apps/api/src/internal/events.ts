import { createHash, timingSafeEqual } from 'node:crypto';
import { HcsEvent } from '@sentinel/shared';
import type { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { isTeamAccount, type Config } from '../config.js';
import type { HcsPublisher } from '../hedera/publisher.js';
import type { Logger } from '../x402/paid-check.js';

// POST /internal/events: lets the treasury agent publish its own decision and swap_result events
// to our HCS topic without holding our key. Revenue (service_payment) and expenses
// (input_expense) are written only by our x402 layer, so those types are refused here.

export const INTERNAL_EVENTS_MAX_BYTES = 4096;
const ALLOWED_TYPES = new Set(['decision', 'swap_result']);

const digest = (s: string): Buffer => createHash('sha256').update(s, 'utf8').digest();

/**
 * Constant-time bearer check. Comparing sha256 digests (always 32 bytes) means a length difference
 * between the token and the secret cannot leak through timing.
 */
export function bearerMatches(header: string | undefined, secret: string): boolean {
  const m = /^Bearer (.+)$/.exec(header ?? '');
  const token = m?.[1] ?? '';
  // Always compare, even with no token, so the missing and wrong cases take the same path.
  return timingSafeEqual(digest(token), digest(secret));
}

export interface InternalEventsDeps {
  config: Config;
  publisher: HcsPublisher;
  logger: Logger;
}

export function registerInternalEvents(app: Hono, deps: InternalEventsDeps): void {
  const { config, publisher, logger } = deps;
  const UNAUTHORIZED = { error: 'UNAUTHORIZED', message: 'A valid bearer token is required.' };

  app.post(
    '/internal/events',
    async (c, next) => {
      const secret = config.internalEventsSecret;
      if (!secret) {
        return c.json(
          { error: 'INTERNAL_EVENTS_DISABLED', message: 'INTERNAL_EVENTS_SECRET is not set.' },
          503,
        );
      }
      if (!bearerMatches(c.req.header('Authorization'), secret)) {
        return c.json(UNAUTHORIZED, 401);
      }
      await next();
    },
    bodyLimit({
      maxSize: INTERNAL_EVENTS_MAX_BYTES,
      onError: (c) =>
        c.json(
          {
            error: 'PAYLOAD_TOO_LARGE',
            message: `The body must be at most ${INTERNAL_EVENTS_MAX_BYTES} bytes.`,
          },
          413,
        ),
    }),
    async (c) => {
      let raw: unknown;
      try {
        raw = JSON.parse(await c.req.text());
      } catch {
        return c.json({ error: 'INVALID_EVENT', message: 'The body must be valid JSON.' }, 400);
      }
      const parsed = HcsEvent.safeParse(raw);
      if (!parsed.success) {
        const fields = parsed.error.issues.map((i) => ({
          field: i.path.join('.') || '(body)',
          message: i.message,
        }));
        return c.json(
          {
            error: 'INVALID_EVENT',
            message: fields.map((f) => `${f.field}: ${f.message}`).join('; '),
            fields,
          },
          400,
        );
      }
      const event = parsed.data;
      if (!ALLOWED_TYPES.has(event.type)) {
        return c.json(
          {
            error: 'EVENT_TYPE_FORBIDDEN',
            message: `${event.type} events are written only by the x402 layer. Allowed here: decision, swap_result.`,
          },
          403,
        );
      }
      if (event.network !== config.network) {
        return c.json(
          {
            error: 'NETWORK_MISMATCH',
            message: `network must be ${config.network}, got ${event.network}.`,
          },
          422,
        );
      }
      if (isTeamAccount(config, event.counterparty.id) && !event.counterparty.team) {
        return c.json(
          {
            error: 'TEAM_MISMATCH',
            message: `${event.counterparty.id} is a team account, so counterparty.team must be true.`,
          },
          422,
        );
      }
      try {
        const r = await publisher.publish(event);
        return c.json({ topicId: r.topicId, sequenceNumber: r.sequenceNumber, txId: r.txId }, 201);
      } catch (err) {
        logger.error('internal event publish failed', err);
        return c.json(
          { error: 'PUBLISH_FAILED', message: 'The event could not be published to HCS.' },
          502,
        );
      }
    },
  );
}

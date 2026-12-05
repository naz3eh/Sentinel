import { CheckRequest } from '@sentinel/shared';
import { HTTPFacilitatorClient, type FacilitatorClient } from '@x402/core/server';
import { Hono, type Context } from 'hono';
import type { CheckService } from './check/service.js';
import { createMockCheckService } from './check/mock.js';
import { loadConfig, type Config } from './config.js';
import {
  X402Gateway,
  handlePaidCheck,
  handleSampleCheck,
  type HttpResult,
  type Logger,
  type OnPaidCheck,
} from './x402/paid-check.js';
import { InMemoryIdempotencyStore, type IdempotencyStore } from './x402/store.js';

export type { PaidCheckRecord, OnPaidCheck } from './x402/paid-check.js';

export interface AppDeps {
  config: Config;
  checkService: CheckService;
  facilitator: FacilitatorClient;
  store: IdempotencyStore;
  /** Called once per settled paid check. Step 3 publishes HCS events here. */
  onPaidCheck?: OnPaidCheck;
  logger?: Logger;
}

const send = (c: Context, r: HttpResult): Response => c.body(r.body, r.status as 200, r.headers);

export function createApp(deps: AppDeps): Hono {
  const { config, checkService, store, onPaidCheck } = deps;
  const logger = deps.logger ?? console;
  const gateway = new X402Gateway(config, deps.facilitator);
  const app = new Hono();

  app.get('/health', (c) => c.json({ ok: true, service: 'sentinel-api' }));

  app.get('/v1/check', (c) => {
    c.header('Allow', 'POST');
    return c.json(
      {
        error: 'METHOD_NOT_ALLOWED',
        message:
          'Use POST /v1/check with a JSON body { direction, amountIn, limits }. Add ?mode=sample for a free sample.',
      },
      405,
    );
  });

  app.post('/v1/check', async (c) => {
    const mode = c.req.query('mode') ?? 'paid';
    if (mode !== 'paid' && mode !== 'sample') {
      return c.json({ error: 'INVALID_MODE', message: 'mode must be "sample" or omitted' }, 400);
    }

    // 1. Validate the body before any payment handling.
    let raw: unknown;
    try {
      raw = JSON.parse(await c.req.text());
    } catch {
      return c.json({ error: 'INVALID_REQUEST', message: 'The body must be valid JSON.' }, 400);
    }
    const parsed = CheckRequest.safeParse(raw);
    if (!parsed.success) {
      const fields = parsed.error.issues.map((i) => ({
        field: i.path.join('.') || '(body)',
        message: i.message,
      }));
      return c.json(
        {
          error: 'INVALID_REQUEST',
          message: fields.map((f) => `${f.field}: ${f.message}`).join('; '),
          fields,
        },
        400,
      );
    }

    // 2. Sample mode.
    if (mode === 'sample') {
      return send(c, await handleSampleCheck(checkService, parsed.data, logger));
    }

    if (!config.sellerAccountId) {
      return c.json(
        {
          error: 'PAID_MODE_DISABLED',
          message:
            'Paid checks are not configured on this server (SELLER_ACCOUNT_ID is not set). Use ?mode=sample.',
        },
        503,
      );
    }

    // 3-4. Paid mode.
    const result = await handlePaidCheck(
      { checkService, gateway, store, onPaidCheck, logger },
      {
        request: parsed.data,
        paymentHeader: c.req.header('PAYMENT-SIGNATURE') ?? c.req.header('X-PAYMENT'),
        resource: {
          url: c.req.url.split('?')[0] ?? c.req.url,
          description: 'One Sentinel pre-trade check (HBAR/USDC on SaucerSwap)',
          mimeType: 'application/json',
        },
      },
    );
    return send(c, result);
  });

  return app;
}

/** The app as configured from the environment. Paid mode needs SELLER_ACCOUNT_ID. */
export function createAppFromEnv(env: Record<string, string | undefined> = process.env): Hono {
  const config = loadConfig(env);
  return createApp({
    config,
    checkService: createMockCheckService(config),
    facilitator: new HTTPFacilitatorClient({ url: config.facilitatorUrl }),
    store: new InMemoryIdempotencyStore(),
    onPaidCheck: async () => {},
  });
}

export const app = createAppFromEnv();

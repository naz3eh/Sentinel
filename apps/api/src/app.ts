import { CheckRequest } from '@sentinel/shared';
import { HTTPFacilitatorClient, type FacilitatorClient } from '@x402/core/server';
import { Hono, type Context } from 'hono';
import { cors } from 'hono/cors';
import type { CheckService } from './check/service.js';
import { createMarketService } from './check/live.js';
import { createMockCheckService } from './check/mock.js';
import { loadConfig, type Config } from './config.js';
import { publishPaidChecks } from './hedera/events.js';
import { DisabledPublisher, createPublisher, type HcsPublisher } from './hedera/publisher.js';
import { registerInternalEvents } from './internal/events.js';
import { createSentinelMcpHandler, type FetchLike } from './mcp/server.js';
import { getTransaction } from '@sentinel/shared/mirror';
import {
  X402Gateway,
  handlePaidCheck,
  handleSampleCheck,
  type HttpResult,
  type Logger,
  type MirrorLookup,
  type OnPaidCheck,
} from './x402/paid-check.js';
import { SqliteIdempotencyStore } from './x402/sqlite-store.js';
import type { IdempotencyStore } from './x402/store.js';

export type { PaidCheckRecord, OnPaidCheck } from './x402/paid-check.js';

export interface AppDeps {
  config: Config;
  checkService: CheckService;
  facilitator: FacilitatorClient;
  store: IdempotencyStore;
  /** Called once per settled paid check. createAppFromEnv publishes a service_payment event. */
  onPaidCheck?: OnPaidCheck;
  /** HCS publisher for POST /internal/events. Without it that route answers 502. */
  publisher?: HcsPublisher;
  /** Mirror lookups for settle-timeout recovery. */
  mirror?: MirrorLookup;
  /** Delay between mirror polls (tests inject an instant one). */
  sleep?: (ms: number) => Promise<void>;
  /** Clock in epoch ms (stale reservations). */
  now?: () => number;
  logger?: Logger;
  /** MCP adapter overrides (tests). Defaults: the app config, in-process fetch into this app. */
  mcp?: {
    /** Config the MCP tool uses (token IDs, price, selfUrl). Defaults to `config`. */
    config?: Config;
    /** Used instead of global fetch when SENTINEL_SELF_URL is set. */
    httpFetch?: FetchLike;
  };
}

const send = (c: Context, r: HttpResult): Response => c.body(r.body, r.status as 200, r.headers);

export function createApp(deps: AppDeps): Hono {
  const { config, checkService, store, onPaidCheck, mirror, sleep, now } = deps;
  const logger = deps.logger ?? console;
  const gateway = new X402Gateway(config, deps.facilitator);
  const app = new Hono();
  // Browsers (the demo web app) may call the public routes. /internal/* is server-to-server only.
  const corsMw = cors({
    origin: config.corsOrigins.length === 0 ? '*' : config.corsOrigins,
    allowMethods: ['GET', 'POST', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'PAYMENT-SIGNATURE', 'Mcp-Session-Id', 'Mcp-Protocol-Version'],
    exposeHeaders: ['PAYMENT-REQUIRED', 'PAYMENT-RESPONSE', 'X-Sentinel-Replay'],
    maxAge: 600,
  });
  app.use('/health', corsMw);
  app.use('/v1/*', corsMw);
  app.use('/mcp', corsMw);

  app.get('/health', (c) => c.json({ ok: true, service: 'sentinel-api' }));

  registerInternalEvents(app, {
    config,
    publisher: deps.publisher ?? new DisabledPublisher('no publisher configured'),
    logger,
  });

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
            'Paid checks are not configured on this server (neither SELLER_ACCOUNT_ID nor HEDERA_OPERATOR_ID is set). Use ?mode=sample.',
        },
        503,
      );
    }

    // 3-4. Paid mode.
    const result = await handlePaidCheck(
      { checkService, gateway, store, onPaidCheck, logger, mirror, sleep, now },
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

  // MCP over Streamable HTTP, stateless: a fresh server per request. The caller pays with the x402
  // MCP transport; the tool forwards the payment to POST /v1/check above (in-process via app.fetch,
  // or SENTINEL_SELF_URL over HTTP), so verify, settle, idempotency and HCS are the REST path's.
  const mcp = createSentinelMcpHandler({
    config: deps.mcp?.config ?? config,
    httpFetch: deps.mcp?.httpFetch,
    appFetch: (input, init) => Promise.resolve(app.fetch(new Request(input, init))),
    logger,
  });
  app.all('/mcp', (c) => mcp.fetch(c.req.raw));

  return app;
}

export interface EnvApp {
  app: Hono;
  config: Config;
  publisher: HcsPublisher;
}

/**
 * The app as configured from the environment: SQLite idempotency, HCS publishing when the topic
 * and operator are set, and mirror-node settle recovery. Paid mode needs a seller (or operator).
 */
export function buildAppFromEnv(env: Record<string, string | undefined> = process.env): EnvApp {
  const config = loadConfig(env);
  const logger: Logger = console;
  const publisher = createPublisher(config);
  const app = createApp({
    config,
    checkService:
      config.checkSource === 'mock'
        ? createMockCheckService(config)
        : createMarketService(config.network),
    facilitator: new HTTPFacilitatorClient({ url: config.facilitatorUrl }),
    store: new SqliteIdempotencyStore(config.idempotencyDbPath),
    publisher,
    onPaidCheck: publisher.enabled
      ? publishPaidChecks(publisher, config, logger)
      : async (r) => {
          logger.error(`HCS publishing is disabled; service_payment ${r.requestId} not published`);
        },
    mirror: { getTransaction: (txId) => getTransaction(config.mirrorNodeUrl, txId) },
    logger,
  });
  return { app, config, publisher };
}

export function createAppFromEnv(env: Record<string, string | undefined> = process.env): Hono {
  return buildAppFromEnv(env).app;
}

import { serve } from '@hono/node-server';
import { buildAppFromEnv } from './app.js';
import { describeMcpPayer } from './mcp/server.js';

const port = Number(process.env.PORT ?? 8787);
const { app, config, publisher, mcpPayer } = buildAppFromEnv();

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`sentinel-api listening on http://localhost:${info.port}`);
  if (config.sellerAccountId) {
    console.log(
      `check source: ${config.checkSource}${config.checkSource === 'mock' ? ' (MOCK reports, not market data)' : ''}`,
    );
    console.log(
      `paid mode: ${config.priceUsdc} USDC (${config.paymentUsdcTokenId}) to ${config.sellerAccountId} on ${config.network} via ${config.facilitatorUrl}`,
    );
  } else {
    console.log(
      'paid mode OFF: neither SELLER_ACCOUNT_ID nor HEDERA_OPERATOR_ID is set (sample mode still works)',
    );
  }
  console.log(
    publisher.enabled
      ? `HCS audit log: topic ${config.hcsTopicId}`
      : `HCS audit log OFF: ${'reason' in publisher ? String(publisher.reason) : 'not configured'}`,
  );
  console.log(`idempotency store: ${config.idempotencyDbPath}`);
  console.log(
    config.internalEventsSecret
      ? 'POST /internal/events: enabled'
      : 'POST /internal/events: OFF (INTERNAL_EVENTS_SECRET is not set)',
  );
  console.log(describeMcpPayer(mcpPayer));
  console.log(
    `MCP endpoint: POST /mcp (tool sentinel_check), calling /v1/check ${
      config.selfUrl ? `at ${config.selfUrl}` : 'in-process'
    }`,
  );
});

import { serve } from '@hono/node-server';
import { app } from './app.js';
import { loadConfig } from './config.js';

const port = Number(process.env.PORT ?? 8787);
const config = loadConfig();

serve({ fetch: app.fetch, port }, (info) => {
  console.log(`sentinel-api listening on http://localhost:${info.port}`);
  if (config.sellerAccountId) {
    console.log(
      `paid mode: ${config.priceUsdc} USDC (${config.usdcTokenId}) to ${config.sellerAccountId} on ${config.network} via ${config.facilitatorUrl}`,
    );
  } else {
    console.log('paid mode OFF: SELLER_ACCOUNT_ID is not set (sample mode still works)');
  }
});

import Fastify from 'fastify';
import cors from '@fastify/cors';
import { registerRoutes } from './api/routes';
import { startPaymentWatcher } from './payment/watcher';
import { startPayoutCron } from './payout/cron';
import { startContestTicker } from './api/contest';
import { startAuthReconciler } from './api/auth';

const server = Fastify({ logger: true });

async function main() {
  await server.register(cors, { origin: true });

  registerRoutes(server);

  const port = parseInt(process.env.PORT || '4000');
  await server.listen({ port, host: '0.0.0.0' });

  // Start background services
  startPaymentWatcher();
  startAuthReconciler(); // services late / tab-closed verification payments

  if (process.env.GAMBLING_MODE === 'live' || process.env.GAMBLING_MODE === 'test') {
    startPayoutCron();
  }
  startContestTicker(); // admin-scheduled tournaments (auto open/close)
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

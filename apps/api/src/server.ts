import { app } from './app.js';
import { assertConfig, config } from './config.js';
import { getPrismaClient } from '@personal-schedule/database';
import { startWorkerLoop } from './jobs/worker-loop.js';
import { shutdownUed } from './modules/integrations/ued/browser.js';
import { createHttpDrainStep, createShutdownCoordinator } from './lib/graceful-shutdown.js';
import { setupWebSocketServer } from './modules/realtime/websocket.server.js';

assertConfig();
const port = config.port;
const isTestEnv = process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST);
const workerEnabled = !isTestEnv && process.env.WORKER_ENABLED !== 'false';
const stopWorker = workerEnabled ? startWorkerLoop() : async () => {};

const server = app.listen(port, () => {
  console.info(`API listening on http://localhost:${port}`);
});

const wss = setupWebSocketServer(server);

const shutdown = createShutdownCoordinator({
  label: 'API server',
  phases: [
    [
      { name: 'http', run: createHttpDrainStep(server) },
      { name: 'websocket', run: async () => { wss.close(); } },
      { name: 'worker', run: stopWorker },
    ],
    [{ name: 'ued-browser', run: shutdownUed }],
    [{ name: 'database', run: () => getPrismaClient().$disconnect() }],
  ],
  onHardTimeout: () => server.closeAllConnections(),
});

process.once('SIGINT', () => { void shutdown('SIGINT'); });
process.once('SIGTERM', () => { void shutdown('SIGTERM'); });
process.once('uncaughtException', (err) => { console.error('Uncaught exception', { name: err?.name, message: err?.message }); void shutdown('uncaughtException'); });
process.on('unhandledRejection', (reason) => {
  console.error('Unhandled rejection caught safely:', {
    reason: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error ? reason.stack : undefined,
  });
});

import { createApp } from './app.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { prisma } from './lib/prisma.js';
import { redis } from './lib/redis.js';
import { closeDispatchQueue } from './modules/dispatch/dispatch.queue.js';
import { startDispatchWorker, type DispatchWorkerHandle } from './modules/dispatch/dispatch.worker.js';
import { closeAllTracking } from './modules/tracking/tracking.hub.js';

const server = createApp().listen(env.PORT, (error) => {
  if (error) {
    logger.fatal({ err: error }, 'Failed to start server');
    process.exit(1);
  }
  logger.info(`Server listening on port ${env.PORT}`);
});

let worker: DispatchWorkerHandle | undefined;
if (env.RUN_WORKER) {
  worker = await startDispatchWorker();
}

function shutdown(signal: string): void {
  logger.info(`${signal} received, shutting down`);
  // Open event streams would keep the server from closing, so end them first.
  void closeAllTracking();
  server.close(async () => {
    await worker?.close();
    await closeDispatchQueue();
    await prisma.$disconnect();
    await redis.quit();
    process.exit(0);
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
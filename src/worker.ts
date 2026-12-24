import { logger } from './config/logger.js';
import { prisma } from './lib/prisma.js';
import { redis } from './lib/redis.js';
import { startDispatchWorker } from './modules/dispatch/dispatch.worker.js';

// Standalone worker process: run it separately from the API if you want to scale them apart.
const handle = await startDispatchWorker();

async function shutdown(signal: string): Promise<void> {
  logger.info(`${signal} received, stopping worker`);
  await handle.close();
  await prisma.$disconnect();
  await redis.quit();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
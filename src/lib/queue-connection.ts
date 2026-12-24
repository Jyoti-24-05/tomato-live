import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';

/**
 * BullMQ needs its own connections. Workers use blocking commands, so
 * maxRetriesPerRequest must be null for them.
 */
export function createBullConnection(): Redis {
  const connection = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
  connection.on('error', (error) => {
    logger.error({ err: error }, 'BullMQ Redis connection error');
  });
  return connection;
}
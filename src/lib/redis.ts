import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { logger } from '../config/logger.js';

/** Shared connection for ordinary commands (location data, caches). */
export const redis = new Redis(env.REDIS_URL, {
  // Fail a command quickly when Redis is down instead of hanging the request.
  maxRetriesPerRequest: 2,
  enableReadyCheck: true,
});

// Without a listener, a connection error would crash the process.
redis.on('error', (error) => {
  logger.error({ err: error }, 'Redis connection error');
});
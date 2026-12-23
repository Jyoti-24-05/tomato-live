import { env } from '../../src/config/env.js';
import { redis } from '../../src/lib/redis.js';

/** Empties the test Redis database. Refuses to run against database 0. */
export async function resetRedis(): Promise<void> {
  const database = new URL(env.REDIS_URL).pathname.replace('/', '');
  if (env.NODE_ENV !== 'test' || database === '' || database === '0') {
    throw new Error(`Refusing to flush Redis database "${database || '0'}" outside the test database`);
  }
  await redis.flushdb();
}
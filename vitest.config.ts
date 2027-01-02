import { defineConfig } from 'vitest/config';

const testRedisUrl = process.env.TEST_REDIS_URL ?? 'redis://127.0.0.1:6379/1';
const testDatabaseUrl =
  process.env.TEST_DATABASE_URL ?? 'postgresql://tomato:tomato@127.0.0.1:5434/tomato_test';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    // Tests share one database, so test files run one at a time.
    fileParallelism: false,
    env: {
      NODE_ENV: 'test',
      DATABASE_URL: testDatabaseUrl,
      REDIS_URL: testRedisUrl,
      RIDER_OFFLINE_SECONDS: '60',
      DISPATCH_RADIUS_KM: '5',
      OFFER_TTL_SECONDS: '30',
      ENABLE_EVAL_HOOKS: 'true',
      ENABLE_MOCK_PAYMENT: 'true',
      LLM_PROVIDER: 'none',
      SUPPORT_RATE_LIMIT_PER_MINUTE: '10',
      JWT_SECRET: 'test-secret-test-secret-test-secret-123456',
      BCRYPT_ROUNDS: '4',
      PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
      WEBHOOK_TOLERANCE_SECONDS: '300',
    },
  },
});
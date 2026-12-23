import { defineConfig } from 'vitest/config';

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
      JWT_SECRET: 'test-secret-test-secret-test-secret-123456',
      BCRYPT_ROUNDS: '4',
      PAYMENT_WEBHOOK_SECRET: 'whsec_aiopen_r2_test',
      WEBHOOK_TOLERANCE_SECONDS: '300',
    },
  },
});
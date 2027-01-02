import 'dotenv/config';
import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'silent']).default('info'),
  CORS_ORIGIN: z.string().default('*'),
  DATABASE_URL: z.string().min(1, 'DATABASE_URL is required'),
  JWT_SECRET: z.string().min(32, 'JWT_SECRET must be at least 32 characters'),
  JWT_EXPIRES_IN_SECONDS: z.coerce.number().int().positive().default(7 * 24 * 60 * 60),
  BCRYPT_ROUNDS: z.coerce.number().int().min(4).max(15).default(10),
  PAYMENT_WEBHOOK_SECRET: z.string().min(8, 'PAYMENT_WEBHOOK_SECRET is required'),
  WEBHOOK_TOLERANCE_SECONDS: z.coerce.number().int().min(1).default(300),
  REDIS_URL: z.string().min(1, 'REDIS_URL is required'),
  RIDER_OFFLINE_SECONDS: z.coerce.number().int().min(1).default(60),
  DISPATCH_RADIUS_KM: z.coerce.number().positive().max(100).default(5),
  OFFER_TTL_SECONDS: z.coerce.number().int().min(1).default(30),
  MAINTENANCE_INTERVAL_SECONDS: z.coerce.number().int().min(1).default(5),
  DISPATCH_CONCURRENCY: z.coerce.number().int().min(1).max(100).default(10),
  RUN_WORKER: z.stringbool().default(true),
  ENABLE_EVAL_HOOKS: z.stringbool().default(false),
  ENABLE_MOCK_PAYMENT: z.stringbool().default(false),
  LLM_PROVIDER: z.enum(['gemini', 'none']).default('gemini'),
  LLM_API_KEY: z
    .string()
    .optional()
    .transform((value) => value?.trim() || undefined),
  LLM_MODEL: z.string().min(1).default('gemini-2.5-flash'),
  LLM_TIMEOUT_MS: z.coerce.number().int().min(1_000).max(60_000).default(10_000),
  DB_POOL_MAX: z.coerce.number().int().min(2).max(100).default(20),
  SUPPORT_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).default(10),
});

const parsed = envSchema.safeParse(process.env);

if (!parsed.success) {
  console.error('Invalid environment variables:', z.prettifyError(parsed.error));
  process.exit(1);
}

export const env = parsed.data;
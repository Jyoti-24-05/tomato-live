import { randomUUID } from 'node:crypto';
import cors from 'cors';
import express, { type Express } from 'express';
import helmet from 'helmet';
import { pinoHttp } from 'pino-http';
import swaggerUi from 'swagger-ui-express';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { openApiSpec } from './docs/spec.js';
import { prisma } from './lib/prisma.js';
import { redis } from './lib/redis.js';
import { errorHandler, notFoundHandler } from './middleware/error-handler.js';
import { adminRouter } from './modules/admin/admin.routes.js';
import { authRouter } from './modules/auth/auth.routes.js';
import { evalRouter } from './modules/eval/eval.routes.js';
import { orderRouter } from './modules/orders/order.routes.js';
import { paymentRouter } from './modules/payments/payment.routes.js';
import { restaurantRouter } from './modules/restaurants/restaurant.routes.js';
import { riderRouter } from './modules/riders/rider.routes.js';
import { supportRouter } from './modules/support/support.routes.js';

export function createApp(): Express {
  const app = express();

  // Behind Render's proxy: trust the first hop so req.ip and req.protocol are the client's.
  app.set('trust proxy', 1);

  app.use(
    pinoHttp({
      logger,
      serializers: {
        req: (req: { id: unknown; method: string; url: string }) => ({
          id: req.id,
          method: req.method,
          url: req.url,
        }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
      genReqId: (_req, res) => {
        const id = randomUUID();
        res.setHeader('X-Request-Id', id);
        return id;
      },
    }),
  );

  // API documentation. Its page needs a looser content-security policy than the API, so it
  // is mounted before the strict helmet below.
  app.get('/docs.json', (_req, res) => {
    res.json(openApiSpec);
  });
  app.use(
    '/docs',
    helmet({ contentSecurityPolicy: false }),
    swaggerUi.serve,
    swaggerUi.setup(openApiSpec, { customSiteTitle: 'Tomato Live API' }),
  );

  app.use(helmet());
  app.use(cors({ origin: env.CORS_ORIGIN === '*' ? '*' : env.CORS_ORIGIN.split(',') }));

  // The payment router is mounted BEFORE the JSON parser on purpose: webhook
  // signatures are computed over the exact raw bytes, which a JSON parser would discard.
  app.use('/api/payments', paymentRouter);

  app.use(express.json({ limit: '100kb' }));

  // A friendly landing answer for anyone who opens the address in a browser.
  app.get('/', (_req, res) => {
    res.json({
      name: 'Tomato Live API',
      docs: '/docs',
      openapi: '/docs.json',
      health: '/health',
      readiness: '/health/ready',
    });
  });

  app.get('/health', (_req, res) => {
    res.json({
      status: 'ok',
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    });
  });

  // Readiness checks the dependencies. Use /health for simple liveness checks.
  app.get('/health/ready', async (_req, res) => {
    try {
      await Promise.all([prisma.$queryRaw`SELECT 1`, redis.ping()]);
      res.json({ status: 'ready' });
    } catch {
      res.status(503).json({ status: 'unavailable' });
    }
  });

  app.use('/api/auth', authRouter);
  app.use('/api/orders', orderRouter);
  app.use('/api/restaurants', restaurantRouter);
  app.use('/api/riders', riderRouter);
  app.use('/api/support', supportRouter);
  app.use('/api/admin', adminRouter);

  // Automated-evaluation hooks exist only when explicitly enabled.
  if (env.ENABLE_EVAL_HOOKS) {
    app.use('/api/eval', evalRouter);
  }

  app.use(notFoundHandler);
  app.use(errorHandler);

  return app;
}
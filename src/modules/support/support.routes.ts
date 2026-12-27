import { Router } from 'express';
import { env } from '../../config/env.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { rateLimit } from '../../middleware/rate-limit.js';
import { validateBody } from '../../middleware/validate.js';
import { askSchema, type AskBody } from './support.schemas.js';
import { askSupport } from './support.service.js';
import { getSupportDeps } from './support.wiring.js';

export const supportRouter = Router();

supportRouter.use(authenticate);

supportRouter.post(
  '/ask',
  authorize('CUSTOMER'),
  rateLimit({ prefix: 'support-ask', max: env.SUPPORT_RATE_LIMIT_PER_MINUTE, windowSeconds: 60 }),
  validateBody(askSchema),
  async (req, res) => {
    const body = req.body as AskBody;
    const result = await askSupport(
      { customerId: req.user!.id, question: body.question, orderId: body.orderId },
      getSupportDeps(),
    );
    res.json(result);
  },
);
import { Router } from 'express';
import { AppError } from '../../lib/errors.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validateBody, validateParams } from '../../middleware/validate.js';
import { publishOrderEvent } from '../tracking/tracking.events.js';
import { attachTracker } from '../tracking/tracking.hub.js';
import {
  changeStatusSchema,
  createOrderSchema,
  idempotencyKeySchema,
  idParamSchema,
} from './order.schemas.js';
import { toOrderJson } from './order.serializer.js';
import * as orderService from './order.service.js';

export const orderRouter = Router();

orderRouter.use(authenticate);

orderRouter.post('/', authorize('CUSTOMER'), validateBody(createOrderSchema), async (req, res) => {
  const key = idempotencyKeySchema.safeParse(req.header('Idempotency-Key'));
  if (!key.success) {
    throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'The Idempotency-Key header is required');
  }

  const { order, replayed } = await orderService.createOrder(req.user!.id, key.data, req.body);
  res.setHeader('Idempotent-Replayed', String(replayed));
  res.status(201).json(toOrderJson(order));
});

orderRouter.get('/:id', validateParams(idParamSchema), async (req, res) => {
  const { id } = req.params as { id: string };
  const order = await orderService.getOrderForUser(req.user!, id);
  res.json(toOrderJson(order));
});

// Live tracking (Server-Sent Events). Access is checked first, so a refusal is an
// ordinary JSON error and the stream only opens for people allowed to see the order.
orderRouter.get('/:id/track', validateParams(idParamSchema), async (req, res) => {
  const { id } = req.params as { id: string };
  await orderService.getOrderForUser(req.user!, id);
  await attachTracker(req, res, id);
});

orderRouter.post(
  '/:id/status',
  validateParams(idParamSchema),
  validateBody(changeStatusSchema),
  async (req, res) => {
    const { id } = req.params as { id: string };
    const order = await orderService.changeOrderStatus(req.user!, id, req.body.status);
    await publishOrderEvent(id); // wake up anyone tracking this order
    res.json(toOrderJson(order));
  },
);
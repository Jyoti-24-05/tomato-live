import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validateParams } from '../../middleware/validate.js';
import { classifyDelay } from '../support/delay-classifier.js';
import { loadOrderFacts } from '../support/support.facts.js';

export const adminRouter = Router();

adminRouter.use(authenticate, authorize('ADMIN'));

const idParams = z.object({ id: z.uuid() });

// Why is one order late? Every line of evidence comes from recorded data.
adminRouter.get('/orders/:id/delay', validateParams(idParams), async (req, res) => {
  const { id } = req.params as { id: string };
  const facts = await loadOrderFacts(id);
  if (!facts) throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');

  res.json({ order_id: id, status: facts.status, ...classifyDelay(facts) });
});

// All unfinished orders with their delay classification, oldest first, plus counts per cause.
adminRouter.get('/delays', async (_req, res) => {
  const active = await prisma.order.findMany({
    where: { status: { in: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP'] } },
    orderBy: { createdAt: 'asc' },
    select: { id: true },
    take: 100,
  });

  const orders = [];
  const counts: Record<string, number> = {};
  for (const { id } of active) {
    const facts = await loadOrderFacts(id);
    if (!facts) continue;
    const result = classifyDelay(facts);
    if (result.late) counts[result.category] = (counts[result.category] ?? 0) + 1;
    orders.push({ order_id: id, status: facts.status, ...result });
  }

  res.json({ checked: orders.length, late: orders.filter((o) => o.late).length, counts, orders });
});
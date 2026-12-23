import { Router } from 'express';
import { authenticate, authorize } from '../../middleware/auth.js';
import { prisma } from '../../lib/prisma.js';
import { restaurantOrdersQuerySchema } from '../orders/order.schemas.js';
import { toOrderJson } from '../orders/order.serializer.js';

export const restaurantRouter = Router();

restaurantRouter.use(authenticate);

// Lets a customer discover restaurant ids to order from.
restaurantRouter.get('/', async (_req, res) => {
  const restaurants = await prisma.restaurant.findMany({
    include: { user: { select: { name: true } } },
    take: 100,
    orderBy: { userId: 'asc' },
  });
  res.json({
    restaurants: restaurants.map((r) => ({ id: r.userId, name: r.user.name, lat: r.lat, lng: r.lng })),
  });
});

// A restaurant's own order queue, newest first.
restaurantRouter.get('/me/orders', authorize('RESTAURANT'), async (req, res) => {
  const { status } = restaurantOrdersQuerySchema.parse(req.query);
  const orders = await prisma.order.findMany({
    where: { restaurantId: req.user!.id, ...(status && { status }) },
    include: { items: true, payment: true },
    orderBy: { createdAt: 'desc' },
    take: 100,
  });
  res.json({ orders: orders.map(toOrderJson) });
});
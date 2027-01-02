import { z } from 'zod';
import { OrderStatus } from '../../generated/prisma/enums.js';
import { prisma } from '../../lib/prisma.js';
import type { AuthUser } from '../../types/express.js';
import type { OrderWithRelations } from './order.serializer.js';

export const listOrdersQuerySchema = z.object({
  status: z.enum(OrderStatus).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
});

export type ListOrdersQuery = z.infer<typeof listOrdersQuerySchema>;

/** Orders the user may see, newest first: their own as a customer, restaurant or rider; all for an admin. */
export async function listOrdersForUser(user: AuthUser, query: ListOrdersQuery): Promise<OrderWithRelations[]> {
  const scope =
    user.role === 'CUSTOMER'
      ? { customerId: user.id }
      : user.role === 'RESTAURANT'
        ? { restaurantId: user.id }
        : user.role === 'RIDER'
          ? { riderId: user.id }
          : {};

  return prisma.order.findMany({
    where: { ...scope, ...(query.status && { status: query.status }) },
    include: { items: true, payment: true },
    orderBy: { createdAt: 'desc' },
    take: query.limit,
  });
}
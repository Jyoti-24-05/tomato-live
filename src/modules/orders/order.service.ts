import { createHash } from 'node:crypto';
import { Prisma } from '../../generated/prisma/client.js';
import { OfferStatus, OrderStatus, PaymentStatus } from '../../generated/prisma/enums.js';
import type { Role } from '../../generated/prisma/enums.js';
import type { AuthUser } from '../../types/express.js';
import { AppError } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import { releaseRiderSlot } from '../dispatch/capacity.js';
import { enqueueDispatch } from '../dispatch/dispatch.queue.js';
import type { CreateOrderInput } from './order.schemas.js';
import type { OrderWithRelations } from './order.serializer.js';
import { checkTransition } from './order.state-machine.js';

const orderInclude = { items: true, payment: true } as const;

function hashRequest(input: CreateOrderInput): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

async function findReplay(
  customerId: string,
  key: string,
  requestHash: string,
): Promise<OrderWithRelations | null> {
  const record = await prisma.idempotencyRecord.findUnique({
    where: { customerId_key: { customerId, key } },
    include: { order: { include: orderInclude } },
  });
  if (!record) return null;

  if (record.requestHash !== requestHash) {
    throw new AppError(
      422,
      'IDEMPOTENCY_KEY_REUSED',
      'This Idempotency-Key was already used with a different request body',
    );
  }
  return record.order;
}

export async function createOrder(
  customerId: string,
  key: string,
  input: CreateOrderInput,
): Promise<{ order: OrderWithRelations; replayed: boolean }> {
  const requestHash = hashRequest(input);

  const existing = await findReplay(customerId, key, requestHash);
  if (existing) return { order: existing, replayed: true };

  const restaurant = await prisma.restaurant.findUnique({ where: { userId: input.restaurantId } });
  if (!restaurant) {
    throw new AppError(404, 'RESTAURANT_NOT_FOUND', 'Restaurant not found');
  }

  const total = input.items.reduce((sum, item) => sum + item.price * item.quantity, 0);
  if (total <= 0) {
    throw new AppError(400, 'VALIDATION_ERROR', 'Order total must be greater than zero');
  }

  try {
    // The order and its idempotency record commit together or not at all. If two
    // requests with the same key race, the loser fails on the record's primary key,
    // rolls back its own order, and returns the winner's order instead.
    const order = await prisma.$transaction(async (tx) => {
      const created = await tx.order.create({
        data: {
          customerId,
          restaurantId: input.restaurantId,
          total,
          dropLat: input.drop?.lat ?? restaurant.lat,
          dropLng: input.drop?.lng ?? restaurant.lng,
          items: {
            create: input.items.map((item) => ({
              name: item.name,
              quantity: item.quantity,
              unitPrice: item.price,
            })),
          },
          payment: { create: { amount: total } },
          statusHistory: { create: { toStatus: OrderStatus.PLACED, actorId: customerId } },
        },
        include: orderInclude,
      });
      await tx.idempotencyRecord.create({
        data: { customerId, key, requestHash, orderId: created.id },
      });
      return created;
    });
    return { order, replayed: false };
  } catch (error) {
    if (isUniqueViolation(error)) {
      const winner = await findReplay(customerId, key, requestHash);
      if (winner) return { order: winner, replayed: true };
    }
    throw error;
  }
}

async function loadOrder(orderId: string): Promise<OrderWithRelations> {
  const order = await prisma.order.findUnique({ where: { id: orderId }, include: orderInclude });
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }
  return order;
}

/** True when the user owns, serves or administers this order. */
async function canViewOrder(user: AuthUser, order: OrderWithRelations): Promise<boolean> {
  switch (user.role) {
    case 'ADMIN':
      return true;
    case 'CUSTOMER':
      return order.customerId === user.id;
    case 'RESTAURANT':
      return order.restaurantId === user.id;
    case 'RIDER': {
      if (order.riderId === user.id) return true;
      const offers = await prisma.riderOffer.count({
        where: { orderId: order.id, riderId: user.id },
      });
      return offers > 0;
    }
  }
}

export async function getOrderForUser(user: AuthUser, orderId: string): Promise<OrderWithRelations> {
  const order = await loadOrder(orderId);
  if (!(await canViewOrder(user, order))) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
  }
  return order;
}

function actorOwnsOrder(user: AuthUser, order: OrderWithRelations): boolean {
  switch (user.role) {
    case 'ADMIN':
      return true;
    case 'CUSTOMER':
      return order.customerId === user.id;
    case 'RESTAURANT':
      return order.restaurantId === user.id;
    case 'RIDER':
      return order.riderId === user.id;
  }
}

function timestampsFor(target: OrderStatus, now: Date): Prisma.OrderUpdateManyMutationInput {
  switch (target) {
    case OrderStatus.READY:
      return { readyAt: now };
    case OrderStatus.PICKED_UP:
      return { pickedUpAt: now };
    case OrderStatus.DELIVERED:
      return { deliveredAt: now };
    case OrderStatus.CANCELLED:
      return { cancelledAt: now };
    default:
      return {};
  }
}

export async function changeOrderStatus(
  user: AuthUser,
  orderId: string,
  target: OrderStatus,
): Promise<OrderWithRelations> {
  const order = await loadOrder(orderId);

  if (!actorOwnsOrder(user, order)) {
    throw new AppError(403, 'FORBIDDEN', 'You do not have access to this order');
  }

  // A paid order is accepted automatically, so a restaurant confirming it again is a no-op.
  const staff: Role[] = ['RESTAURANT', 'ADMIN'];
  if (target === OrderStatus.ACCEPTED && order.status === OrderStatus.ACCEPTED && staff.includes(user.role)) {
    return order;
  }

  const check = checkTransition(order.status, target, user.role);
  if (!check.ok) {
    if (check.reason === 'ROLE_NOT_ALLOWED') {
      throw new AppError(403, 'FORBIDDEN', `Your role cannot move an order to ${target}`);
    }
    throw new AppError(409, 'ILLEGAL_TRANSITION', `Cannot change order from ${order.status} to ${target}`);
  }

  if (target === OrderStatus.ACCEPTED && !order.paidAt) {
    throw new AppError(409, 'PAYMENT_REQUIRED', 'The order cannot be accepted before payment succeeds');
  }

  const result = await prisma.$transaction(async (tx) => {
    const now = new Date();

    // Conditional update: succeeds only if the status is still what we validated against.
    const updated = await tx.order.updateMany({
      where: { id: orderId, status: order.status },
      data: { status: target, ...timestampsFor(target, now) },
    });
    if (updated.count === 0) {
      throw new AppError(409, 'CONFLICT', 'The order status changed at the same time; please retry');
    }

    await tx.orderStatusHistory.create({
      data: { orderId, fromStatus: order.status, toStatus: target, actorId: user.id },
    });

    if (target === OrderStatus.DELIVERED && order.riderId) {
      await releaseRiderSlot(tx, order.riderId);
    }

    if (target === OrderStatus.CANCELLED) {
      // Every live offer holds exactly one capacity slot, so revoke each and give the slot back.
      const liveOffers = await tx.riderOffer.findMany({
        where: { orderId, status: { in: [OfferStatus.PENDING, OfferStatus.ACCEPTED] } },
        select: { id: true, riderId: true },
      });
      if (liveOffers.length > 0) {
        await tx.riderOffer.updateMany({
          where: { id: { in: liveOffers.map((offer) => offer.id) } },
          data: { status: OfferStatus.REVOKED, respondedAt: now },
        });
        for (const offer of liveOffers) {
          await releaseRiderSlot(tx, offer.riderId);
        }
      }
      await tx.payment.updateMany({
        where: { orderId, status: PaymentStatus.SUCCEEDED },
        data: { status: PaymentStatus.REFUND_PENDING },
      });
    }

    return tx.order.findUniqueOrThrow({ where: { id: orderId }, include: orderInclude });
  });

  // Dispatch never runs inside the HTTP request: we only drop a job on the queue,
  // after the READY status is committed. If this fails, the maintenance sweep
  // finds the READY order and queues it again.
  if (target === OrderStatus.READY) {
    await enqueueDispatch(orderId);
  }

  return result;
}
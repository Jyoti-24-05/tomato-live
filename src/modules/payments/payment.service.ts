import { Prisma } from '../../generated/prisma/client.js';
import { OrderStatus, PaymentStatus } from '../../generated/prisma/enums.js';
import { AppError } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import type { WebhookEvent } from './payment.schemas.js';

export type WebhookOutcome =
  | 'ACCEPTED' // payment verified, order moved to ACCEPTED
  | 'DUPLICATE' // this event id was already processed
  | 'ALREADY_PAID' // another payment event already paid this order
  | 'ORDER_CANCELLED' // order was cancelled; payment flagged for refund
  | 'RECORDED'; // event stored, no state change (for example payment.failed)

export interface WebhookResult {
  outcome: WebhookOutcome;
  orderStatus: OrderStatus;
}

const HANDLED_TYPES = new Set(['payment.succeeded', 'payment.failed']);

export function isHandledEventType(type: string): boolean {
  return HANDLED_TYPES.has(type);
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

export async function processWebhookEvent(event: WebhookEvent): Promise<WebhookResult> {
  const orderId = event.data.order_id;

  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { id: true, total: true, status: true },
  });
  if (!order) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  if (event.type === 'payment.succeeded' && event.data.amount !== order.total) {
    throw new AppError(
      422,
      'AMOUNT_MISMATCH',
      `Payment amount ${event.data.amount} does not match the order total ${order.total}`,
    );
  }

  try {
    const outcome = await prisma.$transaction(async (tx): Promise<WebhookOutcome> => {
      // The event id is the primary key, so a replay fails right here and
      // nothing below runs a second time.
      await tx.paymentEvent.create({
        data: {
          id: event.id,
          orderId,
          type: event.type,
          payload: event as unknown as Prisma.InputJsonValue,
        },
      });

      if (event.type !== 'payment.succeeded') return 'RECORDED';

      // Only an unpaid, still-PLACED order can be accepted, and only once.
      const accepted = await tx.order.updateMany({
        where: { id: orderId, status: OrderStatus.PLACED, paidAt: null },
        data: { paidAt: new Date(), status: OrderStatus.ACCEPTED },
      });

      if (accepted.count === 1) {
        await tx.payment.updateMany({
          where: { orderId },
          data: { status: PaymentStatus.SUCCEEDED },
        });
        await tx.orderStatusHistory.create({
          data: { orderId, fromStatus: OrderStatus.PLACED, toStatus: OrderStatus.ACCEPTED },
        });
        return 'ACCEPTED';
      }

      const current = await tx.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { status: true },
      });
      if (current.status === OrderStatus.CANCELLED) {
        await tx.payment.updateMany({
          where: { orderId, status: PaymentStatus.PENDING },
          data: { status: PaymentStatus.REFUND_PENDING },
        });
        return 'ORDER_CANCELLED';
      }
      return 'ALREADY_PAID';
    });

    const final = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { status: true },
    });
    return { outcome, orderStatus: final.status };
  } catch (error) {
    if (isUniqueViolation(error)) {
      const current = await prisma.order.findUniqueOrThrow({
        where: { id: orderId },
        select: { status: true },
      });
      return { outcome: 'DUPLICATE', orderStatus: current.status };
    }
    throw error;
  }
}
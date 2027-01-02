import { randomUUID } from 'node:crypto';
import { AppError } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import { publishOrderEvent } from '../tracking/tracking.events.js';
import { processWebhookEvent, type WebhookResult } from './payment.service.js';

/**
 * A stand-in payment provider for the demo web app. A browser must never hold the
 * webhook secret, so this runs the same verified payment logic on the server, for
 * the customer's own order and for exactly the order total.
 */
export async function payWithMockProvider(
  customerId: string,
  orderId: string,
  simulate: 'success' | 'failure',
): Promise<WebhookResult> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: { customerId: true, total: true },
  });
  // Someone else's order looks exactly like a missing one.
  if (!order || order.customerId !== customerId) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  const failed = simulate === 'failure';
  const result = await processWebhookEvent({
    // A success uses a fixed id per order, so paying twice is harmless.
    id: failed ? `evt_mock_fail_${randomUUID()}` : `evt_mock_${orderId}`,
    type: failed ? 'payment.failed' : 'payment.succeeded',
    data: { order_id: orderId, amount: order.total },
  });

  if (result.outcome === 'ACCEPTED') {
    await publishOrderEvent(orderId); // anyone tracking the order sees it accepted
  }
  return result;
}
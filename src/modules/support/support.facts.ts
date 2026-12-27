import { env } from '../../config/env.js';
import { prisma } from '../../lib/prisma.js';
import { getRiderPresence } from '../riders/rider-location.service.js';
import { calculateEta } from '../tracking/eta.js';

/** Everything we know about one order, read straight from the database and Redis. */
export interface OrderFacts {
  orderId: string;
  customerId: string;
  restaurantName: string;
  status: string;
  total: number;
  items: { name: string; quantity: number; price: number }[];
  createdAt: Date;
  paidAt: Date | null;
  readyAt: Date | null;
  assignedAt: Date | null;
  pickedUpAt: Date | null;
  deliveredAt: Date | null;
  cancelledAt: Date | null;
  paymentStatus: string | null;
  failedPaymentEvents: number;
  riderId: string | null;
  rider: { online: boolean; lat: number; lng: number; lastSeenMs: number } | null;
  offers: { total: number; pending: number; expired: number; revoked: number; accepted: number };
  attempts: { total: number; noEligible: number; failed: number; lastOutcome: string | null; lastAt: Date | null };
  history: { from: string | null; to: string; at: Date }[];
  eta: { seconds: number; minutes: number; distanceKm: number } | null;
  /** Why there is no ETA, when there is none. */
  etaUnavailableReason: string | null;
}

export async function loadOrderFacts(orderId: string, now: number = Date.now()): Promise<OrderFacts | null> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    include: {
      items: true,
      payment: true,
      restaurant: { include: { user: { select: { name: true } } } },
      statusHistory: { orderBy: { createdAt: 'asc' } },
    },
  });
  if (!order) return null;

  const [failedPaymentEvents, offerGroups, attempts] = await Promise.all([
    prisma.paymentEvent.count({ where: { orderId, type: 'payment.failed' } }),
    prisma.riderOffer.groupBy({ by: ['status'], where: { orderId }, _count: { _all: true } }),
    prisma.dispatchAttempt.findMany({ where: { orderId }, orderBy: { createdAt: 'desc' }, take: 50 }),
  ]);

  const offerCount = (status: string): number =>
    offerGroups.find((group) => group.status === status)?._count._all ?? 0;

  const presence = order.riderId ? await getRiderPresence(order.riderId, now) : null;
  const rider = presence
    ? { online: presence.online, lat: presence.lat, lng: presence.lng, lastSeenMs: presence.lastSeenMs }
    : null;

  let eta: OrderFacts['eta'] = null;
  let etaUnavailableReason: string | null = null;
  if (order.status === 'DELIVERED' || order.status === 'CANCELLED') {
    etaUnavailableReason = 'The order is already finished.';
  } else if (!order.riderId) {
    etaUnavailableReason = 'No rider has been assigned yet.';
  } else if (!rider) {
    etaUnavailableReason = 'The rider has not shared a location yet.';
  } else if (now - rider.lastSeenMs > env.RIDER_OFFLINE_SECONDS * 1000) {
    etaUnavailableReason = "The rider's location is out of date.";
  } else {
    const result = calculateEta({
      status: order.status,
      rider: { lat: rider.lat, lng: rider.lng },
      pickup: { lat: order.restaurant.lat, lng: order.restaurant.lng },
      drop: { lat: order.dropLat, lng: order.dropLng },
    });
    if (result) {
      eta = {
        seconds: result.seconds,
        minutes: Math.ceil(result.seconds / 60),
        distanceKm: Math.round(result.distanceKm * 100) / 100,
      };
    } else {
      etaUnavailableReason = 'An arrival time cannot be estimated at this stage.';
    }
  }

  const noEligible = attempts.filter((a) => a.outcome === 'NO_ELIGIBLE_RIDER').length;
  const failed = attempts.filter((a) => a.outcome === 'FAILED').length;
  const latest = attempts[0];

  return {
    orderId: order.id,
    customerId: order.customerId,
    restaurantName: order.restaurant.user.name,
    status: order.status,
    total: order.total,
    items: order.items.map((item) => ({ name: item.name, quantity: item.quantity, price: item.unitPrice })),
    createdAt: order.createdAt,
    paidAt: order.paidAt,
    readyAt: order.readyAt,
    assignedAt: order.assignedAt,
    pickedUpAt: order.pickedUpAt,
    deliveredAt: order.deliveredAt,
    cancelledAt: order.cancelledAt,
    paymentStatus: order.payment?.status ?? null,
    failedPaymentEvents,
    riderId: order.riderId,
    rider,
    offers: {
      total: offerGroups.reduce((sum, group) => sum + group._count._all, 0),
      pending: offerCount('PENDING'),
      expired: offerCount('EXPIRED'),
      revoked: offerCount('REVOKED'),
      accepted: offerCount('ACCEPTED'),
    },
    attempts: {
      total: attempts.length,
      noEligible,
      failed,
      lastOutcome: latest?.outcome ?? null,
      lastAt: latest?.createdAt ?? null,
    },
    history: order.statusHistory.map((row) => ({ from: row.fromStatus, to: row.toStatus, at: row.createdAt })),
    eta,
    etaUnavailableReason,
  };
}
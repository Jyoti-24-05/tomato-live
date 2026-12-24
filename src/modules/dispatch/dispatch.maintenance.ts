import { logger } from '../../config/logger.js';
import { OrderStatus } from '../../generated/prisma/enums.js';
import { prisma } from '../../lib/prisma.js';
import { filterOfflineRiders, sweepOfflineRiders } from '../riders/rider-location.service.js';
import { enqueueDispatch } from './dispatch.queue.js';
import { expireOffer, revokeOffer } from './dispatch.service.js';

export interface MaintenanceReport {
  sweptRiders: number;
  expiredOffers: number;
  revokedOffers: number;
  requeuedOrders: number;
}

/** A READY order with no recent attempt is retried after this long. */
const RETRY_AFTER_SECONDS = 5;

/**
 * Housekeeping that makes the system self-healing. Every step is idempotent, so
 * running it on several workers at once, or twice in a row, is harmless.
 *
 *  1. Remove silent riders from Redis.
 *  2. Expire overdue offers (backup for a lost delayed job).
 *  3. Withdraw pending offers held by riders who went offline.
 *  4. Re-queue READY orders that nobody is working on.
 */
export async function runMaintenance(now: number = Date.now()): Promise<MaintenanceReport> {
  const sweptRiders = await sweepOfflineRiders(now);

  let expiredOffers = 0;
  const overdue = await prisma.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "RiderOffer"
    WHERE "status" = 'PENDING' AND "expiresAt" <= clock_timestamp()
    ORDER BY "expiresAt" ASC LIMIT 200`;
  for (const { id } of overdue) {
    const result = await expireOffer(id);
    if (result.outcome === 'EXPIRED') {
      expiredOffers += 1;
      await enqueueDispatch(result.orderId);
    }
  }

  let revokedOffers = 0;
  const pending = await prisma.riderOffer.findMany({
    where: { status: 'PENDING' },
    select: { id: true, riderId: true },
    take: 500,
  });
  const offline = new Set(await filterOfflineRiders([...new Set(pending.map((o) => o.riderId))], now));
  for (const offer of pending) {
    if (!offline.has(offer.riderId)) continue;
    const orderId = await revokeOffer(offer.id, 'rider went offline');
    if (orderId) {
      revokedOffers += 1;
      await enqueueDispatch(orderId);
    }
  }

  const stranded = await prisma.$queryRaw<{ id: string }[]>`
    SELECT o."id" FROM "Order" o
    WHERE o."status" = ${OrderStatus.READY}::"OrderStatus"
      AND o."riderId" IS NULL
      AND o."readyAt" < clock_timestamp() - interval '3 seconds'
      AND NOT EXISTS (
        SELECT 1 FROM "RiderOffer" f WHERE f."orderId" = o."id" AND f."status" = 'PENDING')
      AND NOT EXISTS (
        SELECT 1 FROM "DispatchAttempt" a
        WHERE a."orderId" = o."id"
          AND a."createdAt" > clock_timestamp() - make_interval(secs => ${RETRY_AFTER_SECONDS}::double precision))
    ORDER BY o."readyAt" ASC LIMIT 200`;
  let requeuedOrders = 0;
  for (const { id } of stranded) {
    if (await enqueueDispatch(id)) requeuedOrders += 1;
  }

  const report = { sweptRiders, expiredOffers, revokedOffers, requeuedOrders };
  if (expiredOffers + revokedOffers + requeuedOrders + sweptRiders > 0) {
    logger.info(report, 'Maintenance run');
  }
  return report;
}
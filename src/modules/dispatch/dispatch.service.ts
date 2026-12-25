import { randomUUID } from 'node:crypto';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { OfferStatus, OrderStatus } from '../../generated/prisma/enums.js';
import { AppError } from '../../lib/errors.js';
import { prisma } from '../../lib/prisma.js';
import { findEligibleRiders } from '../riders/rider-search.service.js';
import { releaseRiderSlot } from './capacity.js';
import { offerExpiryDelayMs, scheduleOfferExpiry } from './dispatch.queue.js';

/*
 * Lock order used by every transaction that touches several rows:
 *
 *     Order  ->  RiderOffer  ->  Rider
 *
 * Taking locks in one fixed order means two transactions can never wait for
 * each other in a circle, so PostgreSQL never has to abort one as a deadlock.
 * The database is the final authority for assignment and capacity.
 */

const CANDIDATES_PER_PASS = 5;
/** How many times to search again when every candidate filled up in a race. */
const MAX_SEARCH_PASSES = 5;

export type OfferAttempt =
  | 'OFFERED'
  | 'ORDER_NOT_DISPATCHABLE'
  | 'OFFER_PENDING'
  | 'ALREADY_OFFERED'
  | 'RIDER_FULL';

interface OfferAttemptResult {
  result: OfferAttempt;
  offerId?: string;
}

class RiderFullSignal extends Error {}

/**
 * One transaction that tries to hand one order to one rider.
 *
 *  1. Lock the order row. Two workers dispatching the same order take turns.
 *  2. Re-check inside the lock that the order is still READY, unassigned and
 *     has no live offer.
 *  3. Insert the offer. Unique indexes reject a second live offer for the
 *     order and a repeat offer to the same rider in the same round.
 *  4. Reserve one capacity slot with a conditional update. If the rider is
 *     full, nothing is written: the transaction rolls back, offer included.
 */
async function tryCreateOffer(orderId: string, riderId: string): Promise<OfferAttemptResult> {
  try {
    return await prisma.$transaction(async (tx): Promise<OfferAttemptResult> => {
      const locked = await tx.$queryRaw<
        { status: OrderStatus; riderId: string | null; dispatchRound: number }[]
      >`SELECT "status", "riderId", "dispatchRound" FROM "Order" WHERE "id" = ${orderId} FOR UPDATE`;

      const order = locked[0];
      if (!order || order.status !== OrderStatus.READY || order.riderId !== null) {
        return { result: 'ORDER_NOT_DISPATCHABLE' };
      }

      const pending = await tx.riderOffer.count({
        where: { orderId, status: OfferStatus.PENDING },
      });
      if (pending > 0) return { result: 'OFFER_PENDING' };

      let round = order.dispatchRound;
      if (round === 0) {
        round = 1;
        await tx.order.update({ where: { id: orderId }, data: { dispatchRound: 1 } });
      }

      // The expiry time comes from the database clock, so the app server's clock never matters.
      const offerId = randomUUID();
      const inserted = await tx.$queryRaw<{ id: string }[]>`
        INSERT INTO "RiderOffer" ("id", "orderId", "riderId", "round", "status", "expiresAt")
        VALUES (${offerId}, ${orderId}, ${riderId}, ${round}, 'PENDING',
                clock_timestamp() + make_interval(secs => ${env.OFFER_TTL_SECONDS}::double precision))
        ON CONFLICT DO NOTHING
        RETURNING "id"`;
      if (inserted.length === 0) return { result: 'ALREADY_OFFERED' };

      const reserved = await tx.$executeRaw`
        UPDATE "Rider" SET "activeLoad" = "activeLoad" + 1
        WHERE "userId" = ${riderId} AND "activeLoad" < "capacity"`;
      if (reserved === 0) throw new RiderFullSignal();

      await tx.dispatchAttempt.create({
        data: { orderId, round, outcome: 'OFFERED', detail: `rider=${riderId}` },
      });
      return { result: 'OFFERED', offerId };
    });
  } catch (error) {
    if (error instanceof RiderFullSignal) return { result: 'RIDER_FULL' };
    throw error;
  }
}

export type DispatchOutcome =
  | { outcome: 'OFFERED'; offerId: string; riderId: string }
  | { outcome: 'OFFER_PENDING' }
  | { outcome: 'SKIPPED' }
  | { outcome: 'NO_ELIGIBLE_RIDER' };

/**
 * Finds the nearest eligible rider and offers them the order.
 * Safe to run more than once for the same order: the checks happen under the
 * order lock, so duplicate or concurrent runs do nothing extra.
 */
export async function dispatchOrder(orderId: string): Promise<DispatchOutcome> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      status: true,
      riderId: true,
      dispatchRound: true,
      restaurant: { select: { lat: true, lng: true } },
    },
  });
  if (!order || order.status !== OrderStatus.READY || order.riderId !== null) {
    return { outcome: 'SKIPPED' };
  }

  const alreadyPending = await prisma.riderOffer.count({
    where: { orderId, status: OfferStatus.PENDING },
  });
  if (alreadyPending > 0) return { outcome: 'OFFER_PENDING' };

  // Riders already tried in this round are skipped, so the order moves down the list.
  const triedThisRound =
    order.dispatchRound === 0
      ? []
      : await prisma.riderOffer.findMany({
          where: { orderId, round: order.dispatchRound },
          select: { riderId: true },
        });
  const exclude = triedThisRound.map((offer) => offer.riderId);

  // Each pass looks at the nearest eligible riders. If every one of them fills up
  // while we are trying (other orders are racing for the same riders), search again
  // with fresh capacity data instead of giving up.
  let nobodyLeft = false;
  for (let pass = 0; pass < MAX_SEARCH_PASSES; pass += 1) {
    const candidates = await findEligibleRiders({
      lat: order.restaurant.lat,
      lng: order.restaurant.lng,
      radiusKm: env.DISPATCH_RADIUS_KM,
      limit: CANDIDATES_PER_PASS,
      excludeRiderIds: exclude,
    });
    if (candidates.length === 0) {
      nobodyLeft = true;
      break;
    }

    for (const candidate of candidates) {
      const attempt = await tryCreateOffer(orderId, candidate.riderId);
      switch (attempt.result) {
        case 'OFFERED':
          await scheduleOfferExpiry(attempt.offerId as string, offerExpiryDelayMs());
          return { outcome: 'OFFERED', offerId: attempt.offerId as string, riderId: candidate.riderId };
        case 'OFFER_PENDING':
          return { outcome: 'OFFER_PENDING' };
        case 'ORDER_NOT_DISPATCHABLE':
          return { outcome: 'SKIPPED' };
        default:
          continue; // ALREADY_OFFERED or RIDER_FULL: try the next rider
      }
    }
  }

  // Nobody left to ask. If we had already asked riders this round, start a new
  // round so they can be asked again on the next retry.
  const finishedRound = nobodyLeft && exclude.length > 0;
  if (finishedRound) {
    await prisma.order.updateMany({
      where: {
        id: orderId,
        status: OrderStatus.READY,
        riderId: null,
        dispatchRound: order.dispatchRound,
      },
      data: { dispatchRound: { increment: 1 } },
    });
  }
  await prisma.dispatchAttempt.create({
    data: {
      orderId,
      round: Math.max(order.dispatchRound, 1),
      outcome: 'NO_ELIGIBLE_RIDER',
      detail: finishedRound ? 'all riders in range were asked; starting a new round' : 'no eligible riders in range',
    },
  });
  return { outcome: 'NO_ELIGIBLE_RIDER' };
}

export type ExpireResult =
  | { outcome: 'EXPIRED'; orderId: string }
  | { outcome: 'NOT_DUE'; remainingMs: number }
  | { outcome: 'NOT_PENDING' };

/**
 * Expires an offer that is pending and past its deadline, and gives the rider's
 * slot back. The slot is released only when the update really changed the
 * offer, so running this twice can never release it twice.
 */
export async function expireOffer(offerId: string): Promise<ExpireResult> {
  return prisma.$transaction(async (tx): Promise<ExpireResult> => {
    const expired = await tx.$queryRaw<{ orderId: string; riderId: string }[]>`
      UPDATE "RiderOffer"
      SET "status" = 'EXPIRED', "respondedAt" = clock_timestamp()
      WHERE "id" = ${offerId} AND "status" = 'PENDING' AND "expiresAt" <= clock_timestamp()
      RETURNING "orderId", "riderId"`;

    const row = expired[0];
    if (row) {
      await releaseRiderSlot(tx, row.riderId);
      await tx.dispatchAttempt.create({
        data: { orderId: row.orderId, round: 0, outcome: 'SKIPPED', detail: `offer expired rider=${row.riderId}` },
      });
      return { outcome: 'EXPIRED', orderId: row.orderId };
    }

    const remaining = await tx.$queryRaw<{ remainingMs: number }[]>`
      SELECT (EXTRACT(EPOCH FROM ("expiresAt" - clock_timestamp())) * 1000)::float8 AS "remainingMs"
      FROM "RiderOffer" WHERE "id" = ${offerId} AND "status" = 'PENDING'`;
    const pending = remaining[0];
    return pending
      ? { outcome: 'NOT_DUE', remainingMs: Math.max(pending.remainingMs, 0) }
      : { outcome: 'NOT_PENDING' };
  });
}

/** Withdraws a pending offer (for example when the rider went offline) and frees the slot. */
export async function revokeOffer(offerId: string, reason: string): Promise<string | null> {
  return prisma.$transaction(async (tx) => {
    const revoked = await tx.$queryRaw<{ orderId: string; riderId: string }[]>`
      UPDATE "RiderOffer"
      SET "status" = 'REVOKED', "respondedAt" = clock_timestamp()
      WHERE "id" = ${offerId} AND "status" = 'PENDING'
      RETURNING "orderId", "riderId"`;

    const row = revoked[0];
    if (!row) return null;

    await releaseRiderSlot(tx, row.riderId);
    await tx.dispatchAttempt.create({
      data: { orderId: row.orderId, round: 0, outcome: 'SKIPPED', detail: `${reason} rider=${row.riderId}` },
    });
    return row.orderId;
  });
}

export interface AcceptResult {
  offerId: string;
  orderId: string;
  alreadyAccepted: boolean;
}

/**
 * A rider accepts an offer.
 *
 * Inside one transaction: lock the order, then flip the offer from PENDING to
 * ACCEPTED only if it is still pending AND its deadline (by the database
 * clock) has not passed, then assign the order only if it is still READY and
 * unassigned. If any step fails, everything rolls back.
 */
export async function acceptOffer(riderId: string, offerId: string): Promise<AcceptResult> {
  const offer = await prisma.riderOffer.findUnique({
    where: { id: offerId },
    select: { riderId: true, orderId: true },
  });
  if (!offer) throw new AppError(404, 'OFFER_NOT_FOUND', 'Offer not found');
  if (offer.riderId !== riderId) {
    throw new AppError(403, 'FORBIDDEN', 'This offer belongs to another rider');
  }

  return prisma.$transaction(async (tx): Promise<AcceptResult> => {
    await tx.$queryRaw`SELECT "id" FROM "Order" WHERE "id" = ${offer.orderId} FOR UPDATE`;

    const accepted = await tx.$queryRaw<{ id: string }[]>`
      UPDATE "RiderOffer"
      SET "status" = 'ACCEPTED', "respondedAt" = clock_timestamp()
      WHERE "id" = ${offerId} AND "riderId" = ${riderId} AND "status" = 'PENDING'
        AND "expiresAt" > clock_timestamp()
      RETURNING "id"`;

    if (accepted.length === 0) {
      const current = await tx.riderOffer.findUnique({
        where: { id: offerId },
        select: { status: true },
      });
      if (current?.status === OfferStatus.ACCEPTED) {
        return { offerId, orderId: offer.orderId, alreadyAccepted: true };
      }
      if (current?.status === OfferStatus.REVOKED) {
        throw new AppError(409, 'OFFER_REVOKED', 'This offer was withdrawn');
      }
      throw new AppError(409, 'OFFER_EXPIRED', 'This offer has expired');
    }

    const assigned = await tx.order.updateMany({
      where: { id: offer.orderId, status: OrderStatus.READY, riderId: null },
      data: { riderId, assignedAt: new Date() },
    });
    if (assigned.count === 0) {
      throw new AppError(409, 'ORDER_NOT_AVAILABLE', 'The order is no longer available');
    }

    return { offerId, orderId: offer.orderId, alreadyAccepted: false };
  });
}

export async function listPendingOffers(riderId: string): Promise<{ offer_id: string; order_id: string }[]> {
  const rows = await prisma.$queryRaw<{ id: string; orderId: string }[]>`
    SELECT "id", "orderId" FROM "RiderOffer"
    WHERE "riderId" = ${riderId} AND "status" = 'PENDING' AND "expiresAt" > clock_timestamp()
    ORDER BY "createdAt" ASC`;
  return rows.map((row) => ({ offer_id: row.id, order_id: row.orderId }));
}

export function logDispatchFailure(orderId: string, error: unknown): void {
  logger.error({ err: error, orderId }, 'Dispatch failed');
}
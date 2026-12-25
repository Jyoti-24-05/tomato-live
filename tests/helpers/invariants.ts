import { expect } from 'vitest';
import { prisma } from '../../src/lib/prisma.js';

export interface InvariantReport {
  overloadedRiders: string[];
  loadMismatches: { riderId: string; activeLoad: number; expected: number }[];
  ordersWithManyLiveOffers: string[];
  offersNotMatchingOrderRider: string[];
  ridersOverCapacityByOrders: string[];
}

/**
 * Checks the promises dispatch must never break. Every list should be empty.
 *  - no rider carries more than their capacity
 *  - a rider's activeLoad equals their live offers plus unfinished accepted orders
 *  - no order has two live offers, or two accepted offers
 *  - an accepted offer's rider is the order's rider
 *  - no rider has more unfinished assigned orders than their capacity
 */
export async function checkInvariants(): Promise<InvariantReport> {
  const overloaded = await prisma.$queryRaw<{ userId: string }[]>`
    SELECT "userId" FROM "Rider" WHERE "activeLoad" > "capacity" OR "activeLoad" < 0`;

  const loads = await prisma.$queryRaw<{ userId: string; activeLoad: number; expected: bigint }[]>`
    SELECT r."userId", r."activeLoad",
      (SELECT count(*) FROM "RiderOffer" f JOIN "Order" o ON o."id" = f."orderId"
        WHERE f."riderId" = r."userId"
          AND (f."status" = 'PENDING'
               OR (f."status" = 'ACCEPTED' AND o."status" NOT IN ('DELIVERED', 'CANCELLED')))) AS expected
    FROM "Rider" r`;

  const many = await prisma.$queryRaw<{ orderId: string }[]>`
    SELECT "orderId" FROM "RiderOffer" WHERE "status" IN ('PENDING', 'ACCEPTED')
    GROUP BY "orderId", "status" HAVING count(*) > 1`;

  const mismatched = await prisma.$queryRaw<{ id: string }[]>`
    SELECT f."id" FROM "RiderOffer" f JOIN "Order" o ON o."id" = f."orderId"
    WHERE f."status" = 'ACCEPTED' AND o."riderId" IS DISTINCT FROM f."riderId"
      AND o."status" NOT IN ('CANCELLED')`;

  const overCapacity = await prisma.$queryRaw<{ riderId: string }[]>`
    SELECT o."riderId" FROM "Order" o JOIN "Rider" r ON r."userId" = o."riderId"
    WHERE o."status" IN ('READY', 'PICKED_UP')
    GROUP BY o."riderId", r."capacity" HAVING count(*) > r."capacity"`;

  return {
    overloadedRiders: overloaded.map((r) => r.userId),
    loadMismatches: loads
      .filter((r) => Number(r.expected) !== r.activeLoad)
      .map((r) => ({ riderId: r.userId, activeLoad: r.activeLoad, expected: Number(r.expected) })),
    ordersWithManyLiveOffers: many.map((r) => r.orderId),
    offersNotMatchingOrderRider: mismatched.map((r) => r.id),
    ridersOverCapacityByOrders: overCapacity.map((r) => r.riderId),
  };
}

export function expectNoViolations(report: InvariantReport): void {
  expect(report).toEqual({
    overloadedRiders: [],
    loadMismatches: [],
    ordersWithManyLiveOffers: [],
    offersNotMatchingOrderRider: [],
    ridersOverCapacityByOrders: [],
  });
}
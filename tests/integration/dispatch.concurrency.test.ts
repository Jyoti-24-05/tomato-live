import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../src/lib/prisma.js';
import { redis } from '../../src/lib/redis.js';
import { closeDispatchQueue } from '../../src/modules/dispatch/dispatch.queue.js';
import { acceptOffer, dispatchOrder, expireOffer } from '../../src/modules/dispatch/dispatch.service.js';
import { changeOrderStatus } from '../../src/modules/orders/order.service.js';
import { recordLocation } from '../../src/modules/riders/rider-location.service.js';
import { createActor, createOrderRow, makeOfferOverdue, type Actor } from '../helpers/factory.js';
import { resetDb } from '../helpers/db.js';
import { checkInvariants, expectNoViolations } from '../helpers/invariants.js';
import { resetRedis } from '../helpers/redis.js';

const CENTER = { lat: 23.36, lng: 85.33 };

/** Small seeded random generator, so a failing run can be repeated exactly. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

let customer: Actor;
let restaurants: Actor[];

async function makeRiders(count: number, capacity: number, random: () => number): Promise<Actor[]> {
  const riders: Actor[] = [];
  for (let i = 0; i < count; i += 1) {
    const rider = await createActor('RIDER', { capacity });
    // Spread within about 3 km of the centre (the dispatch radius is 5 km).
    const lat = CENTER.lat + (random() - 0.5) * 0.054;
    const lng = CENTER.lng + (random() - 0.5) * 0.054;
    await recordLocation(rider.id, lat, lng);
    riders.push(rider);
  }
  return riders;
}

async function makeOrders(count: number, random: () => number) {
  return Promise.all(
    Array.from({ length: count }, () =>
      createOrderRow({
        customerId: customer.id,
        restaurantId: (restaurants[Math.floor(random() * restaurants.length)] as Actor).id,
      }),
    ),
  );
}

const pendingOffers = () =>
  prisma.riderOffer.findMany({ where: { status: 'PENDING' }, select: { id: true, riderId: true } });
const unassignedReady = () =>
  prisma.order.findMany({ where: { status: 'READY', riderId: null }, select: { id: true } });

beforeEach(async () => {
  await resetRedis();
  await resetDb();
  customer = await createActor('CUSTOMER');
  restaurants = await Promise.all(
    [0, 1, 2].map((i) =>
      createActor('RESTAURANT', { lat: CENTER.lat + (i - 1) * 0.004, lng: CENTER.lng + (1 - i) * 0.004 }),
    ),
  );
});

afterAll(async () => {
  await resetRedis();
  await resetDb();
  await closeDispatchQueue();
  await prisma.$disconnect();
  await redis.quit();
});

describe('dispatch under random races', () => {
  it('never breaks an invariant while offers are accepted, expired and raced', async () => {
    const random = seededRandom(20261224);
    const riders = await makeRiders(20, 2, random);
    await makeOrders(60, random);

    for (let round = 1; round <= 8; round += 1) {
      const waiting = await unassignedReady();
      // Every waiting order is dispatched twice at the same moment.
      await Promise.all([...waiting, ...waiting].map((o) => dispatchOrder(o.id)));
      expectNoViolations(await checkInvariants());

      const offers = await pendingOffers();
      const acceptEverything = round >= 5; // the last rounds settle everything
      await Promise.all(
        offers.map(async (offer) => {
          const roll = random();
          if (acceptEverything || roll < 0.6) {
            await acceptOffer(offer.riderId, offer.id).catch(() => undefined);
          } else if (roll < 0.85) {
            await makeOfferOverdue(offer.id);
            await expireOffer(offer.id);
          } else {
            // Accept and expiry racing: whichever wins, the books must still balance.
            await makeOfferOverdue(offer.id);
            await Promise.all([
              acceptOffer(offer.riderId, offer.id).catch(() => undefined),
              expireOffer(offer.id),
            ]);
          }
        }),
      );
      expectNoViolations(await checkInvariants());
    }

    const assigned = await prisma.order.count({ where: { riderId: { not: null } } });
    expect(assigned).toBe(40); // 20 riders x capacity 2, with 60 orders waiting
    const loads = await prisma.rider.findMany({ where: { userId: { in: riders.map((r) => r.id) } } });
    expect(loads.every((r) => r.activeLoad === 2)).toBe(true);
  }, 120_000);
});

describe('100 riders and 300 orders', () => {
  it('assigns every order once, within capacity, with no double assignment', async () => {
    const random = seededRandom(300100);
    const riders = await makeRiders(100, 2, random);
    await makeOrders(300, random);
    const riderIds = new Set(riders.map((r) => r.id));

    const latencies: number[] = [];
    const started = Date.now();
    let delivered = 0;

    for (let wave = 1; wave <= 6 && delivered < 300; wave += 1) {
      // Dispatch everything that is waiting, each order twice at the same moment.
      // A rider accepts as soon as the offer arrives, as a real rider app would.
      for (let pass = 0; pass < 3; pass += 1) {
        const waiting = await unassignedReady();
        if (waiting.length === 0) break;
        const assignedBefore = await prisma.order.count({ where: { riderId: { not: null } } });
        await Promise.all(
          [...waiting, ...waiting].map(async (order) => {
            const t0 = Date.now();
            const result = await dispatchOrder(order.id);
            if (result.outcome === 'OFFERED') {
              latencies.push(Date.now() - t0);
              await acceptOffer(result.riderId, result.offerId);
            }
          }),
        );
        expectNoViolations(await checkInvariants());
        const assignedAfter = await prisma.order.count({ where: { riderId: { not: null } } });
        if (assignedAfter === assignedBefore) break; // nothing more can be placed until riders free up
      }

      // At the busiest moment, nobody carries more than their capacity.
      const busiest = await prisma.$queryRaw<{ n: bigint }[]>`
        SELECT count(*) AS n FROM "Order" WHERE "riderId" IS NOT NULL AND "status" = 'READY' GROUP BY "riderId" ORDER BY n DESC LIMIT 1`;
      expect(Number(busiest[0]?.n ?? 0)).toBeLessThanOrEqual(2);

      // Riders pick up and deliver, which frees their capacity for the next wave.
      const carrying = await prisma.order.findMany({
        where: { status: 'READY', riderId: { not: null } },
        select: { id: true, riderId: true },
      });
      await Promise.all(
        carrying.map(async (order) => {
          const user = { id: order.riderId as string, role: 'RIDER' as const };
          await changeOrderStatus(user, order.id, 'PICKED_UP');
          await changeOrderStatus(user, order.id, 'DELIVERED');
        }),
      );
      delivered = await prisma.order.count({ where: { status: 'DELIVERED' } });
      expectNoViolations(await checkInvariants());
    }

    const seconds = (Date.now() - started) / 1000;
    latencies.sort((a, b) => a - b);
    const pct = (p: number) => latencies[Math.min(latencies.length - 1, Math.floor(latencies.length * p))] ?? 0;
    console.log(
      `300 orders / 100 riders: ${seconds.toFixed(1)} s total; dispatch latency ms p50=${pct(0.5)} p95=${pct(0.95)} max=${pct(1)}`,
    );

    expect(delivered).toBe(300);
    const stillOwned = await prisma.order.findMany({ where: { riderId: { not: null } }, select: { riderId: true } });
    expect(stillOwned.every((o) => riderIds.has(o.riderId as string))).toBe(true);
    // Every order has exactly one accepted offer, and no rider has any slot left reserved.
    expect(await prisma.riderOffer.count({ where: { status: 'ACCEPTED' } })).toBe(300);
    expect(await prisma.rider.count({ where: { activeLoad: { not: 0 } } })).toBe(0);
    expect(seconds).toBeLessThan(120);
  }, 240_000);
});
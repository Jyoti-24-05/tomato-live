import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../src/lib/prisma.js';
import { redis } from '../../src/lib/redis.js';
import { runMaintenance } from '../../src/modules/dispatch/dispatch.maintenance.js';
import { closeDispatchQueue, getDispatchQueue } from '../../src/modules/dispatch/dispatch.queue.js';
import { dispatchOrder } from '../../src/modules/dispatch/dispatch.service.js';
import { GEO_KEY, LAST_SEEN_KEY, recordLocation } from '../../src/modules/riders/rider-location.service.js';
import { createActor, createOrderRow, makeOfferOverdue, type Actor } from '../helpers/factory.js';
import { resetDb } from '../helpers/db.js';
import { resetRedis } from '../helpers/redis.js';

const CENTER = { lat: 23.36, lng: 85.33 };

let customer: Actor;
let restaurant: Actor;

const dispatchJobs = async () =>
  (await getDispatchQueue().getJobs(['waiting', 'delayed', 'active'])).filter((j) => j.name === 'dispatch-order');
const load = async (rider: Actor) =>
  (await prisma.rider.findUniqueOrThrow({ where: { userId: rider.id } })).activeLoad;

async function riderAt(km: number): Promise<Actor> {
  const rider = await createActor('RIDER');
  await recordLocation(rider.id, CENTER.lat + km * 0.009, CENTER.lng);
  return rider;
}

beforeEach(async () => {
  await resetRedis();
  await resetDb();
  customer = await createActor('CUSTOMER');
  restaurant = await createActor('RESTAURANT', CENTER);
});

afterAll(async () => {
  await resetRedis();
  await resetDb();
  await closeDispatchQueue();
  await prisma.$disconnect();
  await redis.quit();
});

describe('runMaintenance', () => {
  it('expires overdue offers, frees the slot and queues the next dispatch', async () => {
    const rider = await riderAt(1);
    const order = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id });
    const offered = await dispatchOrder(order.id);
    if (offered.outcome !== 'OFFERED') throw new Error('expected an offer');
    await makeOfferOverdue(offered.offerId);

    const report = await runMaintenance();

    expect(report.expiredOffers).toBe(1);
    expect(await load(rider)).toBe(0);
    expect((await prisma.riderOffer.findUniqueOrThrow({ where: { id: offered.offerId } })).status).toBe('EXPIRED');
    expect((await dispatchJobs()).map((j) => j.data.orderId)).toContain(order.id);
  });

  it('leaves offers alone while they are still valid and the rider is online', async () => {
    const rider = await riderAt(1);
    const order = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id });
    await dispatchOrder(order.id);

    const report = await runMaintenance();

    expect(report).toMatchObject({ expiredOffers: 0, revokedOffers: 0 });
    expect(await load(rider)).toBe(1);
    expect(await prisma.riderOffer.count({ where: { status: 'PENDING' } })).toBe(1);
  });

  it('withdraws offers held by a rider who went offline (scenario F)', async () => {
    const rider = await riderAt(1);
    const order = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id });
    const offered = await dispatchOrder(order.id);
    if (offered.outcome !== 'OFFERED') throw new Error('expected an offer');

    // The rider stops pinging: their last ping is now 2 minutes old.
    await redis.zadd(LAST_SEEN_KEY, Date.now() - 120_000, rider.id);
    const report = await runMaintenance();

    expect(report.revokedOffers).toBe(1);
    expect((await prisma.riderOffer.findUniqueOrThrow({ where: { id: offered.offerId } })).status).toBe('REVOKED');
    expect(await load(rider)).toBe(0);
    expect((await dispatchJobs()).map((j) => j.data.orderId)).toContain(order.id);
  });

  it('removes silent riders from Redis', async () => {
    await recordLocation('silent', CENTER.lat, CENTER.lng, Date.now() - 120_000);
    await recordLocation('active', CENTER.lat, CENTER.lng, Date.now());

    const report = await runMaintenance();

    expect(report.sweptRiders).toBe(1);
    expect(await redis.zrange(GEO_KEY, 0, -1)).toEqual(['active']);
  });

  it('re-queues READY orders that nobody is working on, and only those', async () => {
    const stranded = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id });
    const justReady = await createOrderRow({
      customerId: customer.id,
      restaurantId: restaurant.id,
      readyAgoMs: 500,
    });
    const hasOffer = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id });
    const recentlyTried = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id });
    const assigned = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id });
    const rider = await riderAt(1);

    await dispatchOrder(hasOffer.id); // pending offer
    await prisma.dispatchAttempt.create({
      data: { orderId: recentlyTried.id, round: 1, outcome: 'NO_ELIGIBLE_RIDER' },
    });
    await prisma.order.update({ where: { id: assigned.id }, data: { riderId: rider.id } });

    const report = await runMaintenance();
    const queued = (await dispatchJobs()).map((j) => j.data.orderId);

    expect(report.requeuedOrders).toBe(1);
    expect(queued).toEqual([stranded.id]);
    expect(queued).not.toContain(justReady.id);
  });

  it('is safe to run several times at once', async () => {
    const rider = await riderAt(1);
    const order = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id });
    const offered = await dispatchOrder(order.id);
    if (offered.outcome !== 'OFFERED') throw new Error('expected an offer');
    await makeOfferOverdue(offered.offerId);

    const reports = await Promise.all([1, 2, 3, 4].map(() => runMaintenance()));

    expect(reports.reduce((sum, r) => sum + r.expiredOffers, 0)).toBe(1);
    expect(await load(rider)).toBe(0);
  });
});
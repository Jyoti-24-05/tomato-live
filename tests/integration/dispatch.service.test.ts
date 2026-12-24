import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../src/lib/prisma.js';
import { redis } from '../../src/lib/redis.js';
import { closeDispatchQueue } from '../../src/modules/dispatch/dispatch.queue.js';
import { dispatchOrder, expireOffer } from '../../src/modules/dispatch/dispatch.service.js';
import { recordLocation } from '../../src/modules/riders/rider-location.service.js';
import { createActor, createOrderRow, makeOfferOverdue, type Actor } from '../helpers/factory.js';
import { resetDb } from '../helpers/db.js';
import { resetRedis } from '../helpers/redis.js';

const CENTER = { lat: 23.36, lng: 85.33 };
const northKm = (km: number) => CENTER.lat + km * 0.009;

let customer: Actor;
let restaurant: Actor;

async function riderAt(km: number, capacity = 2): Promise<Actor> {
  const rider = await createActor('RIDER', { capacity });
  await recordLocation(rider.id, northKm(km), CENTER.lng);
  return rider;
}

const newOrder = () => createOrderRow({ customerId: customer.id, restaurantId: restaurant.id });
const load = async (rider: Actor) =>
  (await prisma.rider.findUniqueOrThrow({ where: { userId: rider.id } })).activeLoad;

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

describe('dispatchOrder', () => {
  it('offers the order to the nearest eligible rider and reserves one slot', async () => {
    const far = await riderAt(3);
    const near = await riderAt(1);
    const order = await newOrder();

    const result = await dispatchOrder(order.id);

    expect(result).toMatchObject({ outcome: 'OFFERED', riderId: near.id });
    const offer = await prisma.riderOffer.findFirstOrThrow({ where: { orderId: order.id } });
    expect(offer).toMatchObject({ riderId: near.id, status: 'PENDING', round: 1 });
    const seconds = (offer.expiresAt.getTime() - Date.now()) / 1000;
    expect(seconds).toBeGreaterThan(28);
    expect(seconds).toBeLessThanOrEqual(30.5);
    expect(await load(near)).toBe(1);
    expect(await load(far)).toBe(0);
    expect(await prisma.dispatchAttempt.count({ where: { orderId: order.id, outcome: 'OFFERED' } })).toBe(1);
  });

  it('does nothing when there are no riders, and records why', async () => {
    const order = await newOrder();

    expect(await dispatchOrder(order.id)).toEqual({ outcome: 'NO_ELIGIBLE_RIDER' });
    expect(await prisma.riderOffer.count()).toBe(0);
    expect(await prisma.dispatchAttempt.count({ where: { outcome: 'NO_ELIGIBLE_RIDER' } })).toBe(1);
  });

  it('skips a rider with no free capacity', async () => {
    const full = await riderAt(0.5, 1);
    const next = await riderAt(2);
    await prisma.rider.update({ where: { userId: full.id }, data: { activeLoad: 1 } });
    const order = await newOrder();

    expect(await dispatchOrder(order.id)).toMatchObject({ outcome: 'OFFERED', riderId: next.id });
  });

  it('ignores riders outside the radius and offline riders', async () => {
    await riderAt(20);
    const silent = await createActor('RIDER');
    await recordLocation(silent.id, northKm(1), CENTER.lng, Date.now() - 120_000);
    const order = await newOrder();

    expect((await dispatchOrder(order.id)).outcome).toBe('NO_ELIGIBLE_RIDER');
  });

  it('skips orders that are not READY or already assigned', async () => {
    await riderAt(1);
    const placed = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'PLACED' });
    const cancelled = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'CANCELLED' });

    expect((await dispatchOrder(placed.id)).outcome).toBe('SKIPPED');
    expect((await dispatchOrder(cancelled.id)).outcome).toBe('SKIPPED');
    expect((await dispatchOrder('00000000-0000-4000-8000-000000000000')).outcome).toBe('SKIPPED');
    expect(await prisma.riderOffer.count()).toBe(0);
  });

  it('does not create a second offer while one is pending', async () => {
    await riderAt(1);
    await riderAt(2);
    const order = await newOrder();

    await dispatchOrder(order.id);
    expect(await dispatchOrder(order.id)).toEqual({ outcome: 'OFFER_PENDING' });
    expect(await prisma.riderOffer.count({ where: { orderId: order.id } })).toBe(1);
  });

  it('creates exactly one offer when the same order is dispatched in parallel (scenarios A and E)', async () => {
    const riders = await Promise.all([riderAt(1), riderAt(2), riderAt(3), riderAt(4)]);
    const order = await newOrder();

    const results = await Promise.all(Array.from({ length: 12 }, () => dispatchOrder(order.id)));

    expect(results.filter((r) => r.outcome === 'OFFERED')).toHaveLength(1);
    expect(await prisma.riderOffer.count({ where: { orderId: order.id } })).toBe(1);
    const loads = await Promise.all(riders.map(load));
    expect(loads.reduce((a, b) => a + b, 0)).toBe(1);
  });

  it('gives a single remaining slot to only one of many orders (scenario B)', async () => {
    const rider = await riderAt(1, 1);
    const orders = await Promise.all(Array.from({ length: 6 }, newOrder));

    const results = await Promise.all(orders.map((o) => dispatchOrder(o.id)));

    expect(results.filter((r) => r.outcome === 'OFFERED')).toHaveLength(1);
    expect(await prisma.riderOffer.count({ where: { status: 'PENDING' } })).toBe(1);
    expect(await load(rider)).toBe(1);
  });

  it('never gives a rider more offers than their capacity', async () => {
    const rider = await riderAt(1, 2);
    const orders = await Promise.all(Array.from({ length: 8 }, newOrder));

    await Promise.all([...orders, ...orders].map((o) => dispatchOrder(o.id)));

    expect(await prisma.riderOffer.count({ where: { riderId: rider.id, status: 'PENDING' } })).toBe(2);
    expect(await load(rider)).toBe(2);
  });
});

describe('expireOffer and moving to the next rider', () => {
  it('expires an overdue offer, frees the slot and offers the next rider', async () => {
    const first = await riderAt(1);
    const second = await riderAt(2);
    const order = await newOrder();
    const offered = await dispatchOrder(order.id);
    if (offered.outcome !== 'OFFERED') throw new Error('expected an offer');

    await makeOfferOverdue(offered.offerId);
    const expired = await expireOffer(offered.offerId);

    expect(expired).toEqual({ outcome: 'EXPIRED', orderId: order.id });
    expect(await load(first)).toBe(0);
    expect((await prisma.riderOffer.findUniqueOrThrow({ where: { id: offered.offerId } })).status).toBe('EXPIRED');

    const next = await dispatchOrder(order.id);
    expect(next).toMatchObject({ outcome: 'OFFERED', riderId: second.id });
  });

  it('does not expire an offer that is not yet due, and reports the time left', async () => {
    await riderAt(1);
    const order = await newOrder();
    const offered = await dispatchOrder(order.id);
    if (offered.outcome !== 'OFFERED') throw new Error('expected an offer');

    const result = await expireOffer(offered.offerId);

    expect(result.outcome).toBe('NOT_DUE');
    if (result.outcome === 'NOT_DUE') expect(result.remainingMs).toBeGreaterThan(25_000);
    expect((await prisma.riderOffer.findUniqueOrThrow({ where: { id: offered.offerId } })).status).toBe('PENDING');
  });

  it('releases the slot only once when expiry runs twice or in parallel (scenario E)', async () => {
    const rider = await riderAt(1);
    const order = await newOrder();
    const other = await newOrder();
    const offered = await dispatchOrder(order.id);
    await dispatchOrder(other.id); // second slot, must survive
    if (offered.outcome !== 'OFFERED') throw new Error('expected an offer');
    await makeOfferOverdue(offered.offerId);

    const results = await Promise.all([1, 2, 3, 4].map(() => expireOffer(offered.offerId)));

    expect(results.filter((r) => r.outcome === 'EXPIRED')).toHaveLength(1);
    expect(await load(rider)).toBe(1);
  });

  it('starts a new round once every rider in range has been asked', async () => {
    const only = await riderAt(1);
    const order = await newOrder();

    const first = await dispatchOrder(order.id);
    if (first.outcome !== 'OFFERED') throw new Error('expected an offer');
    await makeOfferOverdue(first.offerId);
    await expireOffer(first.offerId);

    // Everyone in range was already asked this round: nothing to offer, round advances.
    expect((await dispatchOrder(order.id)).outcome).toBe('NO_ELIGIBLE_RIDER');
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).dispatchRound).toBe(2);

    // The same rider can now be asked again.
    expect(await dispatchOrder(order.id)).toMatchObject({ outcome: 'OFFERED', riderId: only.id });
    expect(await prisma.riderOffer.count({ where: { orderId: order.id, round: 2 } })).toBe(1);
  });
});
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';
import { redis } from '../../src/lib/redis.js';
import { closeDispatchQueue, getDispatchQueue } from '../../src/modules/dispatch/dispatch.queue.js';
import { dispatchOrder, expireOffer } from '../../src/modules/dispatch/dispatch.service.js';
import { recordLocation } from '../../src/modules/riders/rider-location.service.js';
import { bearer, createActor, createOrderRow, makeOfferOverdue, type Actor } from '../helpers/factory.js';
import { resetDb } from '../helpers/db.js';
import { resetRedis } from '../helpers/redis.js';

const app = createApp();
const CENTER = { lat: 23.36, lng: 85.33 };

let customer: Actor;
let restaurant: Actor;
let rider: Actor;
let otherRider: Actor;
let admin: Actor;

beforeEach(async () => {
  await resetRedis();
  await resetDb();
  customer = await createActor('CUSTOMER');
  restaurant = await createActor('RESTAURANT', CENTER);
  rider = await createActor('RIDER');
  otherRider = await createActor('RIDER');
  admin = await createActor('ADMIN');
  await recordLocation(rider.id, CENTER.lat + 0.009, CENTER.lng);
  await recordLocation(otherRider.id, CENTER.lat + 0.018, CENTER.lng);
});

afterAll(async () => {
  await resetRedis();
  await resetDb();
  await closeDispatchQueue();
  await prisma.$disconnect();
  await redis.quit();
});

/** A READY order with a pending offer to `rider`. */
async function offeredOrder() {
  const order = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id });
  const result = await dispatchOrder(order.id);
  if (result.outcome !== 'OFFERED') throw new Error('expected an offer');
  return { order, offerId: result.offerId };
}

const accept = (actor: Actor, riderId: string, offerId: string) =>
  request(app)
    .post(`/api/riders/${riderId}/offers/${offerId}/accept`)
    .set(...bearer(actor));

const offersOf = (actor: Actor, riderId: string) =>
  request(app).get(`/api/riders/${riderId}/offers`).set(...bearer(actor));

describe('READY queues dispatch instead of running it', () => {
  it('returns immediately with a queued job and no offer yet', async () => {
    const order = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'ACCEPTED' });

    const res = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set(...bearer(restaurant))
      .send({ status: 'READY' });

    expect(res.status).toBe(200);
    expect(await prisma.riderOffer.count()).toBe(0); // nothing dispatched inside the request
    const jobs = await getDispatchQueue().getJobs(['waiting', 'delayed', 'active']);
    expect(jobs.map((j) => [j.name, j.data])).toContainEqual(['dispatch-order', { orderId: order.id }]);
  });
});

describe('GET /api/riders/:id/offers', () => {
  it('lists pending offers in the contract shape', async () => {
    const { order, offerId } = await offeredOrder();

    const res = await offersOf(rider, rider.id);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ offers: [{ offer_id: offerId, order_id: order.id }] });
  });

  it('is empty for other riders, and hides expired offers', async () => {
    const { offerId } = await offeredOrder();

    expect((await offersOf(otherRider, otherRider.id)).body).toEqual({ offers: [] });

    await makeOfferOverdue(offerId);
    expect((await offersOf(rider, rider.id)).body).toEqual({ offers: [] });
  });

  it('is private to the rider and admins', async () => {
    expect((await offersOf(otherRider, rider.id)).status).toBe(403);
    expect((await offersOf(customer, rider.id)).status).toBe(403);
    expect((await offersOf(admin, rider.id)).status).toBe(200);
  });
});

describe('POST /api/riders/:id/offers/:offerId/accept', () => {
  it('assigns the order to the rider', async () => {
    const { order, offerId } = await offeredOrder();

    const res = await accept(rider, rider.id, offerId);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ offer_id: offerId, order_id: order.id, status: 'ACCEPTED' });
    const after = await prisma.order.findUniqueOrThrow({ where: { id: order.id } });
    expect(after.riderId).toBe(rider.id);
    expect(after.assignedAt).not.toBeNull();
    expect(after.status).toBe('READY');
    expect((await offersOf(rider, rider.id)).body.offers).toHaveLength(0);

    const track = await request(app).get(`/api/orders/${order.id}`).set(...bearer(customer));
    expect(track.body.rider_id).toBe(rider.id);
  });

  it('is safe to repeat and keeps the slot reserved', async () => {
    const { offerId } = await offeredOrder();

    const results = await Promise.all(Array.from({ length: 5 }, () => accept(rider, rider.id, offerId)));

    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => r.body.already_accepted === false)).toHaveLength(1);
    expect((await prisma.rider.findUniqueOrThrow({ where: { userId: rider.id } })).activeLoad).toBe(1);
  });

  it('rejects acceptance after the 30 seconds are over (scenario C)', async () => {
    const { order, offerId } = await offeredOrder();
    await makeOfferOverdue(offerId);

    const res = await accept(rider, rider.id, offerId);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('OFFER_EXPIRED');
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).riderId).toBeNull();
  });

  it('rejects a late acceptance even after the expiry job has run', async () => {
    const { offerId } = await offeredOrder();
    await makeOfferOverdue(offerId);
    await expireOffer(offerId);

    const res = await accept(rider, rider.id, offerId);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('OFFER_EXPIRED');
    expect((await prisma.rider.findUniqueOrThrow({ where: { userId: rider.id } })).activeLoad).toBe(0);
  });

  it("will not let a rider accept someone else's offer", async () => {
    const { offerId } = await offeredOrder();

    expect((await accept(otherRider, otherRider.id, offerId)).status).toBe(403);
    expect((await accept(otherRider, rider.id, offerId)).status).toBe(403);
    expect((await accept(customer, rider.id, offerId)).status).toBe(403);
  });

  it('returns 404 for an unknown offer and 400 for a malformed id', async () => {
    expect((await accept(rider, rider.id, '3f2b9c1e-8d4a-4b6e-9f0a-1c2d3e4f5a6b')).status).toBe(404);
    expect((await accept(rider, rider.id, 'nope')).status).toBe(400);
  });

  it('cannot accept an offer for a cancelled order', async () => {
    const { order, offerId } = await offeredOrder();
    await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set(...bearer(admin))
      .send({ status: 'CANCELLED' });

    const res = await accept(rider, rider.id, offerId);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('OFFER_REVOKED');
    expect((await prisma.rider.findUniqueOrThrow({ where: { userId: rider.id } })).activeLoad).toBe(0);
  });

  it('lets exactly one outcome win when accept races with expiry', async () => {
    const { offerId } = await offeredOrder();
    await makeOfferOverdue(offerId);

    const [acceptResult, expireResult] = await Promise.all([
      accept(rider, rider.id, offerId),
      expireOffer(offerId),
    ]);

    // The deadline has passed, so acceptance must lose.
    expect(acceptResult.status).toBe(409);
    expect(expireResult.outcome).toBe('EXPIRED');
  });

  it('completes the delivery flow and frees capacity', async () => {
    const { order, offerId } = await offeredOrder();
    await accept(rider, rider.id, offerId);

    const pickup = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set(...bearer(rider))
      .send({ status: 'PICKED_UP' });
    const delivered = await request(app)
      .post(`/api/orders/${order.id}/status`)
      .set(...bearer(rider))
      .send({ status: 'DELIVERED' });

    expect(pickup.status).toBe(200);
    expect(delivered.body.status).toBe('DELIVERED');
    expect((await prisma.rider.findUniqueOrThrow({ where: { userId: rider.id } })).activeLoad).toBe(0);
  });
});
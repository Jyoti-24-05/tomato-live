import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';
import { redis } from '../../src/lib/redis.js';
import { scheduleOfferExpiry } from '../../src/modules/dispatch/dispatch.queue.js';
import { startDispatchWorker, type DispatchWorkerHandle } from '../../src/modules/dispatch/dispatch.worker.js';
import { signWebhook } from '../../src/modules/payments/webhook-signature.js';
import { GEO_KEY, LAST_SEEN_KEY, recordLocation } from '../../src/modules/riders/rider-location.service.js';
import { bearer, createActor, makeOfferOverdue, type Actor } from '../helpers/factory.js';
import { resetDb } from '../helpers/db.js';
import { resetRedis } from '../helpers/redis.js';
import { waitFor } from '../helpers/wait.js';

/*
 * These tests run a REAL BullMQ worker against real Redis and PostgreSQL.
 * Orders go through the public HTTP API, and nothing calls dispatch directly.
 */

const app = createApp();
const CENTER = { lat: 23.36, lng: 85.33 };
const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

let worker: DispatchWorkerHandle;
let customer: Actor;
let restaurant: Actor;
let riderNear: Actor;
let riderFar: Actor;

beforeAll(async () => {
  await resetRedis();
  worker = await startDispatchWorker({ maintenanceIntervalMs: 300 });
});

afterAll(async () => {
  await worker.close();
  await resetRedis();
  await resetDb();
  await prisma.$disconnect();
  await redis.quit();
});

beforeEach(async () => {
  await resetDb();
  await redis.del(GEO_KEY, LAST_SEEN_KEY);
  customer = await createActor('CUSTOMER');
  restaurant = await createActor('RESTAURANT', CENTER);
  riderNear = await createActor('RIDER');
  riderFar = await createActor('RIDER');
});

/** Place, pay for and mark READY one order, entirely through the HTTP API. */
async function readyOrderViaApi(): Promise<string> {
  const created = await request(app)
    .post('/api/orders')
    .set(...bearer(customer))
    .set('Idempotency-Key', `worker-${Math.random()}`)
    .send({ restaurant_id: restaurant.id, items: [{ name: 'Dosa', quantity: 1, price: 80 }] });
  const orderId = created.body.id as string;

  const raw = JSON.stringify({
    id: `evt_${Math.random()}`,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount: 80 },
  });
  const paid = await request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', signWebhook(WEBHOOK_SECRET, raw))
    .send(raw);
  expect(paid.body.outcome).toBe('ACCEPTED');

  const ready = await request(app)
    .post(`/api/orders/${orderId}/status`)
    .set(...bearer(restaurant))
    .send({ status: 'READY' });
  expect(ready.status).toBe(200);
  return orderId;
}

const offerFor = (rider: Actor) => async () => {
  const res = await request(app).get(`/api/riders/${rider.id}/offers`).set(...bearer(rider));
  return (res.body.offers as { offer_id: string; order_id: string }[])[0] ?? null;
};

describe('live dispatch worker', () => {
  it('offers a READY order to the nearest rider within seconds, then delivers it', async () => {
    await recordLocation(riderNear.id, CENTER.lat + 0.009, CENTER.lng);
    await recordLocation(riderFar.id, CENTER.lat + 0.027, CENTER.lng);

    const orderId = await readyOrderViaApi();
    const offer = await waitFor(offerFor(riderNear), 5_000);

    expect(offer.order_id).toBe(orderId);
    expect(await offerFor(riderFar)()).toBeNull();

    const accepted = await request(app)
      .post(`/api/riders/${riderNear.id}/offers/${offer.offer_id}/accept`)
      .set(...bearer(riderNear));
    expect(accepted.status).toBe(200);

    for (const status of ['PICKED_UP', 'DELIVERED']) {
      const res = await request(app)
        .post(`/api/orders/${orderId}/status`)
        .set(...bearer(riderNear))
        .send({ status });
      expect(res.status).toBe(200);
    }
    expect((await prisma.rider.findUniqueOrThrow({ where: { userId: riderNear.id } })).activeLoad).toBe(0);
  }, 30_000);

  it('moves to the next rider when the first one does not accept', async () => {
    await recordLocation(riderNear.id, CENTER.lat + 0.009, CENTER.lng);
    await recordLocation(riderFar.id, CENTER.lat + 0.027, CENTER.lng);

    const orderId = await readyOrderViaApi();
    const first = await waitFor(offerFor(riderNear), 5_000);

    // Thirty seconds pass without an answer: the maintenance sweep notices and moves on.
    await makeOfferOverdue(first.offer_id);
    const second = await waitFor(offerFor(riderFar), 5_000);

    expect(second.order_id).toBe(orderId);
    expect(await offerFor(riderNear)()).toBeNull();
    expect((await prisma.rider.findUniqueOrThrow({ where: { userId: riderNear.id } })).activeLoad).toBe(0);
    expect((await prisma.riderOffer.findUniqueOrThrow({ where: { id: first.offer_id } })).status).toBe('EXPIRED');
  }, 30_000);

  it('expires an offer through the delayed queue job as well', async () => {
    await recordLocation(riderNear.id, CENTER.lat + 0.009, CENTER.lng);
    await recordLocation(riderFar.id, CENTER.lat + 0.027, CENTER.lng);

    await readyOrderViaApi();
    const first = await waitFor(offerFor(riderNear), 5_000);

    // Shorten the deadline to about a second and schedule the expiry job for then.
    await prisma.$executeRaw`UPDATE "RiderOffer" SET "expiresAt" = clock_timestamp() + interval '1 second' WHERE "id" = ${first.offer_id}`;
    await scheduleOfferExpiry(first.offer_id, 1_200);

    const second = await waitFor(offerFor(riderFar), 8_000);
    expect(second.order_id).toBe(first.order_id);
  }, 30_000);

  it('picks up a waiting order as soon as a rider shows up', async () => {
    const orderId = await readyOrderViaApi(); // no riders anywhere yet

    await new Promise((resolve) => setTimeout(resolve, 800));
    expect(await offerFor(riderNear)()).toBeNull();

    await recordLocation(riderNear.id, CENTER.lat + 0.009, CENTER.lng);
    const offer = await waitFor(offerFor(riderNear), 15_000);

    expect(offer.order_id).toBe(orderId);
  }, 30_000);

  it('does not let two riders end up with one order', async () => {
    await recordLocation(riderNear.id, CENTER.lat + 0.009, CENTER.lng);
    await recordLocation(riderFar.id, CENTER.lat + 0.027, CENTER.lng);

    const orderId = await readyOrderViaApi();
    const first = await waitFor(offerFor(riderNear), 5_000);
    await makeOfferOverdue(first.offer_id);
    const second = await waitFor(offerFor(riderFar), 5_000);

    // The first rider answers too late; the second one answers in time.
    const late = await request(app)
      .post(`/api/riders/${riderNear.id}/offers/${first.offer_id}/accept`)
      .set(...bearer(riderNear));
    const inTime = await request(app)
      .post(`/api/riders/${riderFar.id}/offers/${second.offer_id}/accept`)
      .set(...bearer(riderFar));

    expect(late.status).toBe(409);
    expect(inTime.status).toBe(200);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: orderId } })).riderId).toBe(riderFar.id);
  }, 30_000);
});
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';
import { redis } from '../../src/lib/redis.js';
import { closeDispatchQueue } from '../../src/modules/dispatch/dispatch.queue.js';
import { dispatchOrder } from '../../src/modules/dispatch/dispatch.service.js';
import { signWebhook } from '../../src/modules/payments/webhook-signature.js';
import { recordLocation } from '../../src/modules/riders/rider-location.service.js';
import { closeAllTracking, getTrackingStats } from '../../src/modules/tracking/tracking.hub.js';
import { bearer, createActor, createOrderRow, type Actor } from '../helpers/factory.js';
import { resetDb } from '../helpers/db.js';
import { resetRedis } from '../helpers/redis.js';
import { openStream, type SseStream } from '../helpers/sse.js';
import { waitFor } from '../helpers/wait.js';

const CENTER = { lat: 23.36, lng: 85.33 };
const WEBHOOK_SECRET = 'whsec_aiopen_r2_test';

let server: Server;
let base: string;
let customer: Actor;
let otherCustomer: Actor;
let restaurant: Actor;
let rider: Actor;
const open: SseStream[] = [];

const app = createApp();

beforeAll(async () => {
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
  await closeAllTracking();
  server.close();
  await resetRedis();
  await resetDb();
  await closeDispatchQueue();
  await prisma.$disconnect();
  await redis.quit();
});

beforeEach(async () => {
  await resetRedis();
  await resetDb();
  customer = await createActor('CUSTOMER');
  otherCustomer = await createActor('CUSTOMER');
  restaurant = await createActor('RESTAURANT', CENTER);
  rider = await createActor('RIDER');
});

afterEach(() => {
  for (const stream of open.splice(0)) stream.close();
});

async function track(orderId: string, actor: Actor): Promise<SseStream> {
  const stream = await openStream(`${base}/api/orders/${orderId}/track`, actor.token);
  open.push(stream);
  return stream;
}

const ping = (lat: number, lng = CENTER.lng) =>
  request(app)
    .post(`/api/riders/${rider.id}/location`)
    .set(...bearer(rider))
    .send({ lat, lng });

const setStatus = (actor: Actor, orderId: string, status: string) =>
  request(app)
    .post(`/api/orders/${orderId}/status`)
    .set(...bearer(actor))
    .send({ status });

/** A READY order whose offer the rider has accepted through the API. */
async function assignedOrder(): Promise<string> {
  await recordLocation(rider.id, CENTER.lat - 0.02, CENTER.lng);
  const order = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id });
  const result = await dispatchOrder(order.id);
  if (result.outcome !== 'OFFERED') throw new Error('expected an offer');
  const accepted = await request(app)
    .post(`/api/riders/${rider.id}/offers/${result.offerId}/accept`)
    .set(...bearer(rider));
  expect(accepted.status).toBe(200);
  return order.id;
}

describe('access control (before any stream opens)', () => {
  it('refuses with ordinary JSON errors', async () => {
    const order = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id });
    const url = `/api/orders/${order.id}/track`;

    expect((await request(app).get(url)).status).toBe(401);
    expect((await request(app).get(url).set(...bearer(otherCustomer))).status).toBe(403);
    expect((await request(app).get(url).set(...bearer(rider))).status).toBe(403);
    expect((await request(app).get('/api/orders/not-a-uuid/track').set(...bearer(customer))).status).toBe(400);
    expect(
      (await request(app).get('/api/orders/3f2b9c1e-8d4a-4b6e-9f0a-1c2d3e4f5a6b/track').set(...bearer(customer))).status,
    ).toBe(404);
    expect(getTrackingStats().connections).toBe(0);
  });
});

describe('GET /api/orders/:id/track', () => {
  it('opens an event stream that starts with a snapshot', async () => {
    const order = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id });

    const stream = await track(order.id, customer);
    const snapshot = await stream.waitFor((e) => e.event === 'snapshot');

    expect(stream.status).toBe(200);
    expect(stream.contentType).toContain('text/event-stream');
    expect(snapshot.data).toMatchObject({
      order_id: order.id,
      status: 'READY',
      rider_id: null,
      rider_location: null,
      eta_seconds: null,
    });
    expect(typeof snapshot.data.updated_at).toBe('string');
  });

  it('shows the rider and an ETA that shrinks as the rider approaches', async () => {
    const orderId = await assignedOrder();
    const stream = await track(orderId, customer);
    const snapshot = await stream.waitFor((e) => e.event === 'snapshot');
    expect(snapshot.data.rider_id).toBe(rider.id);

    await ping(CENTER.lat - 0.02);
    const far = await stream.waitFor((e) => e.event === 'location' && e.data.lat === CENTER.lat - 0.02);
    await ping(CENTER.lat - 0.002);
    const near = await stream.waitFor((e) => e.event === 'location' && e.data.lat === CENTER.lat - 0.002);

    expect(far.data).toMatchObject({ status: 'READY', rider_id: rider.id, lng: CENTER.lng });
    expect(typeof far.data.eta_seconds).toBe('number');
    expect((near.data.eta_seconds as number) < (far.data.eta_seconds as number)).toBe(true);
    expect(typeof near.data.updated_at).toBe('string');
  });

  it('pushes status changes and finishes with an end event when delivered', async () => {
    const orderId = await assignedOrder();
    const stream = await track(orderId, customer);
    await stream.waitFor((e) => e.event === 'snapshot');
    await ping(CENTER.lat);

    expect((await setStatus(rider, orderId, 'PICKED_UP')).status).toBe(200);
    const pickedUp = await stream.waitFor((e) => e.event === 'status' && e.data.status === 'PICKED_UP');
    expect(typeof pickedUp.data.eta_seconds).toBe('number'); // now rider to customer

    expect((await setStatus(rider, orderId, 'DELIVERED')).status).toBe(200);
    const delivered = await stream.waitFor((e) => e.event === 'status' && e.data.status === 'DELIVERED');
    expect(delivered.data.eta_seconds).toBeNull();
    await stream.waitFor((e) => e.event === 'end');
    await waitFor(async () => stream.closed(), 3_000);
    expect(getTrackingStats().connections).toBe(0);
  });

  it('tells the customer when payment is confirmed and when a rider is assigned', async () => {
    const created = await request(app)
      .post('/api/orders')
      .set(...bearer(customer))
      .set('Idempotency-Key', 'track-1')
      .send({ restaurant_id: restaurant.id, items: [{ name: 'Tea', quantity: 1, price: 40 }] });
    const orderId = created.body.id as string;

    const stream = await track(orderId, customer);
    const first = await stream.waitFor((e) => e.event === 'snapshot');
    expect(first.data.status).toBe('PLACED');

    const raw = JSON.stringify({ id: 'evt_track', type: 'payment.succeeded', data: { order_id: orderId, amount: 40 } });
    await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .set('X-Signature', signWebhook(WEBHOOK_SECRET, raw))
      .send(raw);
    await stream.waitFor((e) => e.event === 'status' && e.data.status === 'ACCEPTED');

    await setStatus(restaurant, orderId, 'READY');
    await stream.waitFor((e) => e.event === 'status' && e.data.status === 'READY');

    await recordLocation(rider.id, CENTER.lat - 0.01, CENTER.lng);
    const result = await dispatchOrder(orderId);
    if (result.outcome !== 'OFFERED') throw new Error('expected an offer');
    await request(app)
      .post(`/api/riders/${rider.id}/offers/${result.offerId}/accept`)
      .set(...bearer(rider));

    const assigned = await stream.waitFor((e) => e.event === 'status' && e.data.rider_id === rider.id);
    expect(typeof assigned.data.eta_seconds).toBe('number');
    expect(assigned.data.rider_location).not.toBeNull();
  });

  it('serves a fresh snapshot to a client that reconnects', async () => {
    const orderId = await assignedOrder();
    const first = await track(orderId, customer);
    await first.waitFor((e) => e.event === 'snapshot');
    await ping(CENTER.lat - 0.005);
    await first.waitFor((e) => e.event === 'location');
    first.close();
    await waitFor(async () => getTrackingStats().connections === 0, 3_000);

    await ping(CENTER.lat - 0.001); // moves while the client is away

    const again = await track(orderId, customer);
    const snapshot = await again.waitFor((e) => e.event === 'snapshot');
    expect(snapshot.data.lat as number).toBeCloseTo(CENTER.lat - 0.001, 5);
    expect(snapshot.id).toBe('1');
  });

  it('serves several viewers independently and cleans up each one', async () => {
    const orderId = await assignedOrder();
    const a = await track(orderId, customer);
    const b = await track(orderId, customer);
    await a.waitFor((e) => e.event === 'snapshot');
    await b.waitFor((e) => e.event === 'snapshot');
    expect(getTrackingStats().connections).toBe(2);

    await ping(CENTER.lat - 0.004);
    await a.waitFor((e) => e.event === 'location');
    await b.waitFor((e) => e.event === 'location');

    a.close();
    await waitFor(async () => getTrackingStats().connections === 1, 3_000);
    await ping(CENTER.lat - 0.003);
    await b.waitFor((e) => e.event === 'location' && e.data.lat === CENTER.lat - 0.003);

    b.close();
    await waitFor(async () => getTrackingStats().connections === 0, 3_000);
    expect(getTrackingStats()).toEqual({ connections: 0, orders: 0, riders: 0 });
  });

  it('does not show one customer the rider location of another order', async () => {
    const mine = await assignedOrder();
    const theirs = await createOrderRow({ customerId: otherCustomer.id, restaurantId: restaurant.id, status: 'ACCEPTED' });

    const stream = await track(theirs.id, otherCustomer);
    await stream.waitFor((e) => e.event === 'snapshot');
    await ping(CENTER.lat - 0.004); // the rider belongs to the other order
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect(stream.events.some((e) => e.event === 'location')).toBe(false);
    expect(stream.events.every((e) => e.data.order_id === theirs.id)).toBe(true);
    expect(mine).not.toBe(theirs.id);
  });

  it('tells a viewer of an already delivered order and closes', async () => {
    const order = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'DELIVERED' });

    const stream = await track(order.id, customer);

    await stream.waitFor((e) => e.event === 'snapshot' && e.data.status === 'DELIVERED');
    await stream.waitFor((e) => e.event === 'end');
    await waitFor(async () => stream.closed(), 3_000);
    expect(getTrackingStats().connections).toBe(0);
  });
});
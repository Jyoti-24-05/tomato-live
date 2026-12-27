import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';
import { redis } from '../../src/lib/redis.js';
import { closeDispatchQueue } from '../../src/modules/dispatch/dispatch.queue.js';
import { recordLocation } from '../../src/modules/riders/rider-location.service.js';
import { bearer, createActor, createOrderRow, type Actor } from '../helpers/factory.js';
import { resetDb } from '../helpers/db.js';
import { resetRedis } from '../helpers/redis.js';

const app = createApp();
const CENTER = { lat: 23.36, lng: 85.33 };

let customer: Actor;
let otherCustomer: Actor;
let restaurant: Actor;
let rider: Actor;
let admin: Actor;

beforeEach(async () => {
  await resetRedis();
  await resetDb();
  customer = await createActor('CUSTOMER');
  otherCustomer = await createActor('CUSTOMER');
  restaurant = await createActor('RESTAURANT', CENTER);
  rider = await createActor('RIDER');
  admin = await createActor('ADMIN');
});

afterAll(async () => {
  await resetRedis();
  await resetDb();
  await closeDispatchQueue();
  await prisma.$disconnect();
  await redis.quit();
});

const ask = (actor: Actor, body: Record<string, unknown>) =>
  request(app)
    .post('/api/support/ask')
    .set(...bearer(actor))
    .send(body);

describe('POST /api/support/ask without an AI configured', () => {
  it('answers from the database and says so', async () => {
    const order = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'ACCEPTED' });

    const res = await ask(customer, { question: 'Where is my order?' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      source: 'database_fallback',
      fallback_reason: 'LLM_NOT_CONFIGURED',
      order_id: order.id,
    });
    expect(res.body.answer).toContain('accepted');
    expect(res.body.answer).toContain('preparing');
  });

  it('never invents a location or an arrival time when there is no rider', async () => {
    await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'READY' });

    const res = await ask(customer, { question: 'Where is my order and when will it arrive?' });

    expect(res.body.answer).toContain('finding a rider');
    expect(res.body.answer).toContain('cannot give an arrival time');
    expect(res.body.answer).not.toMatch(/\d+ minutes?\.?$/);
    expect(res.body.answer).not.toMatch(/Estimated arrival/);
  });

  it('gives the real ETA when a rider is on the way', async () => {
    const order = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'READY' });
    await prisma.order.update({ where: { id: order.id }, data: { riderId: rider.id, assignedAt: new Date() } });
    await recordLocation(rider.id, CENTER.lat - 0.02, CENTER.lng);

    const res = await ask(customer, { question: 'where is my order' });
    const track = await request(app).get(`/api/orders/${order.id}`).set(...bearer(customer));

    expect(track.status).toBe(200);
    expect(res.body.answer).toMatch(/Estimated arrival: about \d+ minutes?\./);
    expect(res.body.answer).toContain("rider's location was last updated");
  });

  it('says the location is stale instead of using it', async () => {
    const order = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'READY' });
    await prisma.order.update({ where: { id: order.id }, data: { riderId: rider.id, assignedAt: new Date() } });
    await recordLocation(rider.id, CENTER.lat - 0.02, CENTER.lng, Date.now() - 5 * 60 * 1000);

    const res = await ask(customer, { question: 'where is my order' });

    expect(res.body.answer).toContain('We have not received a location from your rider');
    expect(res.body.answer).toContain('cannot give an arrival time');
  });

  it('explains a delay with evidence from the data', async () => {
    const order = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'ACCEPTED' });
    await prisma.order.update({ where: { id: order.id }, data: { paidAt: new Date(Date.now() - 35 * 60 * 1000) } });

    const res = await ask(customer, { question: 'Why is my order late?' });

    expect(res.body.delay).toMatchObject({ late: true, category: 'RESTAURANT_PREPARATION' });
    expect(res.body.answer).toContain('taking longer than usual to prepare');
    expect(res.body.answer).toContain('35 minutes');
  });

  it('does not claim a delay that the data does not show', async () => {
    await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'ACCEPTED' });

    const res = await ask(customer, { question: 'Why is my order late?' });

    expect(res.body.delay.late).toBe(false);
    expect(res.body.answer).toContain('not running late');
  });

  it('answers about a delivered order', async () => {
    await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'DELIVERED' });

    const res = await ask(customer, { question: 'Where is my order?' });

    expect(res.body.answer).toContain('delivered');
    expect(res.body.answer).not.toContain('Estimated arrival');
  });

  it('prefers the newest unfinished order, and accepts an explicit order id', async () => {
    const older = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'DELIVERED' });
    const active = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'ACCEPTED' });

    const byDefault = await ask(customer, { question: 'status?' });
    const explicit = await ask(customer, { question: 'status?', order_id: older.id });

    expect(byDefault.body.order_id).toBe(active.id);
    expect(explicit.body.order_id).toBe(older.id);
  });

  it('has nothing to say when the customer has no orders', async () => {
    const res = await ask(customer, { question: 'Where is my order?' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ source: 'system', order_id: null });
  });
});

describe('access and validation', () => {
  it("never reveals another customer's order", async () => {
    const theirs = await createOrderRow({ customerId: otherCustomer.id, restaurantId: restaurant.id, status: 'READY' });

    const res = await ask(customer, { question: 'Where is it?', order_id: theirs.id });
    const missing = await ask(customer, { question: 'Where is it?', order_id: '3f2b9c1e-8d4a-4b6e-9f0a-1c2d3e4f5a6b' });

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('ORDER_NOT_FOUND');
    expect(missing.status).toBe(404);
    expect(JSON.stringify(res.body)).not.toContain(theirs.id);
  });

  it('is for customers only', async () => {
    expect((await request(app).post('/api/support/ask').send({ question: 'hi' })).status).toBe(401);
    expect((await ask(restaurant, { question: 'hi' })).status).toBe(403);
    expect((await ask(admin, { question: 'hi' })).status).toBe(403);
  });

  it.each([[{}], [{ question: '' }], [{ question: '   ' }], [{ question: 'x'.repeat(501) }], [{ question: 'hi', order_id: 'nope' }]])(
    'rejects invalid input %j',
    async (body) => {
      expect((await ask(customer, body)).status).toBe(400);
    },
  );

  it('limits how often one customer can ask', async () => {
    await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'ACCEPTED' });

    const results = [];
    for (let i = 0; i < 12; i += 1) results.push(await ask(customer, { question: 'status?' }));

    expect(results.slice(0, 10).every((r) => r.status === 200)).toBe(true);
    expect(results[10]?.status).toBe(429);
    expect(results[10]?.headers['retry-after']).toBeDefined();
    expect(results[10]?.body.error.code).toBe('RATE_LIMITED');

    // Another customer is not affected.
    expect((await ask(otherCustomer, { question: 'status?' })).status).toBe(200);
  });
});

describe('admin delay endpoints', () => {
  it('are for admins only', async () => {
    const order = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'ACCEPTED' });

    for (const actor of [customer, restaurant, rider]) {
      expect((await request(app).get(`/api/admin/orders/${order.id}/delay`).set(...bearer(actor))).status).toBe(403);
      expect((await request(app).get('/api/admin/delays').set(...bearer(actor))).status).toBe(403);
    }
    expect((await request(app).get('/api/admin/delays')).status).toBe(401);
  });

  it('classifies one order with evidence', async () => {
    const order = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'READY', readyAgoMs: 10 * 60 * 1000 });
    await prisma.dispatchAttempt.createMany({
      data: [1, 2, 3].map(() => ({ orderId: order.id, round: 1, outcome: 'NO_ELIGIBLE_RIDER' as const })),
    });

    const res = await request(app).get(`/api/admin/orders/${order.id}/delay`).set(...bearer(admin));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ order_id: order.id, category: 'RIDER_UNAVAILABLE', late: true, confidence: 'HIGH' });
    expect(res.body.evidence.join(' ')).toContain('3 assignment attempt(s)');
  });

  it('returns 404 for an unknown order', async () => {
    const res = await request(app)
      .get('/api/admin/orders/3f2b9c1e-8d4a-4b6e-9f0a-1c2d3e4f5a6b/delay')
      .set(...bearer(admin));
    expect(res.status).toBe(404);
  });

  it('summarises all unfinished orders by cause', async () => {
    const slowKitchen = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'ACCEPTED' });
    await prisma.order.update({ where: { id: slowKitchen.id }, data: { paidAt: new Date(Date.now() - 40 * 60 * 1000) } });
    await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'ACCEPTED' });
    await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'DELIVERED' });

    const res = await request(app).get('/api/admin/delays').set(...bearer(admin));

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ checked: 2, late: 1, counts: { RESTAURANT_PREPARATION: 1 } });
    expect(res.body.orders[0].order_id).toBe(slowKitchen.id);
  });
});
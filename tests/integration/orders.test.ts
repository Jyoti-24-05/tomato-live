import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';
import { bearer, createActor, type Actor } from '../helpers/factory.js';
import { resetDb } from '../helpers/db.js';

const app = createApp();

let customer: Actor;
let otherCustomer: Actor;
let restaurant: Actor;
let otherRestaurant: Actor;
let rider: Actor;
let admin: Actor;

const items = [
  { name: 'Biryani', quantity: 2, price: 150 },
  { name: 'Raita', quantity: 1, price: 40 },
];

beforeEach(async () => {
  await resetDb();
  customer = await createActor('CUSTOMER');
  otherCustomer = await createActor('CUSTOMER');
  restaurant = await createActor('RESTAURANT');
  otherRestaurant = await createActor('RESTAURANT');
  rider = await createActor('RIDER');
  admin = await createActor('ADMIN');
});

afterAll(async () => {
  await resetDb();
  await prisma.$disconnect();
});

function placeOrder(key = `key-${Math.random()}`, actor: Actor = customer) {
  return request(app)
    .post('/api/orders')
    .set(...bearer(actor))
    .set('Idempotency-Key', key)
    .send({ restaurant_id: restaurant.id, items });
}

async function placePaidOrder(): Promise<string> {
  const res = await placeOrder();
  await prisma.order.update({ where: { id: res.body.id }, data: { paidAt: new Date() } });
  return res.body.id;
}

function setStatus(actor: Actor, orderId: string, status: string) {
  return request(app)
    .post(`/api/orders/${orderId}/status`)
    .set(...bearer(actor))
    .send({ status });
}

describe('POST /api/orders', () => {
  it('requires authentication and the customer role', async () => {
    const noAuth = await request(app).post('/api/orders').set('Idempotency-Key', 'k').send({});
    expect(noAuth.status).toBe(401);

    const wrongRole = await placeOrder('k', restaurant);
    expect(wrongRole.status).toBe(403);
  });

  it('requires the Idempotency-Key header', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set(...bearer(customer))
      .send({ restaurant_id: restaurant.id, items });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('creates a PLACED order with a computed total', async () => {
    const res = await placeOrder();

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      status: 'PLACED',
      total: 340,
      customer_id: customer.id,
      restaurant_id: restaurant.id,
      payment_status: 'PENDING',
    });
    expect(res.body.id).toEqual(expect.any(String));
    expect(await prisma.orderStatusHistory.count({ where: { orderId: res.body.id } })).toBe(1);
  });

  it('accepts a bare total', async () => {
    const res = await request(app)
      .post('/api/orders')
      .set(...bearer(customer))
      .set('Idempotency-Key', 'bare')
      .send({ restaurant_id: restaurant.id, total: 100 });

    expect(res.status).toBe(201);
    expect(res.body.total).toBe(100);
  });

  it('returns the same order for a repeated key and body', async () => {
    const first = await placeOrder('same-key');
    const second = await placeOrder('same-key');

    expect(second.status).toBe(201);
    expect(second.body.id).toBe(first.body.id);
    expect(second.headers['idempotent-replayed']).toBe('true');
    expect(await prisma.order.count()).toBe(1);
  });

  it('rejects the same key with a different body', async () => {
    await placeOrder('reused');
    const res = await request(app)
      .post('/api/orders')
      .set(...bearer(customer))
      .set('Idempotency-Key', 'reused')
      .send({ restaurant_id: restaurant.id, items: [{ name: 'Other', price: 10 }] });

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
  });

  it('creates exactly one order for parallel requests with one key', async () => {
    const results = await Promise.all(Array.from({ length: 8 }, () => placeOrder('parallel')));

    expect(new Set(results.map((r) => r.body.id)).size).toBe(1);
    expect(results.every((r) => r.status === 201)).toBe(true);
    expect(await prisma.order.count()).toBe(1);
  });

  it('keeps keys separate per customer', async () => {
    const a = await placeOrder('shared', customer);
    const b = await placeOrder('shared', otherCustomer);

    expect(a.body.id).not.toBe(b.body.id);
  });

  it('validates the body and the restaurant', async () => {
    const bad = await request(app)
      .post('/api/orders')
      .set(...bearer(customer))
      .set('Idempotency-Key', 'bad')
      .send({ restaurant_id: 'nope', items: [] });
    expect(bad.status).toBe(400);

    const missing = await request(app)
      .post('/api/orders')
      .set(...bearer(customer))
      .set('Idempotency-Key', 'missing')
      .send({ restaurant_id: '3f2b9c1e-8d4a-4b6e-9f0a-1c2d3e4f5a6b', items });
    expect(missing.status).toBe(404);
    expect(missing.body.error.code).toBe('RESTAURANT_NOT_FOUND');
  });
});

describe('GET /api/orders/:id', () => {
  it('shows the order to its customer, restaurant and an admin only', async () => {
    const { body } = await placeOrder();
    const get = (actor: Actor) =>
      request(app)
        .get(`/api/orders/${body.id}`)
        .set(...bearer(actor));

    expect((await get(customer)).status).toBe(200);
    expect((await get(restaurant)).status).toBe(200);
    expect((await get(admin)).status).toBe(200);
    expect((await get(otherCustomer)).status).toBe(403);
    expect((await get(otherRestaurant)).status).toBe(403);
    expect((await get(rider)).status).toBe(403);
  });

  it('handles bad and unknown ids', async () => {
    const bad = await request(app).get('/api/orders/not-a-uuid').set(...bearer(customer));
    expect(bad.status).toBe(400);

    const unknown = await request(app)
      .get('/api/orders/3f2b9c1e-8d4a-4b6e-9f0a-1c2d3e4f5a6b')
      .set(...bearer(customer));
    expect(unknown.status).toBe(404);
  });
});

describe('POST /api/orders/:id/status', () => {
  it('blocks acceptance before payment', async () => {
    const { body } = await placeOrder();
    const res = await setStatus(restaurant, body.id, 'ACCEPTED');

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('PAYMENT_REQUIRED');
  });

  it('accepts a paid order, and a repeat is a harmless no-op', async () => {
    const id = await placePaidOrder();
    const first = await setStatus(restaurant, id, 'ACCEPTED');
    const second = await setStatus(restaurant, id, 'ACCEPTED');

    expect(first.status).toBe(200);
    expect(first.body.status).toBe('ACCEPTED');
    expect(second.status).toBe(200);
    expect(await prisma.orderStatusHistory.count({ where: { orderId: id } })).toBe(2);
  });

  it('rejects illegal transitions with 409', async () => {
    const id = await placePaidOrder();

    expect((await setStatus(restaurant, id, 'READY')).status).toBe(409);
    expect((await setStatus(admin, id, 'DELIVERED')).status).toBe(409);
    expect((await setStatus(admin, id, 'PLACED')).status).toBe(409);
  });

  it('rejects unknown status values with 400', async () => {
    const { body } = await placeOrder();
    expect((await setStatus(restaurant, body.id, 'TELEPORTED')).status).toBe(400);
  });

  it('enforces ownership and roles', async () => {
    const id = await placePaidOrder();

    expect((await setStatus(otherRestaurant, id, 'ACCEPTED')).status).toBe(403);
    expect((await setStatus(customer, id, 'ACCEPTED')).status).toBe(403);
    expect((await setStatus(rider, id, 'ACCEPTED')).status).toBe(403);
  });

  it('lets only the assigned rider pick up and deliver, and frees capacity', async () => {
    const id = await placePaidOrder();
    await setStatus(restaurant, id, 'ACCEPTED');
    const ready = await setStatus(restaurant, id, 'READY');
    expect(ready.status).toBe(200);
    expect(ready.body.ready_at).not.toBeNull();

    const otherRider = await createActor('RIDER');
    await prisma.order.update({ where: { id }, data: { riderId: rider.id } });
    await prisma.rider.update({ where: { userId: rider.id }, data: { activeLoad: 1 } });

    expect((await setStatus(otherRider, id, 'PICKED_UP')).status).toBe(403);
    expect((await setStatus(rider, id, 'PICKED_UP')).status).toBe(200);
    expect((await setStatus(rider, id, 'DELIVERED')).status).toBe(200);

    const after = await prisma.rider.findUniqueOrThrow({ where: { userId: rider.id } });
    expect(after.activeLoad).toBe(0);
  });

  it('applies the cancellation rules', async () => {
    const placed = await placeOrder();
    expect((await setStatus(customer, placed.body.id, 'CANCELLED')).status).toBe(200);

    const id = await placePaidOrder();
    await setStatus(restaurant, id, 'ACCEPTED');
    await setStatus(restaurant, id, 'READY');
    expect((await setStatus(customer, id, 'CANCELLED')).status).toBe(403);
    expect((await setStatus(restaurant, id, 'CANCELLED')).status).toBe(403);

    await prisma.order.update({ where: { id }, data: { status: 'PICKED_UP' } });
    expect((await setStatus(admin, id, 'CANCELLED')).status).toBe(409);
  });

  it('treats delivered and cancelled orders as final', async () => {
    const { body } = await placeOrder();
    await setStatus(customer, body.id, 'CANCELLED');

    expect((await setStatus(admin, body.id, 'ACCEPTED')).status).toBe(409);
    expect((await setStatus(customer, body.id, 'CANCELLED')).status).toBe(409);
  });

  it('on admin cancel, revokes live offers, frees capacity and flags a refund', async () => {
    const id = await placePaidOrder();
    await prisma.payment.update({ where: { orderId: id }, data: { status: 'SUCCEEDED' } });
    await setStatus(restaurant, id, 'ACCEPTED');
    await setStatus(restaurant, id, 'READY');

    await prisma.rider.update({ where: { userId: rider.id }, data: { activeLoad: 1 } });
    const offer = await prisma.riderOffer.create({
      data: { orderId: id, riderId: rider.id, round: 1, expiresAt: new Date(Date.now() + 30_000) },
    });

    const res = await setStatus(admin, id, 'CANCELLED');
    expect(res.status).toBe(200);
    expect(res.body.payment_status).toBe('REFUND_PENDING');

    expect((await prisma.riderOffer.findUniqueOrThrow({ where: { id: offer.id } })).status).toBe('REVOKED');
    expect((await prisma.rider.findUniqueOrThrow({ where: { userId: rider.id } })).activeLoad).toBe(0);
  });

  it('lets only one of several simultaneous transitions win', async () => {
    const id = await placePaidOrder();
    await setStatus(restaurant, id, 'ACCEPTED');

    const results = await Promise.all([
      setStatus(restaurant, id, 'READY'),
      setStatus(restaurant, id, 'READY'),
      setStatus(restaurant, id, 'READY'),
    ]);
    const codes = results.map((r) => r.status).sort();

    expect(codes).toEqual([200, 409, 409]);
    expect(await prisma.orderStatusHistory.count({ where: { orderId: id, toStatus: 'READY' } })).toBe(1);
  });
});

describe('restaurant endpoints', () => {
  it('lists restaurants and the restaurant own queue', async () => {
    await placeOrder();

    const list = await request(app).get('/api/restaurants').set(...bearer(customer));
    expect(list.status).toBe(200);
    expect(list.body.restaurants).toHaveLength(2);

    const queue = await request(app)
      .get('/api/restaurants/me/orders?status=PLACED')
      .set(...bearer(restaurant));
    expect(queue.body.orders).toHaveLength(1);

    const other = await request(app).get('/api/restaurants/me/orders').set(...bearer(otherRestaurant));
    expect(other.body.orders).toHaveLength(0);

    const forbidden = await request(app).get('/api/restaurants/me/orders').set(...bearer(customer));
    expect(forbidden.status).toBe(403);
  });
});
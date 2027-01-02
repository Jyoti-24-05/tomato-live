import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';
import { redis } from '../../src/lib/redis.js';
import { closeDispatchQueue } from '../../src/modules/dispatch/dispatch.queue.js';
import { bearer, createActor, createOrderRow, type Actor } from '../helpers/factory.js';
import { resetDb } from '../helpers/db.js';
import { resetRedis } from '../helpers/redis.js';

const app = createApp();

let customer: Actor;
let otherCustomer: Actor;
let restaurant: Actor;
let otherRestaurant: Actor;
let rider: Actor;
let admin: Actor;

beforeEach(async () => {
  await resetRedis();
  await resetDb();
  customer = await createActor('CUSTOMER');
  otherCustomer = await createActor('CUSTOMER');
  restaurant = await createActor('RESTAURANT', { lat: 23.36, lng: 85.33 });
  otherRestaurant = await createActor('RESTAURANT');
  rider = await createActor('RIDER', { capacity: 3 });
  admin = await createActor('ADMIN');
});

afterAll(async () => {
  await resetRedis();
  await resetDb();
  await closeDispatchQueue();
  await prisma.$disconnect();
  await redis.quit();
});

const list = (actor: Actor, query = '') =>
  request(app).get(`/api/orders${query}`).set(...bearer(actor));

describe('GET /api/orders', () => {
  it('is for logged-in users only', async () => {
    expect((await request(app).get('/api/orders')).status).toBe(401);
  });

  it('shows a customer only their own orders, newest first', async () => {
    const first = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'ACCEPTED' });
    const second = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'DELIVERED' });
    await createOrderRow({ customerId: otherCustomer.id, restaurantId: restaurant.id });

    const res = await list(customer);

    expect(res.status).toBe(200);
    expect(res.body.orders.map((o: { id: string }) => o.id)).toEqual([second.id, first.id]);
    expect(res.body.orders[0]).toMatchObject({ status: 'DELIVERED', total: 100 });
  });

  it('filters by status and respects the limit', async () => {
    await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'ACCEPTED' });
    await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'DELIVERED' });
    await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id, status: 'DELIVERED' });

    expect((await list(customer, '?status=DELIVERED')).body.orders).toHaveLength(2);
    expect((await list(customer, '?limit=1')).body.orders).toHaveLength(1);
    expect((await list(customer, '?status=NOPE')).status).toBe(400);
    expect((await list(customer, '?limit=0')).status).toBe(400);
  });

  it('shows a restaurant its own orders and a rider the orders assigned to them', async () => {
    const mine = await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id });
    await createOrderRow({ customerId: customer.id, restaurantId: otherRestaurant.id });
    await prisma.order.update({ where: { id: mine.id }, data: { riderId: rider.id } });

    expect((await list(restaurant)).body.orders.map((o: { id: string }) => o.id)).toEqual([mine.id]);
    expect((await list(rider)).body.orders.map((o: { id: string }) => o.id)).toEqual([mine.id]);
    expect((await list(otherRestaurant)).body.orders).toHaveLength(1);
  });

  it('shows an admin every order', async () => {
    await createOrderRow({ customerId: customer.id, restaurantId: restaurant.id });
    await createOrderRow({ customerId: otherCustomer.id, restaurantId: otherRestaurant.id });

    expect((await list(admin)).body.orders).toHaveLength(2);
  });
});

describe('POST /api/orders/:id/mock-payment', () => {
  async function placedOrder(): Promise<{ id: string; total: number }> {
    const res = await request(app)
      .post('/api/orders')
      .set(...bearer(customer))
      .set('Idempotency-Key', `mock-${Math.random()}`)
      .send({ restaurant_id: restaurant.id, items: [{ name: 'Thali', quantity: 2, price: 75 }] });
    return { id: res.body.id as string, total: res.body.total as number };
  }

  const pay = (actor: Actor, orderId: string, body: object = {}) =>
    request(app)
      .post(`/api/orders/${orderId}/mock-payment`)
      .set(...bearer(actor))
      .send(body);

  it('accepts the order with a verified payment for exactly the order total', async () => {
    const order = await placedOrder();

    const res = await pay(customer, order.id);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ outcome: 'ACCEPTED', order_status: 'ACCEPTED' });
    const stored = await prisma.order.findUniqueOrThrow({ where: { id: order.id }, include: { payment: true } });
    expect(stored.status).toBe('ACCEPTED');
    expect(stored.payment).toMatchObject({ status: 'SUCCEEDED', amount: order.total });
  });

  it('is safe to repeat', async () => {
    const order = await placedOrder();

    await pay(customer, order.id);
    const again = await pay(customer, order.id);

    expect(again.status).toBe(200);
    expect(again.body.outcome).toBe('DUPLICATE');
    expect(await prisma.orderStatusHistory.count({ where: { orderId: order.id, toStatus: 'ACCEPTED' } })).toBe(1);
  });

  it('can simulate a failure, which leaves the order unpaid and payable again', async () => {
    const order = await placedOrder();

    const failed = await pay(customer, order.id, { simulate: 'failure' });
    expect(failed.body).toEqual({ outcome: 'RECORDED', order_status: 'PLACED' });
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).paidAt).toBeNull();

    const retry = await pay(customer, order.id);
    expect(retry.body.outcome).toBe('ACCEPTED');
  });

  it('is for the customer who owns the order', async () => {
    const order = await placedOrder();

    expect((await pay(otherCustomer, order.id)).status).toBe(404);
    expect((await pay(restaurant, order.id)).status).toBe(403);
    expect((await request(app).post(`/api/orders/${order.id}/mock-payment`).send({})).status).toBe(401);
    expect((await pay(customer, order.id, { simulate: 'maybe' })).status).toBe(400);
    expect((await prisma.order.findUniqueOrThrow({ where: { id: order.id } })).status).toBe('PLACED');
  });
});

describe('GET /api/auth/me profile', () => {
  const me = (actor: Actor) => request(app).get('/api/auth/me').set(...bearer(actor));

  it('gives a rider their capacity and current load', async () => {
    await prisma.rider.update({ where: { userId: rider.id }, data: { activeLoad: 2 } });

    const res = await me(rider);

    expect(res.body.user).toMatchObject({ role: 'RIDER', profile: { capacity: 3, active_load: 2 } });
  });

  it('gives a restaurant its location, and other roles no profile', async () => {
    expect((await me(restaurant)).body.user.profile).toEqual({ lat: 23.36, lng: 85.33 });
    expect((await me(customer)).body.user.profile).toBeNull();
    expect((await me(admin)).body.user.profile).toBeNull();
  });
});
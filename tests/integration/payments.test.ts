import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';
import { signWebhook } from '../../src/modules/payments/webhook-signature.js';
import { bearer, createActor, type Actor } from '../helpers/factory.js';
import { resetDb } from '../helpers/db.js';

const app = createApp();
const SECRET = 'whsec_aiopen_r2_test';

let customer: Actor;
let restaurant: Actor;
let orderId: string;
let counter = 0;

beforeEach(async () => {
  await resetDb();
  customer = await createActor('CUSTOMER');
  restaurant = await createActor('RESTAURANT');
  const res = await request(app)
    .post('/api/orders')
    .set(...bearer(customer))
    .set('Idempotency-Key', 'pay-test')
    .send({ restaurant_id: restaurant.id, items: [{ name: 'Thali', quantity: 2, price: 50 }] });
  orderId = res.body.id; // total 100
});

afterAll(async () => {
  await resetDb();
  await prisma.$disconnect();
});

function eventBody(overrides: Record<string, unknown> = {}, amount = 100, id = `evt_${++counter}`) {
  return JSON.stringify({
    id,
    type: 'payment.succeeded',
    data: { order_id: orderId, amount },
    ...overrides,
  });
}

function sendRaw(raw: string, header = signWebhook(SECRET, raw)) {
  return request(app)
    .post('/api/payments/webhook')
    .set('Content-Type', 'application/json')
    .set('X-Signature', header)
    .send(raw);
}

const order = () => prisma.order.findUniqueOrThrow({ where: { id: orderId }, include: { payment: true } });

describe('POST /api/payments/webhook', () => {
  it('accepts the order after a correctly signed, correct-amount payment', async () => {
    const res = await sendRaw(eventBody());

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ received: true, outcome: 'ACCEPTED', order_status: 'ACCEPTED' });
    const after = await order();
    expect(after.status).toBe('ACCEPTED');
    expect(after.paidAt).not.toBeNull();
    expect(after.payment?.status).toBe('SUCCEEDED');
    expect(await prisma.orderStatusHistory.count({ where: { orderId, toStatus: 'ACCEPTED' } })).toBe(1);
  });

  it('verifies the exact raw bytes, not a re-serialised body', async () => {
    const raw = `{\n  "type": "payment.succeeded",\n   "data": {"amount": 100, "order_id": "${orderId}"},\n"id":"evt_raw_é"  }`;
    const res = await sendRaw(raw);

    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('ACCEPTED');
  });

  it('rejects forged, tampered and unsigned requests without changing anything', async () => {
    const raw = eventBody();

    const forged = await sendRaw(raw, signWebhook('whsec_attacker', raw));
    expect(forged.status).toBe(401);

    const tampered = await sendRaw(eventBody({ id: 'evt_other' }), signWebhook(SECRET, raw));
    expect(tampered.status).toBe(401);

    const unsigned = await request(app)
      .post('/api/payments/webhook')
      .set('Content-Type', 'application/json')
      .send(raw);
    expect(unsigned.status).toBe(401);

    const malformed = await sendRaw(raw, 'nonsense');
    expect(malformed.status).toBe(400);

    expect((await order()).status).toBe('PLACED');
    expect(await prisma.paymentEvent.count()).toBe(0);
  });

  it('rejects stale and future timestamps even with a valid signature', async () => {
    const raw = eventBody();
    const now = Math.floor(Date.now() / 1000);

    const stale = await sendRaw(raw, signWebhook(SECRET, raw, now - 3600));
    const future = await sendRaw(raw, signWebhook(SECRET, raw, now + 3600));

    expect(stale.status).toBe(401);
    expect(stale.body.error.code).toBe('STALE_TIMESTAMP');
    expect(future.status).toBe(401);
    expect((await order()).status).toBe('PLACED');
  });

  it('processes a replayed event only once', async () => {
    const raw = eventBody({}, 100, 'evt_replay');
    const first = await sendRaw(raw);
    const second = await sendRaw(raw);

    expect(first.body.outcome).toBe('ACCEPTED');
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ outcome: 'DUPLICATE', duplicate: true });
    expect(await prisma.paymentEvent.count()).toBe(1);
    expect(await prisma.orderStatusHistory.count({ where: { orderId, toStatus: 'ACCEPTED' } })).toBe(1);
  });

  it('does not accept the order twice for a second event of the same payment', async () => {
    await sendRaw(eventBody({}, 100, 'evt_a'));
    const second = await sendRaw(eventBody({}, 100, 'evt_b'));

    expect(second.body.outcome).toBe('ALREADY_PAID');
    expect(await prisma.orderStatusHistory.count({ where: { orderId, toStatus: 'ACCEPTED' } })).toBe(1);
  });

  it('rejects a payment whose amount differs from the order total', async () => {
    const res = await sendRaw(eventBody({}, 99));

    expect(res.status).toBe(422);
    expect(res.body.error.code).toBe('AMOUNT_MISMATCH');
    expect((await order()).status).toBe('PLACED');
    expect(await prisma.paymentEvent.count()).toBe(0);
  });

  it('never accepts the order on a failed payment', async () => {
    const res = await sendRaw(eventBody({ type: 'payment.failed' }));

    expect(res.status).toBe(200);
    expect(res.body.outcome).toBe('RECORDED');
    expect((await order()).status).toBe('PLACED');

    const accept = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set(...bearer(restaurant))
      .send({ status: 'ACCEPTED' });
    expect(accept.status).toBe(409);
    expect(accept.body.error.code).toBe('PAYMENT_REQUIRED');
  });

  it('returns 404 for an unknown order and ignores unrelated event types', async () => {
    const unknown = await sendRaw(
      JSON.stringify({ id: 'evt_x', type: 'payment.succeeded', data: { order_id: 'nope', amount: 1 } }),
    );
    expect(unknown.status).toBe(404);

    const ignored = await sendRaw(eventBody({ type: 'customer.created' }));
    expect(ignored.status).toBe(200);
    expect(ignored.body.outcome).toBe('IGNORED');
    expect((await order()).status).toBe('PLACED');
  });

  it('validates the body after verifying the signature', async () => {
    const badJson = await sendRaw('{not json');
    expect(badJson.status).toBe(400);
    expect(badJson.body.error.code).toBe('INVALID_JSON');

    const badShape = await sendRaw(JSON.stringify({ id: 'evt_s', type: 'payment.succeeded', data: {} }));
    expect(badShape.status).toBe(400);
  });

  it('flags payment on a cancelled order for refund instead of accepting it', async () => {
    await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set(...bearer(customer))
      .send({ status: 'CANCELLED' });

    const res = await sendRaw(eventBody());
    const after = await order();

    expect(res.body.outcome).toBe('ORDER_CANCELLED');
    expect(after.status).toBe('CANCELLED');
    expect(after.payment?.status).toBe('REFUND_PENDING');
  });

  it('accepts exactly once when the same event arrives in parallel', async () => {
    const raw = eventBody({}, 100, 'evt_parallel');
    const results = await Promise.all(Array.from({ length: 6 }, () => sendRaw(raw)));

    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(results.filter((r) => r.body.outcome === 'ACCEPTED')).toHaveLength(1);
    expect(await prisma.orderStatusHistory.count({ where: { orderId, toStatus: 'ACCEPTED' } })).toBe(1);
  });

  it('accepts exactly once when different events for one order arrive in parallel', async () => {
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => sendRaw(eventBody({}, 100, `evt_multi_${i}`))),
    );

    expect(results.filter((r) => r.body.outcome === 'ACCEPTED')).toHaveLength(1);
    expect(await prisma.orderStatusHistory.count({ where: { orderId, toStatus: 'ACCEPTED' } })).toBe(1);
  });

  it('lets the restaurant continue to READY after payment', async () => {
    await sendRaw(eventBody());
    const ready = await request(app)
      .post(`/api/orders/${orderId}/status`)
      .set(...bearer(restaurant))
      .send({ status: 'READY' });

    expect(ready.status).toBe(200);
    expect(ready.body.status).toBe('READY');
  });
});
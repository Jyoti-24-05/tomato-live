import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';
import { redis } from '../../src/lib/redis.js';
import { LAST_SEEN_KEY, getRiderPresence } from '../../src/modules/riders/rider-location.service.js';
import { bearer, createActor, type Actor } from '../helpers/factory.js';
import { resetDb } from '../helpers/db.js';
import { resetRedis } from '../helpers/redis.js';

const app = createApp();

let rider: Actor;
let otherRider: Actor;
let customer: Actor;
let admin: Actor;

beforeEach(async () => {
  await resetRedis();
  await resetDb();
  rider = await createActor('RIDER');
  otherRider = await createActor('RIDER');
  customer = await createActor('CUSTOMER');
  admin = await createActor('ADMIN');
});

afterAll(async () => {
  await resetRedis();
  await resetDb();
  await prisma.$disconnect();
  await redis.quit();
});

const ping = (actor: Actor, id: string, body: unknown) =>
  request(app)
    .post(`/api/riders/${id}/location`)
    .set(...bearer(actor))
    .send(body as object);

describe('POST /api/riders/:id/location', () => {
  it('stores a valid ping', async () => {
    const res = await ping(rider, rider.id, { lat: 23.36, lng: 85.33 });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', rider_id: rider.id, lat: 23.36, lng: 85.33 });
    const presence = await getRiderPresence(rider.id);
    expect(presence?.online).toBe(true);
  });

  it('accepts latitude and longitude as alternative names', async () => {
    const res = await ping(rider, rider.id, { latitude: 23.4, longitude: 85.4 });
    expect(res.status).toBe(200);
    expect((await getRiderPresence(rider.id))?.lat).toBeCloseTo(23.4, 4);
  });

  it('requires authentication and the rider role', async () => {
    const anonymous = await request(app)
      .post(`/api/riders/${rider.id}/location`)
      .send({ lat: 1, lng: 1 });
    expect(anonymous.status).toBe(401);

    expect((await ping(customer, rider.id, { lat: 1, lng: 1 })).status).toBe(403);
    expect((await ping(admin, rider.id, { lat: 1, lng: 1 })).status).toBe(403);
  });

  it("does not let a rider report another rider's location", async () => {
    const res = await ping(otherRider, rider.id, { lat: 23.36, lng: 85.33 });

    expect(res.status).toBe(403);
    expect(await getRiderPresence(rider.id)).toBeNull();
  });

  it.each([
    [{ lat: 91, lng: 85 }],
    [{ lat: -91, lng: 85 }],
    [{ lat: 23, lng: 181 }],
    [{ lat: 89, lng: 85 }], // valid on a map, but Redis GEO cannot store it
    [{ lat: '23.3', lng: 85 }],
    [{ lat: 23 }],
    [{ lng: 85 }],
    [{}],
    [{ lat: null, lng: null }],
  ])('rejects invalid coordinates %j', async (body) => {
    const res = await ping(rider, rider.id, body);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(await getRiderPresence(rider.id)).toBeNull();
  });

  it('rejects a malformed rider id', async () => {
    const res = await ping(rider, 'not-a-uuid', { lat: 1, lng: 1 });
    expect(res.status).toBe(400);
  });

  it('handles many riders pinging at the same time', async () => {
    const riders = await Promise.all(Array.from({ length: 20 }, () => createActor('RIDER')));
    const results = await Promise.all(
      riders.flatMap((r) =>
        [0, 1, 2].map((i) => ping(r, r.id, { lat: 23.36 + i * 0.001, lng: 85.33 })),
      ),
    );

    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(await redis.zcard(LAST_SEEN_KEY)).toBe(20);
  });
});

describe('GET /api/riders/:id/location', () => {
  it('reports ONLINE after a ping, and OFFLINE once the rider goes silent', async () => {
    await ping(rider, rider.id, { lat: 23.36, lng: 85.33 });
    const online = await request(app).get(`/api/riders/${rider.id}/location`).set(...bearer(rider));
    expect(online.body.status).toBe('ONLINE');

    await redis.zadd(LAST_SEEN_KEY, Date.now() - 61_000, rider.id);
    const offline = await request(app).get(`/api/riders/${rider.id}/location`).set(...bearer(admin));
    expect(offline.body.status).toBe('OFFLINE');
    expect(offline.body.lat).toBeCloseTo(23.36, 4);
  });

  it('reports OFFLINE for a rider who never pinged', async () => {
    const res = await request(app).get(`/api/riders/${rider.id}/location`).set(...bearer(rider));
    expect(res.body).toMatchObject({ status: 'OFFLINE', lat: null, lng: null });
  });

  it('is private to the rider and admins', async () => {
    const other = await request(app).get(`/api/riders/${rider.id}/location`).set(...bearer(otherRider));
    const cust = await request(app).get(`/api/riders/${rider.id}/location`).set(...bearer(customer));
    expect(other.status).toBe(403);
    expect(cust.status).toBe(403);
  });
});

describe('GET /health/ready', () => {
  it('reports ready when PostgreSQL and Redis answer', async () => {
    const res = await request(app).get('/health/ready');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('ready');
  });
});
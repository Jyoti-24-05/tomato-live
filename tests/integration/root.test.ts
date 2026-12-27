import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';
import { redis } from '../../src/lib/redis.js';

const app = createApp();

afterAll(async () => {
  await prisma.$disconnect();
  await redis.quit();
});

describe('GET /', () => {
  it('points visitors to the documentation instead of an error', async () => {
    const res = await request(app).get('/');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ name: 'Tomato Live API', docs: '/docs', health: '/health' });
  });
});
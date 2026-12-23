import jwt from 'jsonwebtoken';
import request from 'supertest';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { prisma } from '../../src/lib/prisma.js';
import { resetDb } from '../helpers/db.js';

const app = createApp();
const SECRET = 'test-secret-test-secret-test-secret-123456';

const customer = { email: 'Ada@Example.com', password: 'Secret123', name: 'Ada', role: 'CUSTOMER' };

beforeEach(resetDb);
afterAll(async () => {
  await resetDb();
  await prisma.$disconnect();
});

describe('POST /api/auth/register', () => {
  it('registers a customer and returns a token without the password hash', async () => {
    const res = await request(app).post('/api/auth/register').send(customer);

    expect(res.status).toBe(201);
    expect(res.body.token).toEqual(expect.any(String));
    expect(res.body.user).toMatchObject({ email: 'ada@example.com', role: 'CUSTOMER' });
    expect(JSON.stringify(res.body)).not.toContain('passwordHash');
    expect(await prisma.customer.count()).toBe(1);
  });

  it('registers a rider with default capacity 2', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({ email: 'r@example.com', password: 'Secret123', name: 'Rita', role: 'RIDER' });

    expect(res.status).toBe(201);
    const rider = await prisma.rider.findUnique({ where: { userId: res.body.user.id } });
    expect(rider).toMatchObject({ capacity: 2, activeLoad: 0 });
  });

  it('requires coordinates for a restaurant', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({ email: 'x@example.com', password: 'Secret123', name: 'Diner', role: 'RESTAURANT' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('does not allow public ADMIN registration', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({ ...customer, role: 'ADMIN' });

    expect(res.status).toBe(400);
  });

  it('rejects weak passwords', async () => {
    const res = await request(app)
      .post('/api/auth/register')
      .send({ ...customer, password: 'short' });

    expect(res.status).toBe(400);
  });

  it('rejects a duplicate email with 409', async () => {
    await request(app).post('/api/auth/register').send(customer);
    const res = await request(app)
      .post('/api/auth/register')
      .send({ ...customer, email: 'ada@example.com' });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('EMAIL_TAKEN');
  });
});

describe('POST /api/auth/login', () => {
  it('logs in with correct credentials', async () => {
    await request(app).post('/api/auth/register').send(customer);
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: 'ada@example.com', password: 'Secret123' });

    expect(res.status).toBe(200);
    expect(res.body.token).toEqual(expect.any(String));
  });

  it('gives the same 401 for a wrong password and an unknown email', async () => {
    await request(app).post('/api/auth/register').send(customer);
    const wrong = await request(app)
      .post('/api/auth/login')
      .send({ email: 'ada@example.com', password: 'Wrong12345' });
    const unknown = await request(app)
      .post('/api/auth/login')
      .send({ email: 'nobody@example.com', password: 'Secret123' });

    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body.error.message).toBe(unknown.body.error.message);
  });
});

describe('GET /api/auth/me', () => {
  it('rejects a missing token', async () => {
    const res = await request(app).get('/api/auth/me');
    expect(res.status).toBe(401);
  });

  it('rejects a garbage token', async () => {
    const res = await request(app).get('/api/auth/me').set('Authorization', 'Bearer nope');
    expect(res.status).toBe(401);
  });

  it('rejects an expired token', async () => {
    const reg = await request(app).post('/api/auth/register').send(customer);
    const expired = jwt.sign({ sub: reg.body.user.id, role: 'CUSTOMER' }, SECRET, {
      expiresIn: -10,
    });
    const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${expired}`);
    expect(res.status).toBe(401);
  });

  it('rejects an unsigned (alg none) token', async () => {
    const reg = await request(app).post('/api/auth/register').send(customer);
    const forged = jwt.sign({ sub: reg.body.user.id, role: 'ADMIN' }, '', { algorithm: 'none' });
    const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${forged}`);
    expect(res.status).toBe(401);
  });

  it('returns the profile for a valid token', async () => {
    const reg = await request(app).post('/api/auth/register').send(customer);
    const res = await request(app)
      .get('/api/auth/me')
      .set('Authorization', `Bearer ${reg.body.token}`);

    expect(res.status).toBe(200);
    expect(res.body.user.email).toBe('ada@example.com');
  });
});
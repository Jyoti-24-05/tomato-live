import SwaggerParser from '@apidevtools/swagger-parser';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { openApiSpec as openApiDocument } from '../../src/docs/spec.js';
import { prisma } from '../../src/lib/prisma.js';
import { redis } from '../../src/lib/redis.js';

const app = createApp();

afterAll(async () => {
  await prisma.$disconnect();
  await redis.quit();
});

interface Document {
  paths: Record<string, Record<string, unknown>>;
}
const doc = openApiDocument as unknown as Document;

/** The endpoints the assessment requires, with exact paths and methods. */
const REQUIRED: [string, string][] = [
  ['post', '/api/orders'],
  ['post', '/api/orders/{id}/status'],
  ['post', '/api/riders/{id}/location'],
  ['post', '/api/riders/{id}/offers/{offerId}/accept'],
  ['get', '/api/orders/{id}'],
  ['get', '/api/orders/{id}/track'],
  ['post', '/api/eval/actors'],
  ['get', '/api/riders/{id}/offers'],
  ['post', '/api/payments/webhook'],
  ['post', '/api/support/ask'],
];

describe('API documentation', () => {
  it('serves the interactive page at /docs', async () => {
    const res = await request(app).get('/docs/');

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.text).toContain('swagger-ui');
  });

  it('also answers at /docs without the trailing slash', async () => {
    const res = await request(app).get('/docs');

    expect([200, 301, 302]).toContain(res.status);
    if (res.status !== 200) {
      const followed = await request(app).get(res.headers.location as string);
      expect(followed.status).toBe(200);
    }
  });

  it('serves the raw document at /docs.json', async () => {
    const res = await request(app).get('/docs.json');

    expect(res.status).toBe(200);
    expect(res.body.openapi).toBe('3.0.3');
  });

  it('is a valid OpenAPI document', async () => {
    const copy = JSON.parse(JSON.stringify(openApiDocument));
    await expect(SwaggerParser.validate(copy)).resolves.toBeDefined();
  });

  it.each(REQUIRED)('documents the required endpoint %s %s', (method, path) => {
    expect(doc.paths[path]?.[method]).toBeDefined();
  });

  it('only documents routes that really exist', async () => {
    const uuid = '3f2b9c1e-8d4a-4b6e-9f0a-1c2d3e4f5a6b';
    for (const [path, operations] of Object.entries(doc.paths)) {
      for (const method of Object.keys(operations)) {
        const url = path.replace('{id}', uuid).replace('{offerId}', uuid);
        const res = await request(app)[method as 'get' | 'post'](url).send({});
        // A missing route answers NOT_FOUND; real routes answer with auth, validation or domain errors.
        expect(res.body?.error?.code, `${method.toUpperCase()} ${path}`).not.toBe('NOT_FOUND');
      }
    }
  });
});
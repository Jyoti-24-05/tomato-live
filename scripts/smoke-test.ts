import 'dotenv/config';
import { signWebhook } from '../src/modules/payments/webhook-signature.js';

/*
 * End-to-end check of a running deployment, using only its public HTTP API.
 *   npx tsx scripts/smoke-test.ts https://your-service.onrender.com
 * Needs ENABLE_EVAL_HOOKS=true on the target. The webhook secret defaults to the
 * documented test secret; override it with WEBHOOK_SECRET_FOR_SMOKE if yours differs.
 */

const base = (process.argv[2] ?? `http://localhost:${process.env.PORT ?? '3000'}`).replace(/\/$/, '');
const secret = process.env.WEBHOOK_SECRET_FOR_SMOKE ?? 'whsec_aiopen_r2_test';
// Each run uses its own spot, so riders left online by an earlier run (they stay online for
// 60 seconds) are too far away to be offered this run's order.
const near = {
  lat: Math.round((23.36 + (Math.random() - 0.5) * 0.6) * 1e5) / 1e5,
  lng: Math.round((85.33 + (Math.random() - 0.5) * 0.6) * 1e5) / 1e5,
};

interface Actor {
  id: string;
  token: string;
}

let failures = 0;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function call<T = Record<string, unknown>>(
  method: string,
  path: string,
  token?: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: T }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token && { Authorization: `Bearer ${token}` }),
      ...extraHeaders,
    },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : {}) as T };
}

async function step(name: string, run: () => Promise<string | void>): Promise<void> {
  const started = Date.now();
  try {
    const detail = await run();
    console.log(`PASS  ${name} (${Date.now() - started} ms)${detail ? ` - ${detail}` : ''}`);
  } catch (error) {
    failures += 1;
    console.log(`FAIL  ${name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** Reads server-sent events in the background and lets the script wait for one. */
function openStream(path: string, token: string) {
  const events: { event: string; data: Record<string, unknown> }[] = [];
  const controller = new AbortController();
  void (async () => {
    try {
      const response = await fetch(`${base}${path}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: controller.signal,
      });
      const reader = response.body?.getReader();
      if (!reader) return;
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          boundary = buffer.indexOf('\n\n');
          const event = /^event: (.*)$/m.exec(block)?.[1];
          const data = /^data: (.*)$/m.exec(block)?.[1];
          if (event && data) events.push({ event, data: JSON.parse(data) as Record<string, unknown> });
        }
      }
    } catch {
      // closed by the script
    }
  })();
  return {
    events,
    waitFor: async (predicate: (e: { event: string; data: Record<string, unknown> }) => boolean, ms = 8_000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const found = events.find(predicate);
        if (found) return found;
        await sleep(50);
      }
      throw new Error(`event not received within ${ms} ms (got: ${events.map((e) => e.event).join(', ') || 'nothing'})`);
    },
    close: () => controller.abort(),
  };
}

async function main(): Promise<void> {
  console.log(`Smoke test against ${base}\n`);
  let customer!: Actor;
  let restaurant!: Actor;
  let riderNear!: Actor;
  let riderFar!: Actor;
  let orderId = '';
  let offerId = '';

  await step('liveness /health', async () => {
    const res = await call('GET', '/health');
    expect(res.status === 200, `status ${res.status}`);
  });

  await step('readiness /health/ready (database + Redis)', async () => {
    const res = await call('GET', '/health/ready');
    expect(res.status === 200, `status ${res.status}`);
  });

  await step('API documentation at /docs', async () => {
    const response = await fetch(`${base}/docs/`);
    expect(response.status === 200, `status ${response.status} (add /docs in a later phase if missing)`);
  });

  await step('create test actors', async () => {
    const res = await call<{
      riders: Actor[];
      restaurants: Actor[];
      customers: Actor[];
    }>('POST', '/api/eval/actors', undefined, {
      riders: 2,
      restaurants: 1,
      customers: 1,
      near,
      rider_capacity: 2,
    });
    expect(res.status === 201 || res.status === 200, `status ${res.status} (is ENABLE_EVAL_HOOKS=true?)`);
    [riderNear, riderFar] = res.body.riders as [Actor, Actor];
    restaurant = res.body.restaurants[0] as Actor;
    customer = res.body.customers[0] as Actor;
  });

  await step('riders send location pings', async () => {
    const a = await call('POST', `/api/riders/${riderNear.id}/location`, riderNear.token, { lat: near.lat + 0.005, lng: near.lng });
    const b = await call('POST', `/api/riders/${riderFar.id}/location`, riderFar.token, { lat: near.lat + 0.03, lng: near.lng });
    expect(a.status === 200 && b.status === 200, `statuses ${a.status}/${b.status}`);
  });

  await step('order creation is idempotent', async () => {
    const body = { restaurant_id: restaurant.id, items: [{ name: 'Smoke Thali', quantity: 2, price: 75 }] };
    const headers = { 'Idempotency-Key': `smoke-${Date.now()}` };
    const first = await call<{ id: string; status: string; total: number }>('POST', '/api/orders', customer.token, body, headers);
    const second = await call<{ id: string }>('POST', '/api/orders', customer.token, body, headers);
    expect(first.status === 201, `status ${first.status}`);
    expect(first.body.status === 'PLACED' && first.body.total === 150, 'unexpected order body');
    expect(second.body.id === first.body.id, 'repeat created a different order');
    orderId = first.body.id;
  });

  const stream = (() => {
    // Opened before payment so the customer sees every later change.
    return { current: undefined as ReturnType<typeof openStream> | undefined };
  })();

  await step('customer opens the live tracking stream', async () => {
    stream.current = openStream(`/api/orders/${orderId}/track`, customer.token);
    const snapshot = await stream.current.waitFor((e) => e.event === 'snapshot');
    expect(snapshot.data.status === 'PLACED', `status ${String(snapshot.data.status)}`);
  });

  await step('signed payment webhook accepts the order; a replay is ignored', async () => {
    const raw = JSON.stringify({ id: `evt_smoke_${Date.now()}`, type: 'payment.succeeded', data: { order_id: orderId, amount: 150 } });
    const send = (signature: string) =>
      fetch(`${base}/api/payments/webhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Signature': signature },
        body: raw,
      });
    const forged = await send(signWebhook('whsec_wrong', raw));
    const first = await send(signWebhook(secret, raw));
    const replay = await send(signWebhook(secret, raw));
    expect(forged.status === 401, `forged signature got ${forged.status}`);
    expect(first.status === 200, `status ${first.status}`);
    expect(((await replay.json()) as { duplicate?: boolean }).duplicate === true, 'replay was not flagged');
    await stream.current?.waitFor((e) => e.event === 'status' && e.data.status === 'ACCEPTED');
  });

  await step('restaurant marks READY and the nearest rider gets an offer', async () => {
    const ready = await call('POST', `/api/orders/${orderId}/status`, restaurant.token, { status: 'READY' });
    expect(ready.status === 200, `status ${ready.status}`);
    const started = Date.now();
    for (;;) {
      const res = await call<{ offers: { offer_id: string; order_id: string }[] }>('GET', `/api/riders/${riderNear.id}/offers`, riderNear.token);
      const offer = res.body.offers[0];
      if (offer) {
        offerId = offer.offer_id;
        expect(offer.order_id === orderId, 'offer is for another order');
        const farOffers = await call<{ offers: unknown[] }>('GET', `/api/riders/${riderFar.id}/offers`, riderFar.token);
        expect(farOffers.body.offers.length === 0, 'the farther rider was offered the order too');
        return `offer after ${Date.now() - started} ms`;
      }
      expect(Date.now() - started < 15_000, 'no offer within 15 s (is the worker running?)');
      await sleep(250);
    }
  });

  await step('rider accepts and the customer sees the rider with an ETA', async () => {
    const accepted = await call('POST', `/api/riders/${riderNear.id}/offers/${offerId}/accept`, riderNear.token);
    expect(accepted.status === 200, `status ${accepted.status}`);
    // A real rider keeps pinging; keep pinging until the customer's stream shows it.
    let event: { event: string; data: Record<string, unknown> } | undefined;
    for (let attempt = 0; attempt < 16 && !event; attempt += 1) {
      await call('POST', `/api/riders/${riderNear.id}/location`, riderNear.token, {
        lat: near.lat + 0.004 - attempt * 0.0001,
        lng: near.lng,
      });
      event = stream.current?.events.find((e) => e.event === 'location' && typeof e.data.eta_seconds === 'number');
      if (!event) await sleep(500);
    }
    expect(event, 'no location event with an ETA reached the customer');
    return `ETA ${String(event?.data.eta_seconds)} s`;
  });

  await step('pickup, delivery and end of stream', async () => {
    const pickedUp = await call('POST', `/api/orders/${orderId}/status`, riderNear.token, { status: 'PICKED_UP' });
    const delivered = await call('POST', `/api/orders/${orderId}/status`, riderNear.token, { status: 'DELIVERED' });
    expect(pickedUp.status === 200 && delivered.status === 200, `statuses ${pickedUp.status}/${delivered.status}`);
    await stream.current?.waitFor((e) => e.event === 'end');
  });

  stream.current?.close();
  console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
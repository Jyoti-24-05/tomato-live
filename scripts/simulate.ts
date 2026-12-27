import 'dotenv/config';
import { parseArgs } from 'node:util';
import { signWebhook } from '../src/modules/payments/webhook-signature.js';

/*
 * Load simulator. Creates riders who move and send pings, restaurants that
 * prepare orders, and customers who place them, then reports how dispatch did.
 *
 *   npx tsx scripts/simulate.ts --url https://your-service.onrender.com
 *
 * Needs ENABLE_EVAL_HOOKS=true on the target. Some riders ignore some offers on
 * purpose, so offers time out after 30 seconds and move on to the next rider.
 */

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: `http://localhost:${process.env.PORT ?? '3000'}` },
    orders: { type: 'string', default: '200' },
    riders: { type: 'string', default: '100' },
    restaurants: { type: 'string', default: '5' },
    customers: { type: 'string', default: '20' },
    capacity: { type: 'string', default: '2' },
    'spawn-seconds': { type: 'string', default: '30' },
    'ping-ms': { type: 'string', default: '5000' },
    'poll-ms': { type: 'string', default: '1000' },
    'ignore-rate': { type: 'string', default: '0.1' },
    'timeout-seconds': { type: 'string', default: '240' },
  },
});

const base = (values.url as string).replace(/\/$/, '');
const secret = process.env.WEBHOOK_SECRET_FOR_SMOKE ?? 'whsec_aiopen_r2_test';
const cfg = {
  orders: Number(values.orders),
  riders: Number(values.riders),
  restaurants: Number(values.restaurants),
  customers: Number(values.customers),
  capacity: Number(values.capacity),
  spawnMs: Number(values['spawn-seconds']) * 1000,
  pingMs: Number(values['ping-ms']),
  pollMs: Number(values['poll-ms']),
  ignoreRate: Number(values['ignore-rate']),
  timeoutMs: Number(values['timeout-seconds']) * 1000,
};

// A random spot per run, so riders left online by an earlier run are too far away to matter.
const near = {
  lat: Math.round((23.36 + (Math.random() - 0.5) * 0.6) * 1e5) / 1e5,
  lng: Math.round((85.33 + (Math.random() - 0.5) * 0.6) * 1e5) / 1e5,
};

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const between = (min: number, max: number): number => min + Math.random() * (max - min);

interface Actor {
  id: string;
  token: string;
}

const httpStats = { ok: 0, client: 0, server: 0, network: 0 };
const statusCounts = new Map<string, number>();

async function api(
  method: string,
  path: string,
  token?: string,
  body?: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  try {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }), ...headers },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    if (response.status < 300) httpStats.ok += 1;
    else if (response.status < 500) httpStats.client += 1;
    else httpStats.server += 1;
    if (response.status >= 400) {
            const code = (() => {
        try {
          return (JSON.parse(text) as { error?: { code?: string } }).error?.code ?? '';
        } catch {
          return '';
        }
      })();
      const key = `${method} ${path.replace(/[0-9a-f-]{36}/g, ':id')} -> ${response.status} ${code}`.trim();
      statusCounts.set(key, (statusCounts.get(key) ?? 0) + 1);
    }
    return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
  } catch {
    httpStats.network += 1;
    return { status: 0, body: {} };
  }
}

interface OrderRecord {
  index: number;
  id: string;
  customer: Actor;
  readyAt: number;
  firstOfferAt: number | null;
  acceptedAt: number | null;
  acceptedBy: Set<string>;
  deliveredAt: number | null;
  done: () => void;
  finished: Promise<void>;
  failure: string | null;
}

const orders = new Map<string, OrderRecord>();
const counters = { offersSeen: 0, offersIgnored: 0, accepted: 0, acceptRejected: 0, created: 0 };
let running = true;

class SimRider {
  lat: number;
  lng: number;
  carrying = 0;
  maxCarrying = 0;
  private readonly handled = new Set<string>();

  constructor(
    readonly actor: Actor,
    start: { lat: number; lng: number },
  ) {
    this.lat = start.lat;
    this.lng = start.lng;
  }

  start(): void {
    void this.pingLoop();
    void this.pollLoop();
  }

  private async pingLoop(): Promise<void> {
    await sleep(Math.random() * cfg.pingMs);
    while (running) {
      this.lat += between(-0.0004, 0.0004);
      this.lng += between(-0.0004, 0.0004);
      await api('POST', `/api/riders/${this.actor.id}/location`, this.actor.token, { lat: this.lat, lng: this.lng });
      await sleep(cfg.pingMs);
    }
  }

  private async pollLoop(): Promise<void> {
    await sleep(Math.random() * cfg.pollMs);
    while (running) {
      const res = await api('GET', `/api/riders/${this.actor.id}/offers`, this.actor.token);
      const offers = (res.body.offers ?? []) as { offer_id: string; order_id: string }[];
      for (const offer of offers) {
        if (this.handled.has(offer.offer_id)) continue;
        this.handled.add(offer.offer_id);
        counters.offersSeen += 1;

        const record = orders.get(offer.order_id);
        if (record && record.firstOfferAt === null) record.firstOfferAt = Date.now();

        if (Math.random() < cfg.ignoreRate) {
          counters.offersIgnored += 1; // never answered: it expires after 30 s
          continue;
        }
        void this.handleOffer(offer.offer_id, offer.order_id);
      }
      await sleep(cfg.pollMs);
    }
  }

  private async handleOffer(offerId: string, orderId: string): Promise<void> {
    await sleep(between(500, 4_000)); // the rider thinks about it
    const res = await api('POST', `/api/riders/${this.actor.id}/offers/${offerId}/accept`, this.actor.token);
    if (res.status !== 200) {
      counters.acceptRejected += 1;
      return;
    }
    const record = orders.get(orderId);
    if (!record) return;
    if (res.body.already_accepted !== true) {
      counters.accepted += 1;
      record.acceptedBy.add(this.actor.id);
      record.acceptedAt = Date.now();
      this.carrying += 1;
      this.maxCarrying = Math.max(this.maxCarrying, this.carrying);
    }

    await sleep(between(1_500, 4_000)); // walk to the restaurant
    const pickup = await api('POST', `/api/orders/${orderId}/status`, this.actor.token, { status: 'PICKED_UP' });
    if (pickup.status !== 200) {
      record.failure = `pickup failed with ${pickup.status}`;
      this.carrying -= 1;
      record.done();
      return;
    }
    await sleep(between(2_000, 6_000)); // ride to the customer
    const delivered = await api('POST', `/api/orders/${orderId}/status`, this.actor.token, { status: 'DELIVERED' });
    this.carrying -= 1;
    if (delivered.status === 200) record.deliveredAt = Date.now();
    else record.failure = `delivery failed with ${delivered.status}`;
    record.done();
  }
}

async function placeOrder(index: number, customer: Actor, restaurant: Actor): Promise<void> {
  const total = 150;
  const created = await api(
    'POST',
    '/api/orders',
    customer.token,
    { restaurant_id: restaurant.id, items: [{ name: 'Simulated thali', quantity: 1, price: total }] },
    { 'Idempotency-Key': `sim-${Date.now()}-${index}-${Math.random()}` },
  );
  if (created.status !== 201) return;
  const id = created.body.id as string;

  let done!: () => void;
  const finished = new Promise<void>((resolve) => (done = resolve));
  const record: OrderRecord = {
    index,
    id,
    customer,
    readyAt: 0,
    firstOfferAt: null,
    acceptedAt: null,
    acceptedBy: new Set(),
    deliveredAt: null,
    done,
    finished,
    failure: null,
  };
  orders.set(id, record);
  counters.created += 1;

  const raw = JSON.stringify({ id: `evt_sim_${id}`, type: 'payment.succeeded', data: { order_id: id, amount: total } });
  const paid = await fetch(`${base}/api/payments/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Signature': signWebhook(secret, raw) },
    body: raw,
  }).catch(() => null);
  if (!paid || paid.status !== 200) {
    record.failure = `payment webhook failed with ${paid?.status ?? 'no response'}`;
    done();
    return;
  }

  await sleep(between(1_000, 4_000)); // the kitchen prepares the order
  record.readyAt = Date.now();
  const ready = await api('POST', `/api/orders/${id}/status`, restaurant.token, { status: 'READY' });
  if (ready.status !== 200) {
    record.failure = `READY failed with ${ready.status}`;
    done();
  }
}

const percentile = (sorted: number[], p: number): number =>
  sorted.length === 0 ? 0 : (sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] as number);
const stats = (values: number[]): string => {
  const sorted = [...values].sort((a, b) => a - b);
  return `p50 ${(percentile(sorted, 0.5) / 1000).toFixed(1)} s   p95 ${(percentile(sorted, 0.95) / 1000).toFixed(1)} s   max ${((sorted.at(-1) ?? 0) / 1000).toFixed(1)} s   (n=${sorted.length})`;
};

async function main(): Promise<void> {
  console.log(`Simulating ${cfg.orders} orders and ${cfg.riders} riders against ${base}`);
  console.log(`Area: ${near.lat}, ${near.lng}; riders ignore ${Math.round(cfg.ignoreRate * 100)}% of offers on purpose\n`);

  const setup = await api('POST', '/api/eval/actors', undefined, {
    riders: cfg.riders,
    restaurants: cfg.restaurants,
    customers: cfg.customers,
    near,
    rider_capacity: cfg.capacity,
  });
  if (setup.status !== 201 && setup.status !== 200) {
    console.error(`Could not create test accounts (status ${setup.status}). Is ENABLE_EVAL_HOOKS=true on the target?`);
    process.exit(1);
  }
  const actors = setup.body as unknown as { riders: Actor[]; restaurants: Actor[]; customers: Actor[] };

  const riders = actors.riders.map(
    (actor) => new SimRider(actor, { lat: near.lat + between(-0.02, 0.02), lng: near.lng + between(-0.02, 0.02) }),
  );
  riders.forEach((rider) => rider.start());
  await sleep(Math.min(cfg.pingMs, 6_000) + 500); // every rider has pinged at least once

  const started = Date.now();
  const spawns: Promise<void>[] = [];
  for (let i = 0; i < cfg.orders; i += 1) {
    const customer = actors.customers[i % actors.customers.length] as Actor;
    const restaurant = actors.restaurants[i % actors.restaurants.length] as Actor;
    spawns.push(
      sleep((i / cfg.orders) * cfg.spawnMs + Math.random() * 500).then(() => placeOrder(i, customer, restaurant)),
    );
  }

  const progress = setInterval(() => {
    const delivered = [...orders.values()].filter((o) => o.deliveredAt).length;
    console.log(`  ${Math.round((Date.now() - started) / 1000)} s: created ${counters.created}, delivered ${delivered}, offers seen ${counters.offersSeen}`);
  }, 10_000);

  await Promise.all(spawns);
  await Promise.race([
    Promise.all([...orders.values()].map((o) => o.finished)),
    sleep(cfg.timeoutMs).then(() => {
      for (const o of orders.values()) if (!o.deliveredAt && !o.failure) o.failure = 'timed out';
    }),
  ]);
  clearInterval(progress);
  running = false;
  const seconds = (Date.now() - started) / 1000;

  // Check the final state of every order from the customer's side.
  let wrongState = 0;
  await Promise.all(
    [...orders.values()].map(async (order) => {
      const res = await api('GET', `/api/orders/${order.id}`, order.customer.token);
      const riderId = res.body.rider_id as string | null;
      const expectedRider = [...order.acceptedBy][0];
      if (order.deliveredAt && (res.body.status !== 'DELIVERED' || riderId !== expectedRider)) wrongState += 1;
    }),
  );

  const all = [...orders.values()];
  const delivered = all.filter((o) => o.deliveredAt);
  const failed = all.filter((o) => !o.deliveredAt);
  const doubleAssigned = all.filter((o) => o.acceptedBy.size > 1).length;
  const maxCarrying = Math.max(0, ...riders.map((r) => r.maxCarrying));
  const overCapacity = riders.filter((r) => r.maxCarrying > cfg.capacity).length;

  console.log('\n=== Results ===');
  console.log(`Orders: ${counters.created} created, ${delivered.length} delivered, ${failed.length} not delivered (${seconds.toFixed(0)} s total)`);
  console.log(`READY -> first offer seen:  ${stats(all.filter((o) => o.firstOfferAt).map((o) => (o.firstOfferAt as number) - o.readyAt))}`);
  console.log(`READY -> accepted:          ${stats(all.filter((o) => o.acceptedAt).map((o) => (o.acceptedAt as number) - o.readyAt))}`);
  console.log(`READY -> delivered:         ${stats(delivered.map((o) => (o.deliveredAt as number) - o.readyAt))}`);
  console.log(`Offers: ${counters.offersSeen} seen, ${counters.offersIgnored} ignored on purpose, ${counters.accepted} accepted, ${counters.acceptRejected} accept attempts rejected (expired or taken)`);
  console.log(`Most orders one rider carried at once: ${maxCarrying} (capacity ${cfg.capacity}); riders over capacity: ${overCapacity}`);
  console.log(`Orders accepted by more than one rider: ${doubleAssigned}; orders in a wrong final state: ${wrongState}`);
  console.log(`HTTP: ${httpStats.ok} ok, ${httpStats.client} 4xx, ${httpStats.server} 5xx, ${httpStats.network} network errors`);
  if (statusCounts.size > 0) {
    console.log('Errors by request:');
    for (const [key, count] of [...statusCounts].sort((a, b) => b[1] - a[1]).slice(0, 8)) console.log(`  ${count} x ${key}`);
  }
  for (const order of failed.slice(0, 5)) console.log(`Not delivered: order ${order.id.slice(0, 8)}... ${order.failure ?? 'unknown reason'}`);

  const pass = failed.length === 0 && doubleAssigned === 0 && overCapacity === 0 && wrongState === 0 && httpStats.server === 0;
  console.log(pass ? '\nRESULT: PASS' : '\nRESULT: FAIL');
  process.exit(pass ? 0 : 1);
}

void main();
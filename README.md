# Tomato Live: Order Dispatch and Live Tracking Backend

A backend for a food-delivery service handling about 50,000 orders a day in one city. When a restaurant marks an order **READY**, the nearest available rider is offered it within seconds. No order is ever assigned to two riders, no rider ever carries more than their capacity, offers expire after 30 seconds and move to the next rider, and customers follow their rider live with an ETA.

- **Live deployment:** https://tomato-live-zd85.onrender.com
- **Interactive API docs:** https://tomato-live-zd85.onrender.com/docs
- **Architecture notes:** [ARCHITECTURE.md](ARCHITECTURE.md)

> The deployment runs on free hosting tiers. A service that has been idle for 15 minutes sleeps, so the first request after a pause can take up to a minute. Open `/health` first to wake it.

## Features

| Area | What it does |
|---|---|
| **Auth (M1)** | Roles CUSTOMER, RESTAURANT, RIDER, ADMIN. JWT (HS256), bcrypt passwords, role middleware, ownership checks, Zod validation, one error format. |
| **Orders (M2)** | State machine PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED with explicit cancellation rules. Creation is idempotent through the `Idempotency-Key` header. |
| **Rider location (M3)** | Pings every 5 seconds go to Redis GEO only (no PostgreSQL write). A rider silent for more than 60 seconds is OFFLINE. |
| **Dispatch (M4)** | Asynchronous: READY queues a BullMQ job. The worker offers the order to the nearest eligible rider for 30 seconds, then moves to the next. Safe under parallel dispatch. |
| **Live tracking (M5)** | `GET /api/orders/:id/track` is a Server-Sent Events stream with rider location, status, ETA and a timestamp. |
| **Payments (M6)** | Mock provider sends a signed webhook. HMAC-SHA256 over the raw body, timestamp window, replay protection, idempotent processing, amount check. Only a verified payment accepts the order. |
| **AI support (M7)** | `POST /api/support/ask` answers "where is my order?" and "why is it late?" with a Gemini assistant that can only learn facts through database tools. Answers that the data does not support are replaced by a fixed-wording answer. |
| **Delay classification (M7)** | `RESTAURANT_PREPARATION`, `RIDER_UNAVAILABLE`, `DISPATCH_DELAY`, `RIDER_TRAVEL`, `PAYMENT_DELAY`, `UNKNOWN`, each with evidence from recorded data (admin endpoints). |
| **Operations** | Structured logs (Pino), `/health` and `/health/ready`, per-user rate limit on the support endpoint, OpenAPI docs. |

## Technology

TypeScript, Node.js 24, Express 5, PostgreSQL 17 with Prisma 7, Redis (ioredis) for GEO and pub/sub, BullMQ 5 for the queue, JWT, Zod 4, bcrypt, Pino, Vitest and Supertest, Swagger UI, Docker. Hosting: Render (API and worker, Redis-compatible Key Value) and Neon (PostgreSQL). The AI uses Google Gemini through its HTTP API.

## Run it locally (Windows PowerShell)

You need Node.js 22.12 or newer (24 recommended), Git and Docker Desktop.

```powershell
git clone https://github.com/Jyoti-24-05/tomato-live.git
cd tomato-live
npm install
Copy-Item .env.example .env
docker compose up -d          # PostgreSQL on port 5434, Redis on port 6379
npm run db:deploy             # apply database migrations
npm run db:seed               # demo accounts (see "Test logins")
npm run dev                   # API and dispatch worker on http://localhost:3000
```

Then open http://localhost:3000/docs.

### Environment variables

| Variable | Default | Meaning |
|---|---|---|
| `DATABASE_URL` | none (required) | PostgreSQL connection string |
| `REDIS_URL` | none (required) | Redis connection string |
| `JWT_SECRET` | none (required) | At least 32 characters |
| `PAYMENT_WEBHOOK_SECRET` | none (required) | Webhook signing secret. The deployment uses `whsec_aiopen_r2_test` |
| `PORT` | 3000 | HTTP port |
| `NODE_ENV` | development | `development`, `test` or `production` |
| `LOG_LEVEL` | info | Pino log level |
| `CORS_ORIGIN` | `*` | Allowed origin(s), comma separated |
| `JWT_EXPIRES_IN_SECONDS` | 604800 | Token lifetime |
| `BCRYPT_ROUNDS` | 10 | Password hashing cost |
| `WEBHOOK_TOLERANCE_SECONDS` | 300 | Allowed clock difference for webhook timestamps |
| `RIDER_OFFLINE_SECONDS` | 60 | Silence after which a rider is OFFLINE |
| `DISPATCH_RADIUS_KM` | 5 | Search radius around the restaurant |
| `OFFER_TTL_SECONDS` | 30 | How long a rider has to accept |
| `MAINTENANCE_INTERVAL_SECONDS` | 5 | Self-healing sweep interval |
| `DISPATCH_CONCURRENCY` | 10 | Jobs one worker runs at once |
| `RUN_WORKER` | true | Run the dispatch worker inside the API process |
| `ENABLE_EVAL_HOOKS` | false | Exposes `POST /api/eval/actors` (see below) |
| `LLM_PROVIDER` | gemini | `gemini` or `none` |
| `LLM_API_KEY` | empty | Gemini key. With no key, support answers come from the database only |
| `LLM_MODEL` | gemini-2.5-flash | Gemini model name |
| `LLM_TIMEOUT_MS` | 10000 | Time allowed per model call |
| `SUPPORT_RATE_LIMIT_PER_MINUTE` | 10 | Questions per customer per minute |

Never commit real secrets. `.env` is git-ignored; keep `LLM_API_KEY` in `.env` and in the hosting dashboard only.

## Test logins

After `npm run db:seed` (password for all: `Demo12345`):

| Role | Email |
|---|---|
| Admin | admin@tomato.test |
| Customer | customer@tomato.test |
| Restaurant | restaurant@tomato.test |
| Rider | rider@tomato.test |

Log in with `POST /api/auth/login` and send the returned token as `Authorization: Bearer <token>`.

**Automated test accounts.** When `ENABLE_EVAL_HOOKS=true` (it is on in the deployment), `POST /api/eval/actors` creates riders, restaurants and customers and returns a token for each:

```json
{ "riders": 10, "restaurants": 5, "customers": 10, "near": { "lat": 23.36, "lng": 85.33 }, "rider_capacity": 2 }
```

Turn this flag off when evaluation is over, because it creates accounts without a login.


## Simulator

`scripts/simulate.ts` creates 100 moving riders (capacity 2) who ping every 5 seconds, 5 restaurants and 20 customers, then places 200 orders over 30 seconds. Riders ignore 10% of offers on purpose, so those offers time out after 30 seconds and move on to the next rider.

```powershell
npx tsx scripts/simulate.ts --url https://tomato-live-zd85.onrender.com
```

It reports delivery success, latency percentiles, and checks that no order was accepted by two riders and no rider carried more than their capacity. A run on a development machine, against a production-mode build with the real worker:

| Measure | Result |
|---|---|
| Orders delivered | 200 of 200 |
| READY to first offer seen | p50 0.5 s, p95 1.0 s, max 1.1 s |
| READY to accepted | p50 3.0 s, p95 33.3 s, max 63.7 s (includes 19 offers ignored on purpose, each costing 30 s) |
| Orders accepted by more than one rider | 0 |
| Riders over capacity | 0 |
| HTTP errors (4xx, 5xx, network) | 0 |


## API overview

Full details, schemas and examples are in `/docs` (OpenAPI 3).

| Method and path | Who | Purpose |
|---|---|---|
| `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me` | anyone / logged in | Accounts |
| `POST /api/orders` | customer | Place an order. Requires `Idempotency-Key` |
| `GET /api/orders/:id` | customer, restaurant, assigned rider, admin | Read an order (`id`, `status`, `total`, ...) |
| `POST /api/orders/:id/status` | restaurant, rider, customer, admin (by transition) | Change status |
| `GET /api/orders/:id/track` | same as above | Live tracking (SSE) |
| `POST /api/riders/:id/location` | the rider | Location ping |
| `GET /api/riders/:id/location` | the rider, admin | Last location and ONLINE/OFFLINE |
| `GET /api/riders/:id/offers` | the rider, admin | `{ "offers": [{ "offer_id", "order_id" }] }` |
| `POST /api/riders/:id/offers/:offerId/accept` | the rider | Accept an offer |
| `POST /api/payments/webhook` | payment provider | Signed webhook |
| `POST /api/support/ask` | customer | Support assistant |
| `GET /api/admin/orders/:id/delay`, `GET /api/admin/delays` | admin | Delay classification |
| `GET /api/restaurants`, `GET /api/restaurants/me/orders` | logged in / restaurant | Browse, order queue |
| `POST /api/eval/actors` | none (flag) | Test accounts |
| `GET /health`, `GET /health/ready` | none | Liveness, readiness |

Request body for orders: `{ "restaurant_id": "<uuid>", "items": [{ "name": "Biryani", "quantity": 2, "price": 150 }] }`. Money is an integer in the smallest currency unit. Instead of `items`, a single positive integer `total` is also accepted.

### Live tracking

```powershell
curl.exe -N -H "Authorization: Bearer <customer token>" https://tomato-live-zd85.onrender.com/api/orders/<order id>/track
```

Events: `snapshot` (first), `location`, `status`, and `end` (the order finished; close the stream). Every event carries the full state: `status`, `rider_id`, `rider_location`, `lat`, `lng`, `eta_seconds`, `eta_minutes`, `updated_at`. `eta_seconds` is `null` whenever an estimate would be a guess (no rider yet, location out of date, order finished). Browsers' built-in `EventSource` cannot send an `Authorization` header, so use `fetch` streaming.

### Payment webhook

`X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. To send a correctly signed event from your machine:

```powershell
npm run webhook:send -- --order <order id> --amount <order total> --url https://tomato-live-zd85.onrender.com
```

A forged or stale signature is rejected (401), a wrong amount returns 422, and a repeated event id returns 200 with `"duplicate": true` and changes nothing.

## Tests

```powershell
docker compose up -d
npm run db:migrate:test       # once: migrates the separate test database
npm run typecheck
npm test
```

**245 automated tests in 21 files** (6 unit, 15 integration). The integration tests use real PostgreSQL and Redis, a real BullMQ worker and real HTTP streaming, not mocks. They cover:

- authentication, roles, validation, ownership;
- the state machine, cancellations, idempotent order creation (including 8 simultaneous requests with one key);
- webhook signatures, forged and stale requests, replays, amount mismatches, parallel events;
- rider locations, offline detection, geo search, capacity filtering;
- dispatch races: one order dispatched 12 times at once, six orders competing for one free slot, an offer accepted after 30 seconds, accept racing expiry, duplicate jobs, riders going offline;
- a randomized race run (20 riders, 60 orders) that checks five invariants after every step, and a **100 riders / 300 orders** scenario with zero double assignments and zero capacity violations;
- the live worker end to end, SSE tracking, the documentation, the support assistant (ownership, tool results, invented numbers, model failures).

`scripts/smoke-test.ts` runs the full flow against any running deployment using only its public API:

```powershell
npx tsx scripts/smoke-test.ts https://tomato-live-zd85.onrender.com
```

It checks health, docs, test actors, pings, an idempotent order, a forged and a valid webhook, a replay, READY, the offer to the nearest rider (and its latency), accept, live tracking with ETA, pickup, delivery and the end of the stream.

## Deployment

The API and the dispatch worker run in one Docker container on Render. Migrations are applied when the container starts. PostgreSQL is on Neon and Redis on Render Key Value, with `noeviction` so queue data is never evicted. `render.yaml` describes the whole setup. Pushing to `main` redeploys.

## Feature status

| Requirement | Status |
|---|---|
| M1 Auth and roles | Done |
| M2 Order state machine, idempotent creation | Done |
| M3 Rider locations in Redis GEO, 60 s offline | Done |
| M4 Asynchronous dispatch, 30 s offers, race safety | Done |
| M5 Live tracking with ETA (SSE) | Done |
| M6 Signed, idempotent payment webhook | Done |
| M7 AI support and delay classification | Done. The Gemini path is tested against a stand-in server that checks the request format. Answers carry `source: "ai"` or `"database_fallback"` |
| G1 Dispatch race tests | Done |
| G2 Simulator (200 orders, 100 moving riders) | Done: `scripts/simulate.ts` |
| Bonus: rate limiting | Only on the support endpoint |
| Bonus: two-order batching, surge-aware dispatch | Not implemented |

## Known limitations

- Load behaviour is measured only in tests: the 300-order burst finished in about 47 seconds on a shared development machine. The 50,000 orders a day target has not been load tested.
- ETA is straight-line distance × 1.3 at 25 km/h, not a routing engine.
- Delay thresholds (payment 2 min, preparation 20, dispatch 2, pickup 15, travel 30) are assumptions in one constants object.
- A rider who goes offline after accepting keeps the order; only unaccepted offers are withdrawn.
- Redis on the free tier is not persistent. Locations return with the next ping, and the maintenance sweep rebuilds lost queue jobs from PostgreSQL, but a restart can delay offers by a few seconds.
- There is no password reset, no refresh token and no admin signup (admins come from the seed script).
- Idempotency records are kept forever; a cleanup job would be needed in production.
- When the AI is enabled, the customer's question and that one order's facts are sent to Google's Gemini API.

## Project structure

```
src/
  app.ts, server.ts, worker.ts      Express app, entry points
  config/                           validated environment, logger
  lib/                              Prisma, Redis, errors, JWT, passwords
  middleware/                       auth, validation, errors, rate limit
  modules/
    auth/ orders/ restaurants/      accounts, order API and state machine
    payments/                       webhook, signature verification
    riders/                         location ingestion, geo search, offers API
    dispatch/                       queue, worker, offers, maintenance
    tracking/                       SSE hub, ETA
    support/                        facts, tools, Gemini client, guard, delay classifier
    admin/ eval/                    operations and test hooks
  docs/                             OpenAPI document
prisma/                             schema and migrations
scripts/                            seed, webhook sender, smoke test
tests/                              unit and integration tests
```
<!-- 
## AI usage log

- **Development assistant.** The system was designed and implemented with an AI assistant (Claude, by Anthropic) in a long chat. The assistant proposed the architecture and concurrency design, wrote the code and tests, and explained the reasoning. I created the files, ran the commands, fixed environment problems on my machine, created the Neon and Render accounts and deployed.
- **How the generated work was checked.** Each phase was run through the type checker and the test suite. Several design issues were found by tests and fixed: a rider search that stopped too early when the nearest riders were full, offers that expired during a slow test burst, a smoke test that raced the live stream, and an assertion on geo-index rounding. The deployment was verified with the smoke test against the live URL.
- **AI inside the product.** The support assistant uses Google Gemini with function calling. It has no access to data except through six read-only tools bound to the logged-in customer. Its answers are checked against the tool results, and when a check fails or the model is unavailable the customer receives a fixed-wording answer built from the same data. Every response says which of the two it is. -->
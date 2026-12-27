# Architecture

## 1. Overview

One deployable application with clearly separated modules. The API and the dispatch worker are the same code base; the worker can run inside the API process (`RUN_WORKER=true`, the default) or as a separate process (`npm run start:worker`) with no code change.

```mermaid
flowchart LR
  C[Customer app] -->|HTTPS| API
  R[Restaurant app] -->|HTTPS| API
  D[Rider app] -->|HTTPS, ping every 5 s| API
  P[Payment provider] -->|signed webhook| API
  C -.->|SSE stream| API

  subgraph App[Tomato Live process]
    API[Express API]
    W[Dispatch worker]
    HUB[Tracking hub]
  end

  API -->|orders, offers, payments| PG[(PostgreSQL)]
  W -->|transactions| PG
  API -->|GEO, last seen| RD[(Redis)]
  API -->|enqueue jobs| Q[[BullMQ queue in Redis]]
  Q --> W
  W -->|nearby riders| RD
  API -->|publish events| RD
  RD -->|pub/sub| HUB
  HUB --> C
  API -->|tool calls only| LLM[Gemini API]
```

**Rule of the design:** PostgreSQL is the single source of truth for orders, offers, assignment and capacity. Redis holds fast, disposable data (rider positions, queue, event fan-out). If Redis is wiped, nothing is lost that PostgreSQL cannot rebuild.

## 2. Modules (`src/modules`)

| Module | Responsibility |
|---|---|
| `auth` | Registration, login, JWT |
| `orders` | Order API, state machine, idempotent creation, serializer |
| `payments` | Raw-body webhook, HMAC verification, replay-safe processing |
| `riders` | Location ingestion, geo search, offers API (list, accept) |
| `dispatch` | Queue, worker, offer creation, expiry, maintenance sweep, capacity release |
| `tracking` | SSE hub (Redis pub/sub fan-out), ETA calculation |
| `support` | Order facts, tools, Gemini client, agent loop, answer guard, delay classifier |
| `admin`, `eval`, `restaurants` | Ops endpoints, test hooks, restaurant queue |

Routes stay thin (parse, authorize, call a service). Business rules live in services, and the order state machine is a pure function with its own tests.

## 3. Request flows

### 3.1 Order lifecycle

1. **Place.** `POST /api/orders` with `Idempotency-Key`. The order, its items, its payment row, its first history row and the idempotency record are written in **one transaction**.
2. **Pay.** The provider calls `POST /api/payments/webhook`. After the signature and amount are verified, the order moves PLACED → ACCEPTED in one conditional update.
3. **Ready.** The restaurant sets READY. The request only commits the status and puts a `dispatch-order` job on the queue. **No dispatch happens inside the HTTP request.**
4. **Offer, accept.** The worker offers the order to a rider; the rider accepts (see section 5).
5. **Deliver.** The assigned rider sets PICKED_UP, then DELIVERED, which releases the rider's capacity slot.

Cancellation: customer or restaurant while PLACED or ACCEPTED, admin also while READY, nobody after pickup. Cancelling revokes live offers, returns the slots and flags a paid order `REFUND_PENDING`.

### 3.2 Payment webhook

`express.raw` captures the body as bytes before any JSON parsing (the payment router is mounted before `express.json`). Steps: header present and well formed → HMAC-SHA256 over `"<t>.<raw body>"` compared in constant time → timestamp within 300 s → parse JSON → validate shape → order exists → amount equals the order total → in one transaction, insert the event (its id is the primary key) and apply the change with a conditional update. A repeated event id hits the primary key and returns `duplicate: true`.

### 3.3 Location ping

`POST /api/riders/:id/location` validates the coordinates and runs `MULTI GEOADD + ZADD` (one round trip), then publishes the position for live viewers. It never touches PostgreSQL.

### 3.4 Live tracking

The customer's request is authorized first (ordinary JSON error if refused), then upgraded to a stream. Each API instance holds one Redis subscription and a registry of connections by order and by rider. A location message goes to the connections watching that rider. An order message (status, payment, assignment) makes the hub reload the order once and update every viewer of it. Every event carries the full state, so a reconnecting client just receives a new snapshot.

## 4. Data model

| Table | Purpose |
|---|---|
| `User` | Email (unique), password hash, role |
| `Customer`, `Restaurant`, `Rider` | One profile row per role; primary key is the user id. Restaurant has lat/lng; Rider has `capacity` and `activeLoad` |
| `Order` | Customer, restaurant, nullable rider, status, total, drop-off, `dispatchRound`, a timestamp per stage |
| `OrderItem`, `Payment` | Line items; one payment per order (unique `orderId`) |
| `PaymentEvent` | Webhook events, primary key = provider event id |
| `RiderOffer` | Offer of an order to a rider: round, status (PENDING, ACCEPTED, EXPIRED, REVOKED), `expiresAt` |
| `DispatchAttempt` | Why dispatch did or did not offer (OFFERED, NO_ELIGIBLE_RIDER, SKIPPED, FAILED); evidence for delay analysis |
| `OrderStatusHistory` | Every transition with actor |
| `IdempotencyRecord` | Primary key (customer, key), request hash, order |

**Constraints that carry correctness** (all enforced by PostgreSQL):

| Constraint | Protects against |
|---|---|
| `CHECK (capacity > 0 AND activeLoad >= 0 AND activeLoad <= capacity)` on `Rider` | A rider ever exceeding capacity, even through a bug |
| Partial unique index on `RiderOffer(orderId) WHERE status = 'PENDING'` | Two live offers for one order |
| Partial unique index on `RiderOffer(orderId) WHERE status = 'ACCEPTED'` | Two riders accepting one order |
| `UNIQUE (orderId, riderId, round)` | Offering the same rider twice in one round |
| `PaymentEvent.id` primary key | Processing a webhook event twice |
| `IdempotencyRecord (customerId, key)` primary key | Two orders from one idempotency key |
| `Payment.orderId` unique | Two payments per order |
| `CHECK (total > 0)`, `CHECK (quantity > 0 AND unitPrice >= 0)` | Nonsense amounts |

The partial indexes and checks live in a hand-written SQL migration, because Prisma's schema language cannot express them.

## 5. Dispatch and concurrency

**Capacity model.** A pending offer **reserves** one unit of the rider's `activeLoad`. The slot is held until the offer expires, is revoked or the order is cancelled, or the delivery finishes. So `activeLoad` always equals the rider's live offers plus their unfinished accepted orders (a test checks this equality after every step of the stress runs).

**Lock order.** Every multi-row transaction takes locks as **Order → RiderOffer → Rider**. A fixed order means two transactions can never wait on each other in a circle, so PostgreSQL does not have to abort one as a deadlock.

**Creating an offer** (one transaction): lock the order row (`FOR UPDATE`) → re-check READY, unassigned, no live offer → insert the offer (`ON CONFLICT DO NOTHING`; expiry comes from the **database clock**) → reserve capacity with `UPDATE Rider SET activeLoad = activeLoad + 1 WHERE activeLoad < capacity`. If the rider is full, the update changes nothing and the whole transaction rolls back, offer included.

**Accepting** (one transaction): lock the order → `UPDATE RiderOffer SET status = 'ACCEPTED' WHERE status = 'PENDING' AND expiresAt > clock_timestamp()` → assign the order only `WHERE status = 'READY' AND riderId IS NULL`. Any failed step rolls everything back.

| Scenario | How it is handled |
|---|---|
| **A.** Two workers dispatch the same order | The order row lock serializes them; the second sees the live offer and stops. The partial unique index is the backstop. |
| **B.** Two orders compete for a rider's last slot | The conditional `UPDATE ... WHERE activeLoad < capacity`; the loser updates zero rows and tries the next rider. The `CHECK` is the backstop. |
| **C.** Rider accepts after 30 s | Acceptance requires `expiresAt > clock_timestamp()` on the database clock, so a late or delayed job cannot revive an offer. |
| **D.** Two riders accept one order | Only one offer per order can be live, and assignment requires an unassigned READY order under the order lock. |
| **E.** A job runs twice | Every handler re-checks state under the lock. A slot is released only when the offer update actually changed a row, so a second run releases nothing. |
| **F.** A rider goes offline during an offer | The maintenance sweep withdraws pending offers of silent riders, returns the slot and queues the next dispatch. |

**Order of riders.** `GEOSEARCH` returns online riders within 5 km of the restaurant, nearest first. A database pre-check filters out riders with no free capacity (advisory only; the conditional update above is the authority). If every candidate fills up in a race, the search repeats up to 5 times with fresh data. When every rider in range has been asked, a new round starts so they can be asked again.

## 6. Queue design (BullMQ)

One queue, `dispatch`, three job types:

| Job | Created by | Does |
|---|---|---|
| `dispatch-order` | READY status change; expiry; maintenance | Finds the nearest eligible rider and creates an offer |
| `expire-offer` | Offer creation (delayed about 30 s) | Expires the offer if still pending and overdue, then queues the next dispatch |
| `maintenance` | A repeating scheduler (every 5 s) | The self-healing sweep below |

Jobs retry up to 5 times with exponential backoff; after the last failure a `FAILED` attempt is recorded. Enqueueing never blocks a request for more than 2 seconds and never fails it.

**Handlers are idempotent**, so duplicates and retries are harmless. **The maintenance sweep makes the system self-healing**, because the queue is not the source of truth: it (1) removes silent riders from Redis, (2) expires overdue offers even if their delayed job was lost, (3) withdraws offers held by offline riders, (4) re-queues READY orders that have no pending offer and no recent attempt. A READY order therefore cannot be stranded by a lost job or a Redis restart.

## 7. Redis design

| Key or channel | Type | Use |
|---|---|---|
| `riders:geo` | GEO | Latest position per rider |
| `riders:lastseen` | Sorted set | Last ping time (ms) per rider; drives OFFLINE after 60 s |
| `tomato:rider-locations` | Pub/sub | Rider moved, for live viewers |
| `tomato:order-events` | Pub/sub | Order changed, for live viewers |
| `ratelimit:support-ask:<user>` | String with TTL | Fixed-window rate limit |
| `bull:dispatch:*` | BullMQ | Queue state |

GEO members never expire, hence the separate last-seen set. A sweep script removes stale riders from both structures atomically. Redis runs with `noeviction`.

## 8. Support assistant

```
question → resolve the customer's order → facts (DB + Redis) → Gemini with 6 read-only tools
        → answer → guard → "ai" answer   or   fixed-wording "database_fallback" answer
```

- The first model turn must call a tool. Tools run with the customer id from the login token; another customer's order gets the same "not found" as a missing one.
- The system prompt treats the question and tool data as data, not instructions.
- The guard rejects an answer when a number is not in a tool result (or in the question), a quantity is written in words, or it claims delivery or cancellation that is not true.
- Any model error, timeout, empty reply or failed check falls back to wording built from the same facts, and the response states `source` and `fallback_reason`.

## 9. Scaling to 50,000 orders a day

These are estimates from arithmetic, not measurements.

- 50,000 per day is about 0.6 orders per second on average. Assuming a dinner peak of 10×, about 6 per second.
- Each order needs about 8 short write transactions (create, payment, three status changes, offer, accept), so roughly 50 transactions per second at peak. That is comfortable for one PostgreSQL instance.
- Location pings dominate. Assuming 2,000 active riders pinging every 5 seconds is about 400 pings per second, each a few Redis commands, with no PostgreSQL work.
- The API is stateless apart from open SSE connections. Adding instances works because tracking events travel through Redis pub/sub. Workers scale by running `npm run start:worker` on more instances (`RUN_WORKER=false` on the API); the database locks keep them safe.
- Measured (test machine, not production): 300 orders against 100 riders, with every dispatch run twice at once, completed in about 47 seconds with all invariants intact. On the live deployment, the first offer arrived 577 ms after READY.

## 10. Trade-offs and limits

| Decision | Reason | Cost |
|---|---|---|
| Offer to one rider at a time | Simple, fair, easy to reason about for capacity | Slower than offering to several at once when riders are slow to answer |
| Offers reserve capacity | Capacity rules become one counter and one `CHECK` | A slot is tied up for up to 30 s per offer |
| PostgreSQL as authority, Redis for speed | Rebuildable state, strong guarantees | More queries per dispatch than an all-Redis design |
| SSE instead of WebSockets | One-way data, plain HTTP, auto-reconnect | Browsers' `EventSource` cannot send an auth header |
| Maintenance sweep every 5 s | Recovers from lost jobs and offline riders with no extra infrastructure | A waiting order can take up to about 5 s to be retried when a rider frees up |
| Duplicate webhook returns 200 | Providers retry; an error would cause retry storms | A caller wanting an error for replays must read `duplicate` |
| Strict answer guard | Safety over fluency | Sometimes replaces a good AI answer, always labelled |
| Free hosting tiers | Zero cost for the assessment | Cold starts after 15 idle minutes; non-persistent Redis |

Not built: two-order route batching, surge-aware dispatch, rider reassignment after acceptance, password reset, idempotency-record cleanup, a routing engine for ETAs.
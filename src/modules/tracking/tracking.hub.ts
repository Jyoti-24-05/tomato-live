import type { Request, Response } from 'express';
import type { Redis } from 'ioredis';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { prisma } from '../../lib/prisma.js';
import { createBullConnection } from '../../lib/queue-connection.js';
import { getRiderPresence } from '../riders/rider-location.service.js';
import { calculateEta, type LatLng } from './eta.js';
import {
  LOCATION_CHANNEL,
  ORDER_CHANNEL,
  type LocationMessage,
  type OrderMessage,
} from './tracking.events.js';

/*
 * Live tracking over Server-Sent Events.
 *
 * Updates are event driven. The API publishes small messages to Redis (a rider
 * moved, an order changed) and every API instance forwards them to the browsers
 * connected to it. A stream is "state based": each event carries the full
 * current picture, so a client that reconnects simply gets a fresh snapshot and
 * never needs missed events replayed.
 */

const HEARTBEAT_MS = 15_000;
const RETRY_MS = 3_000;
const TERMINAL = new Set(['DELIVERED', 'CANCELLED']);

interface TrackState {
  status: string;
  riderId: string | null;
  pickup: LatLng;
  drop: LatLng;
  orderUpdatedMs: number;
  riderLoc: { lat: number; lng: number; updatedMs: number } | null;
}

interface Connection {
  id: number;
  orderId: string;
  res: Response;
  state: TrackState | null;
  /** An order event arrived while the first state was still loading. */
  dirty: boolean;
  closed: boolean;
  eventCount: number;
  heartbeat: NodeJS.Timeout;
}

const byOrder = new Map<string, Set<Connection>>();
const byRider = new Map<string, Set<Connection>>();
let nextConnectionId = 1;
let subscriber: Redis | undefined;
let subscribing: Promise<void> | undefined;

function addTo(map: Map<string, Set<Connection>>, key: string, conn: Connection): void {
  let set = map.get(key);
  if (!set) {
    set = new Set();
    map.set(key, set);
  }
  set.add(conn);
}

function removeFrom(map: Map<string, Set<Connection>>, key: string, conn: Connection): void {
  const set = map.get(key);
  if (!set) return;
  set.delete(conn);
  if (set.size === 0) map.delete(key);
}

export function getTrackingStats(): { connections: number; orders: number; riders: number } {
  let connections = 0;
  for (const set of byOrder.values()) connections += set.size;
  return { connections, orders: byOrder.size, riders: byRider.size };
}

/** Builds the full picture sent with every event. */
function buildPayload(type: string, conn: Connection, now: number): Record<string, unknown> {
  const state = conn.state as TrackState;
  const staleAfterMs = env.RIDER_OFFLINE_SECONDS * 1000;
  const loc = state.riderLoc;
  const fresh = loc !== null && now - loc.updatedMs <= staleAfterMs;

  // A stale position is still shown (with its age) but never used for an estimate.
  const eta = calculateEta({
    status: state.status,
    rider: fresh && loc ? { lat: loc.lat, lng: loc.lng } : null,
    pickup: state.pickup,
    drop: state.drop,
  });
  const updatedMs = Math.max(state.orderUpdatedMs, loc?.updatedMs ?? 0);
  const updatedAt = new Date(updatedMs).toISOString();

  return {
    type,
    order_id: conn.orderId,
    status: state.status,
    rider_id: state.riderId,
    rider_location: loc
      ? { lat: loc.lat, lng: loc.lng, updated_at: new Date(loc.updatedMs).toISOString() }
      : null,
    lat: loc?.lat ?? null,
    lng: loc?.lng ?? null,
    eta_seconds: eta?.seconds ?? null,
    eta_minutes: eta ? Math.ceil(eta.seconds / 60) : null,
    distance_km: eta ? Math.round(eta.distanceKm * 100) / 100 : null,
    updated_at: updatedAt,
    timestamp: updatedAt,
  };
}

function send(conn: Connection, event: string, now: number = Date.now()): void {
  if (conn.closed || !conn.state || conn.res.writableEnded) return;
  conn.eventCount += 1;
  const data = JSON.stringify(buildPayload(event, conn, now));
  conn.res.write(`id: ${conn.eventCount}\nevent: ${event}\ndata: ${data}\n\n`);
}

function closeConnection(conn: Connection): void {
  if (conn.closed) return;
  conn.closed = true;
  clearInterval(conn.heartbeat);
  removeFrom(byOrder, conn.orderId, conn);
  if (conn.state?.riderId) removeFrom(byRider, conn.state.riderId, conn);
  if (!conn.res.writableEnded) conn.res.end();
}

/** After a terminal status the stream says goodbye and closes. Clients should stop reconnecting. */
function endIfFinished(conn: Connection): void {
  if (conn.state && TERMINAL.has(conn.state.status)) {
    if (!conn.res.writableEnded) conn.res.write(`event: end\ndata: ${JSON.stringify({ order_id: conn.orderId })}\n\n`);
    closeConnection(conn);
  }
}

async function loadState(orderId: string): Promise<Omit<TrackState, 'riderLoc'> | null> {
  const order = await prisma.order.findUnique({
    where: { id: orderId },
    select: {
      status: true,
      riderId: true,
      dropLat: true,
      dropLng: true,
      updatedAt: true,
      restaurant: { select: { lat: true, lng: true } },
    },
  });
  if (!order) return null;
  return {
    status: order.status,
    riderId: order.riderId,
    pickup: { lat: order.restaurant.lat, lng: order.restaurant.lng },
    drop: { lat: order.dropLat, lng: order.dropLng },
    orderUpdatedMs: order.updatedAt.getTime(),
  };
}

async function currentRiderLocation(riderId: string | null): Promise<TrackState['riderLoc']> {
  if (!riderId) return null;
  const presence = await getRiderPresence(riderId);
  return presence ? { lat: presence.lat, lng: presence.lng, updatedMs: presence.lastSeenMs } : null;
}

function handleLocation(message: LocationMessage): void {
  const conns = byRider.get(message.riderId);
  if (!conns) return;
  for (const conn of conns) {
    if (!conn.state) continue;
    conn.state.riderLoc = { lat: message.lat, lng: message.lng, updatedMs: message.ts };
    send(conn, 'location');
  }
}

async function handleOrderEvent(message: OrderMessage): Promise<void> {
  const conns = byOrder.get(message.orderId);
  if (!conns || conns.size === 0) return;

  for (const conn of conns) {
    if (!conn.state) conn.dirty = true; // its first load will be repeated
  }
  const ready = [...conns].filter((conn) => conn.state);
  if (ready.length === 0) return;

  const fresh = await loadState(message.orderId);
  if (!fresh) return;

  // One database read serves every viewer of this order.
  const riderChanged = ready.some((conn) => conn.state?.riderId !== fresh.riderId);
  const riderLoc = riderChanged ? await currentRiderLocation(fresh.riderId) : null;

  for (const conn of ready) {
    const previous = conn.state as TrackState;
    if (previous.riderId !== fresh.riderId) {
      if (previous.riderId) removeFrom(byRider, previous.riderId, conn);
      if (fresh.riderId) addTo(byRider, fresh.riderId, conn);
    }
    conn.state = {
      ...fresh,
      riderLoc: previous.riderId === fresh.riderId ? previous.riderLoc : riderLoc,
    };
    send(conn, 'status');
    endIfFinished(conn);
  }
}

async function ensureSubscribed(): Promise<void> {
  subscribing ??= (async () => {
    const sub = createBullConnection();
    sub.on('message', (channel: string, raw: string) => {
      try {
        if (channel === LOCATION_CHANNEL) {
          handleLocation(JSON.parse(raw) as LocationMessage);
        } else if (channel === ORDER_CHANNEL) {
          handleOrderEvent(JSON.parse(raw) as OrderMessage).catch((error: unknown) => {
            logger.error({ err: error }, 'Tracking order event failed');
          });
        }
      } catch (error) {
        logger.error({ err: error, channel }, 'Tracking message failed');
      }
    });
    await sub.subscribe(LOCATION_CHANNEL, ORDER_CHANNEL);
    subscriber = sub;
  })();
  try {
    await subscribing;
  } catch (error) {
    subscribing = undefined;
    throw error;
  }
}

/**
 * Turns the response into an event stream for one order.
 * The caller must already have checked that the user may see this order.
 */
export async function attachTracker(req: Request, res: Response, orderId: string): Promise<void> {
  await ensureSubscribed();

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // stop reverse proxies from buffering the stream
  });
  res.write(`retry: ${RETRY_MS}\n\n`);
  req.socket.setTimeout(0);
  req.socket.setNoDelay(true);
  req.socket.setKeepAlive(true);

  const conn: Connection = {
    id: nextConnectionId++,
    orderId,
    res,
    state: null,
    dirty: false,
    closed: false,
    eventCount: 0,
    heartbeat: setInterval(() => {
      if (!res.writableEnded) res.write(': heartbeat\n\n');
    }, HEARTBEAT_MS),
  };
  conn.heartbeat.unref();

  // Register first, so no event can slip through between loading state and listening.
  addTo(byOrder, orderId, conn);
  const cleanup = (): void => closeConnection(conn);
  req.on('close', cleanup);
  res.on('error', cleanup);

  try {
    let loaded: Omit<TrackState, 'riderLoc'> | null;
    do {
      conn.dirty = false;
      loaded = await loadState(orderId);
    } while (conn.dirty && !conn.closed);

    if (!loaded) {
      res.write('event: error\ndata: {"message":"Order not found"}\n\n');
      closeConnection(conn);
      return;
    }
    if (conn.closed) return;

    conn.state = { ...loaded, riderLoc: await currentRiderLocation(loaded.riderId) };
    if (conn.state.riderId) addTo(byRider, conn.state.riderId, conn);

    send(conn, 'snapshot');
    endIfFinished(conn);
  } catch (error) {
    logger.error({ err: error, orderId }, 'Could not start tracking stream');
    closeConnection(conn);
  }
}

/** Closes every stream and the Redis subscription. Used on shutdown and in tests. */
export async function closeAllTracking(): Promise<void> {
  for (const set of [...byOrder.values()]) {
    for (const conn of [...set]) closeConnection(conn);
  }
  byOrder.clear();
  byRider.clear();
  if (subscriber) {
    const current = subscriber;
    subscriber = undefined;
    subscribing = undefined;
    await current.quit().catch(() => undefined);
  } else {
    subscribing = undefined;
  }
}
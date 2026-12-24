import { env } from '../../config/env.js';
import { redis } from '../../lib/redis.js';

/** Redis GEO set: member = rider id, position = last reported location. */
export const GEO_KEY = 'riders:geo';
/** Sorted set: member = rider id, score = last ping time in epoch milliseconds. */
export const LAST_SEEN_KEY = 'riders:lastseen';

/** Redis GEO cannot store latitudes beyond this limit. */
export const MAX_GEO_LATITUDE = 85.05112878;

export interface RiderPresence {
  online: boolean;
  lat: number;
  lng: number;
  lastSeenMs: number;
}

export interface NearbyRider {
  riderId: string;
  distanceKm: number;
}

const offlineAfterMs = (): number => env.RIDER_OFFLINE_SECONDS * 1000;

/** Stores a ping. Two Redis writes in one round trip, and no PostgreSQL access. */
export async function recordLocation(
  riderId: string,
  lat: number,
  lng: number,
  now: number = Date.now(),
): Promise<void> {
  const results = await redis
    .multi()
    .geoadd(GEO_KEY, lng, lat, riderId)
    .zadd(LAST_SEEN_KEY, now, riderId)
    .exec();

  const failed = results?.find(([error]) => error);
  if (!results || failed) {
    throw failed?.[0] ?? new Error('Failed to store rider location');
  }
}

/** Returns null if the rider never reported a location (or was swept as offline). */
export async function getRiderPresence(
  riderId: string,
  now: number = Date.now(),
): Promise<RiderPresence | null> {
  const [positionResult, seenResult] = (await redis
    .pipeline()
    .geopos(GEO_KEY, riderId)
    .zscore(LAST_SEEN_KEY, riderId)
    .exec()) ?? [];

  const position = positionResult?.[1] as ([string, string] | null)[] | undefined;
  const seen = seenResult?.[1] as string | null | undefined;
  const point = position?.[0];
  if (!point || seen == null) return null;

  const lastSeenMs = Number(seen);
  return {
    online: now - lastSeenMs <= offlineAfterMs(),
    lng: Number(point[0]),
    lat: Number(point[1]),
    lastSeenMs,
  };
}

interface NearbyOptions {
  lat: number;
  lng: number;
  radiusKm: number;
  limit: number;
  now?: number;
}

/**
 * Online riders within the radius, nearest first.
 * Riders silent for longer than the offline window are filtered out here even
 * if the sweeper has not removed them yet.
 */
export async function findNearbyOnlineRiders(options: NearbyOptions): Promise<NearbyRider[]> {
  const { lat, lng, radiusKm, limit } = options;
  const now = options.now ?? Date.now();

  // Over-fetch because some of the nearest members may turn out to be offline.
  const fetchCount = Math.min(Math.max(limit * 3, limit), 500);
  const raw = (await redis.geosearch(
    GEO_KEY,
    'FROMLONLAT',
    lng,
    lat,
    'BYRADIUS',
    radiusKm,
    'km',
    'ASC',
    'COUNT',
    fetchCount,
    'WITHDIST',
  )) as [string, string][];

  if (raw.length === 0) return [];

  const seen = await redis.zmscore(LAST_SEEN_KEY, ...raw.map(([riderId]) => riderId));

  const online: NearbyRider[] = [];
  raw.forEach(([riderId, distance], index) => {
    const lastSeen = seen[index];
    if (lastSeen != null && now - Number(lastSeen) <= offlineAfterMs()) {
      online.push({ riderId, distanceKm: Number(distance) });
    }
  });
  return online.slice(0, limit);
}

/** Of the given riders, returns those with no recent ping (or no ping at all). */
export async function filterOfflineRiders(riderIds: string[], now: number = Date.now()): Promise<string[]> {
  if (riderIds.length === 0) return [];
  const seen = await redis.zmscore(LAST_SEEN_KEY, ...riderIds);
  return riderIds.filter((_, index) => {
    const lastSeen = seen[index];
    return lastSeen == null || now - Number(lastSeen) > offlineAfterMs();
  });
}

// Removes stale riders from both structures in one atomic step, so a rider who
// pings in between cannot be half-removed.
const SWEEP_SCRIPT = `
local ids = redis.call('ZRANGEBYSCORE', KEYS[2], '-inf', ARGV[1], 'LIMIT', 0, 1000)
for _, id in ipairs(ids) do
  redis.call('ZREM', KEYS[1], id)
  redis.call('ZREM', KEYS[2], id)
end
return #ids
`;

/** Drops riders silent for more than the offline window. Returns how many were removed. */
export async function sweepOfflineRiders(now: number = Date.now()): Promise<number> {
  const cutoff = now - offlineAfterMs();
  const removed = await redis.eval(SWEEP_SCRIPT, 2, GEO_KEY, LAST_SEEN_KEY, String(cutoff));
  return Number(removed);
}
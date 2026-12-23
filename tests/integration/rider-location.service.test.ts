import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { prisma } from '../../src/lib/prisma.js';
import { redis } from '../../src/lib/redis.js';
import {
  GEO_KEY,
  LAST_SEEN_KEY,
  findNearbyOnlineRiders,
  getRiderPresence,
  recordLocation,
  sweepOfflineRiders,
} from '../../src/modules/riders/rider-location.service.js';
import { findEligibleRiders } from '../../src/modules/riders/rider-search.service.js';
import { createActor } from '../helpers/factory.js';
import { resetDb } from '../helpers/db.js';
import { resetRedis } from '../helpers/redis.js';

const CENTER = { lat: 23.36, lng: 85.33 };
// About 0.009 degrees of latitude is 1 km.
const northKm = (km: number) => ({ lat: CENTER.lat + km * 0.009, lng: CENTER.lng });
const NOW = 1_800_000_000_000;

beforeEach(async () => {
  await resetRedis();
  await resetDb();
});

afterAll(async () => {
  await resetRedis();
  await resetDb();
  await prisma.$disconnect();
  await redis.quit();
});

describe('location storage', () => {
  it('stores the position and last-seen time', async () => {
    await recordLocation('rider-1', 23.36, 85.33, NOW);
    const presence = await getRiderPresence('rider-1', NOW + 1000);

    expect(presence?.online).toBe(true);
    expect(presence?.lat).toBeCloseTo(23.36, 4);
    expect(presence?.lng).toBeCloseTo(85.33, 4);
    expect(presence?.lastSeenMs).toBe(NOW);
  });

  it('returns null for a rider who never reported', async () => {
    expect(await getRiderPresence('ghost')).toBeNull();
  });

  it('moves the rider on a new ping instead of duplicating them', async () => {
    await recordLocation('rider-1', 23.36, 85.33, NOW);
    await recordLocation('rider-1', 23.5, 85.4, NOW + 5000);

    expect(await redis.zcard(GEO_KEY)).toBe(1);
    const presence = await getRiderPresence('rider-1', NOW + 6000);
    expect(presence?.lat).toBeCloseTo(23.5, 4);
  });
});

describe('offline detection', () => {
  it('stays online up to 60 seconds and goes offline after', async () => {
    await recordLocation('rider-1', CENTER.lat, CENTER.lng, NOW);

    expect((await getRiderPresence('rider-1', NOW + 59_000))?.online).toBe(true);
    expect((await getRiderPresence('rider-1', NOW + 60_000))?.online).toBe(true);
    expect((await getRiderPresence('rider-1', NOW + 61_000))?.online).toBe(false);
  });

  it('excludes silent riders from nearby search', async () => {
    await recordLocation('fresh', CENTER.lat, CENTER.lng, NOW + 50_000);
    await recordLocation('silent', CENTER.lat, CENTER.lng, NOW);

    const nearby = await findNearbyOnlineRiders({ ...CENTER, radiusKm: 5, limit: 10, now: NOW + 70_000 });
    expect(nearby.map((r) => r.riderId)).toEqual(['fresh']);
  });

  it('sweeps silent riders out of both structures and keeps active ones', async () => {
    await recordLocation('fresh', CENTER.lat, CENTER.lng, NOW + 50_000);
    await recordLocation('silent', CENTER.lat, CENTER.lng, NOW);

    const removed = await sweepOfflineRiders(NOW + 70_000);

    expect(removed).toBe(1);
    expect(await redis.zrange(LAST_SEEN_KEY, 0, -1)).toEqual(['fresh']);
    expect(await redis.zrange(GEO_KEY, 0, -1)).toEqual(['fresh']);
    expect(await sweepOfflineRiders(NOW + 70_000)).toBe(0);
  });
});

describe('nearby search', () => {
  it('returns riders inside the radius, nearest first', async () => {
    await recordLocation('far', northKm(3).lat, northKm(3).lng, NOW);
    await recordLocation('near', northKm(1).lat, northKm(1).lng, NOW);
    await recordLocation('outside', northKm(10).lat, northKm(10).lng, NOW);

    const nearby = await findNearbyOnlineRiders({ ...CENTER, radiusKm: 5, limit: 10, now: NOW });

    expect(nearby.map((r) => r.riderId)).toEqual(['near', 'far']);
    expect(nearby[0]?.distanceKm).toBeCloseTo(1, 1);
    expect(nearby[1]?.distanceKm).toBeCloseTo(3, 1);
  });

  it('respects the limit', async () => {
    for (let i = 1; i <= 5; i++) {
      await recordLocation(`r${i}`, northKm(i * 0.2).lat, CENTER.lng, NOW);
    }
    const nearby = await findNearbyOnlineRiders({ ...CENTER, radiusKm: 5, limit: 2, now: NOW });

    expect(nearby.map((r) => r.riderId)).toEqual(['r1', 'r2']);
  });

  it('returns nothing when nobody is around', async () => {
    expect(await findNearbyOnlineRiders({ ...CENTER, radiusKm: 5, limit: 3, now: NOW })).toEqual([]);
  });
});

describe('eligible riders (capacity pre-check)', () => {
  it('skips full riders, honours exclusions and keeps distance order', async () => {
    const nearest = await createActor('RIDER', { capacity: 1 });
    const second = await createActor('RIDER', { capacity: 2 });
    const third = await createActor('RIDER', { capacity: 2 });
    const full = await createActor('RIDER', { capacity: 1 });

    const now = Date.now();
    await recordLocation(full.id, northKm(0.2).lat, CENTER.lng, now);
    await recordLocation(nearest.id, northKm(0.5).lat, CENTER.lng, now);
    await recordLocation(second.id, northKm(1).lat, CENTER.lng, now);
    await recordLocation(third.id, northKm(2).lat, CENTER.lng, now);
    await prisma.rider.update({ where: { userId: full.id }, data: { activeLoad: 1 } });

    const all = await findEligibleRiders({ ...CENTER, radiusKm: 5, limit: 10 });
    expect(all.map((c) => c.riderId)).toEqual([nearest.id, second.id, third.id]);

    const withoutNearest = await findEligibleRiders({
      ...CENTER,
      radiusKm: 5,
      limit: 1,
      excludeRiderIds: [nearest.id],
    });
    expect(withoutNearest.map((c) => c.riderId)).toEqual([second.id]);
  });

  it('ignores riders who are online in Redis but have no database record', async () => {
    await recordLocation('not-a-real-rider', CENTER.lat, CENTER.lng, Date.now());
    expect(await findEligibleRiders({ ...CENTER, radiusKm: 5, limit: 5 })).toEqual([]);
  });
});
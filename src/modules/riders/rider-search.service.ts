import { prisma } from '../../lib/prisma.js';
import { findNearbyOnlineRiders } from './rider-location.service.js';

export interface RiderCandidate {
  riderId: string;
  distanceKm: number;
  capacity: number;
  activeLoad: number;
}

interface CandidateOptions {
  lat: number;
  lng: number;
  radiusKm: number;
  limit: number;
  excludeRiderIds?: string[];
  now?: number;
}

/**
 * Nearest online riders who currently have free capacity, nearest first.
 *
 * This is a filter, not a guarantee: capacity can change a moment later. The
 * dispatch worker reserves a slot with an atomic conditional update, and that
 * database step is the real authority.
 */
export async function findEligibleRiders(options: CandidateOptions): Promise<RiderCandidate[]> {
  const exclude = new Set(options.excludeRiderIds ?? []);

  // Search a wider pool than requested: some of the nearest riders may be full or
  // excluded, and we still want to reach the next eligible one.
  const nearby = await findNearbyOnlineRiders({
    lat: options.lat,
    lng: options.lng,
    radiusKm: options.radiusKm,
    limit: Math.max(options.limit * 5, 50) + exclude.size,
    ...(options.now !== undefined && { now: options.now }),
  });
  const wanted = nearby.filter((rider) => !exclude.has(rider.riderId));
  if (wanted.length === 0) return [];

  const rows = await prisma.rider.findMany({
    where: { userId: { in: wanted.map((rider) => rider.riderId) } },
    select: { userId: true, capacity: true, activeLoad: true },
  });
  const byId = new Map(rows.map((row) => [row.userId, row]));

  const candidates: RiderCandidate[] = [];
  for (const rider of wanted) {
    const row = byId.get(rider.riderId);
    if (row && row.activeLoad < row.capacity) {
      candidates.push({
        riderId: rider.riderId,
        distanceKm: rider.distanceKm,
        capacity: row.capacity,
        activeLoad: row.activeLoad,
      });
    }
  }
  return candidates.slice(0, options.limit);
}
import { describe, expect, it } from 'vitest';
import {
  AVERAGE_SPEED_KMH,
  PICKUP_HANDOFF_SECONDS,
  ROAD_FACTOR,
  calculateEta,
  haversineKm,
} from '../../src/modules/tracking/eta.js';

const pickup = { lat: 23.36, lng: 85.33 };
const drop = { lat: 23.36 + 0.045, lng: 85.33 }; // about 5 km north of the restaurant

describe('haversineKm', () => {
  it('is zero for the same point and about 111 km per degree of latitude', () => {
    expect(haversineKm(pickup, pickup)).toBe(0);
    expect(haversineKm({ lat: 0, lng: 0 }, { lat: 1, lng: 0 })).toBeCloseTo(111.19, 1);
  });

  it('is symmetric', () => {
    expect(haversineKm(pickup, drop)).toBeCloseTo(haversineKm(drop, pickup), 9);
  });
});

describe('calculateEta', () => {
  it('estimates rider to customer once the order is picked up', () => {
    const rider = { lat: 23.36 + 0.0225, lng: 85.33 }; // halfway: about 2.5 km from the drop
    const eta = calculateEta({ status: 'PICKED_UP', rider, pickup, drop });

    const expected = ((haversineKm(rider, drop) * ROAD_FACTOR) / AVERAGE_SPEED_KMH) * 3600;
    expect(eta?.seconds).toBe(Math.round(expected));
    expect(eta?.distanceKm).toBeCloseTo(2.5, 1);
  });

  it('adds the trip to the restaurant and a handoff while the order is READY', () => {
    const rider = { lat: 23.36 - 0.009, lng: 85.33 }; // 1 km south of the restaurant
    const eta = calculateEta({ status: 'READY', rider, pickup, drop });

    const km = haversineKm(rider, pickup) + haversineKm(pickup, drop);
    const expected = ((km * ROAD_FACTOR) / AVERAGE_SPEED_KMH) * 3600 + PICKUP_HANDOFF_SECONDS;
    expect(eta?.seconds).toBe(Math.round(expected));
  });

  it('gets shorter as the rider gets closer', () => {
    const far = calculateEta({ status: 'PICKED_UP', rider: { lat: 23.37, lng: 85.33 }, pickup, drop });
    const near = calculateEta({ status: 'PICKED_UP', rider: { lat: 23.4, lng: 85.33 }, pickup, drop });
    expect((near?.seconds ?? 0) < (far?.seconds ?? 0)).toBe(true);
  });

  it('gives no estimate when it would be a guess', () => {
    const rider = { lat: 23.37, lng: 85.33 };
    expect(calculateEta({ status: 'PLACED', rider, pickup, drop })).toBeNull();
    expect(calculateEta({ status: 'ACCEPTED', rider, pickup, drop })).toBeNull();
    expect(calculateEta({ status: 'READY', rider: null, pickup, drop })).toBeNull();
    expect(calculateEta({ status: 'DELIVERED', rider, pickup, drop })).toBeNull();
    expect(calculateEta({ status: 'CANCELLED', rider, pickup, drop })).toBeNull();
  });
});
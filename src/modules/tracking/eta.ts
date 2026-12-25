export interface LatLng {
  lat: number;
  lng: number;
}

/** Average courier speed in a city, and how much longer roads are than a straight line. */
export const AVERAGE_SPEED_KMH = 25;
export const ROAD_FACTOR = 1.3;
/** Time the rider spends at the restaurant collecting the order. */
export const PICKUP_HANDOFF_SECONDS = 120;

const EARTH_RADIUS_KM = 6371;

export function haversineKm(a: LatLng, b: LatLng): number {
  const toRad = (degrees: number): number => (degrees * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const h =
    Math.sin(dLat / 2) ** 2 + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

function travelSeconds(km: number): number {
  return ((km * ROAD_FACTOR) / AVERAGE_SPEED_KMH) * 3600;
}

export interface EtaInput {
  status: string;
  /** Last known rider position, or null when unknown or too old to trust. */
  rider: LatLng | null;
  pickup: LatLng;
  drop: LatLng;
}

export interface Eta {
  seconds: number;
  distanceKm: number;
}

/**
 * Estimated time until delivery, or null when it cannot be estimated honestly.
 *
 *  - PICKED_UP: rider to the customer.
 *  - READY with a rider assigned: rider to the restaurant, a short handoff, then to the customer.
 *  - Anything else (no rider yet, finished or cancelled): no estimate.
 */
export function calculateEta(input: EtaInput): Eta | null {
  const { status, rider, pickup, drop } = input;
  if (!rider) return null;

  if (status === 'PICKED_UP') {
    const km = haversineKm(rider, drop);
    return { seconds: Math.round(travelSeconds(km)), distanceKm: km };
  }

  if (status === 'READY') {
    const toRestaurant = haversineKm(rider, pickup);
    const toCustomer = haversineKm(pickup, drop);
    const km = toRestaurant + toCustomer;
    return {
      seconds: Math.round(travelSeconds(km) + PICKUP_HANDOFF_SECONDS),
      distanceKm: km,
    };
  }

  return null;
}
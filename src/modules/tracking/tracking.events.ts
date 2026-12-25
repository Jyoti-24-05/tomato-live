import { logger } from '../../config/logger.js';
import { redis } from '../../lib/redis.js';

/** Redis pub/sub channels. Every API instance listens, so tracking works with any number of instances. */
export const LOCATION_CHANNEL = 'tomato:rider-locations';
export const ORDER_CHANNEL = 'tomato:order-events';

export interface LocationMessage {
  riderId: string;
  lat: number;
  lng: number;
  ts: number;
}

export interface OrderMessage {
  orderId: string;
}

/** Tells listening instances that a rider moved. Failures are logged, never thrown. */
export async function publishLocation(riderId: string, lat: number, lng: number, ts: number): Promise<void> {
  try {
    const message: LocationMessage = { riderId, lat, lng, ts };
    await redis.publish(LOCATION_CHANNEL, JSON.stringify(message));
  } catch (error) {
    logger.warn({ err: error, riderId }, 'Could not publish rider location');
  }
}

/** Tells listening instances that an order changed (status, rider, payment). */
export async function publishOrderEvent(orderId: string): Promise<void> {
  try {
    const message: OrderMessage = { orderId };
    await redis.publish(ORDER_CHANNEL, JSON.stringify(message));
  } catch (error) {
    logger.warn({ err: error, orderId }, 'Could not publish order event');
  }
}
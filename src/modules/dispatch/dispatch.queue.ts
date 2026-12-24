import { Queue } from 'bullmq';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { createBullConnection } from '../../lib/queue-connection.js';

export const DISPATCH_QUEUE = 'dispatch';

export const JOB_DISPATCH_ORDER = 'dispatch-order';
export const JOB_EXPIRE_OFFER = 'expire-offer';
export const JOB_MAINTENANCE = 'maintenance';

export interface DispatchOrderJob {
  orderId: string;
}

export interface ExpireOfferJob {
  offerId: string;
}

export const JOB_ATTEMPTS = 5;

let queue: Queue | undefined;

export function getDispatchQueue(): Queue {
  queue ??= new Queue(DISPATCH_QUEUE, {
    connection: createBullConnection(),
    defaultJobOptions: {
      attempts: JOB_ATTEMPTS,
      backoff: { type: 'exponential', delay: 1_000 },
      removeOnComplete: { age: 3_600, count: 1_000 },
      removeOnFail: { age: 86_400, count: 1_000 },
    },
  });
  return queue;
}

/** Never let a slow or unavailable queue hang an HTTP request. */
function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Queue call timed out after ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

/**
 * Queues a dispatch attempt. Returns false instead of throwing when the queue is
 * unreachable: the order is already READY in the database, and the maintenance
 * sweep re-queues any READY order that has no offer.
 */
export async function enqueueDispatch(orderId: string): Promise<boolean> {
  try {
    const data: DispatchOrderJob = { orderId };
    await withTimeout(getDispatchQueue().add(JOB_DISPATCH_ORDER, data), 2_000);
    return true;
  } catch (error) {
    logger.error({ err: error, orderId }, 'Could not enqueue dispatch job; maintenance will retry');
    return false;
  }
}

/** Schedules the check that expires an offer if the rider has not accepted it. */
export async function scheduleOfferExpiry(offerId: string, delayMs: number): Promise<boolean> {
  try {
    const data: ExpireOfferJob = { offerId };
    await withTimeout(
      getDispatchQueue().add(JOB_EXPIRE_OFFER, data, { delay: Math.max(delayMs, 0) }),
      2_000,
    );
    return true;
  } catch (error) {
    logger.error({ err: error, offerId }, 'Could not schedule offer expiry; maintenance will expire it');
    return false;
  }
}

export function offerExpiryDelayMs(): number {
  // A little extra so the job does not fire before the database clock agrees.
  return env.OFFER_TTL_SECONDS * 1000 + 200;
}

export async function closeDispatchQueue(): Promise<void> {
  if (queue) {
    const current = queue;
    queue = undefined;
    await current.close();
  }
}
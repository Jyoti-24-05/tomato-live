import { Worker, type Job } from 'bullmq';
import { z } from 'zod';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { createBullConnection } from '../../lib/queue-connection.js';
import { prisma } from '../../lib/prisma.js';
import { runMaintenance } from './dispatch.maintenance.js';
import {
  DISPATCH_QUEUE,
  JOB_ATTEMPTS,
  JOB_DISPATCH_ORDER,
  JOB_EXPIRE_OFFER,
  JOB_MAINTENANCE,
  closeDispatchQueue,
  enqueueDispatch,
  getDispatchQueue,
  scheduleOfferExpiry,
} from './dispatch.queue.js';
import { dispatchOrder, expireOffer } from './dispatch.service.js';

/** Jobs slower than this are logged. */
const SLOW_JOB_MS = 1_000;

const dispatchJobSchema = z.object({ orderId: z.string().min(1) });
const expireJobSchema = z.object({ offerId: z.string().min(1) });

async function processJob(job: Job): Promise<unknown> {
  switch (job.name) {
    case JOB_DISPATCH_ORDER:
      return dispatchOrder(dispatchJobSchema.parse(job.data).orderId);

    case JOB_EXPIRE_OFFER: {
      const { offerId } = expireJobSchema.parse(job.data);
      const result = await expireOffer(offerId);
      if (result.outcome === 'EXPIRED') {
        await enqueueDispatch(result.orderId); // move on to the next rider
      } else if (result.outcome === 'NOT_DUE') {
        await scheduleOfferExpiry(offerId, result.remainingMs + 200); // fired a touch early
      }
      return result;
    }

    case JOB_MAINTENANCE:
      return runMaintenance();

    default:
      logger.warn({ jobName: job.name }, 'Unknown job ignored');
      return null;
  }
}

export interface DispatchWorkerHandle {
  close: () => Promise<void>;
}

export async function startDispatchWorker(
  options: { maintenanceIntervalMs?: number } = {},
): Promise<DispatchWorkerHandle> {
  const worker = new Worker(DISPATCH_QUEUE, processJob, {
    connection: createBullConnection(),
    concurrency: env.DISPATCH_CONCURRENCY,
  });

  worker.on('error', (error) => {
    logger.error({ err: error }, 'Dispatch worker error');
  });

  // A job that waited a long time (the worker is busy) or ran a long time (something is slow)
  // is logged with both numbers, which shows which of the two is the problem.
  worker.on('completed', (job) => {
    const waitedMs = (job.processedOn ?? job.timestamp) - job.timestamp;
    const ranMs = (job.finishedOn ?? Date.now()) - (job.processedOn ?? Date.now());
    if (job.name !== JOB_MAINTENANCE && (waitedMs > SLOW_JOB_MS || ranMs > SLOW_JOB_MS)) {
      logger.warn({ jobName: job.name, waitedMs, ranMs }, 'Slow dispatch job');
    }
  });

  worker.on('failed', (job, error) => {
    const finalFailure = job !== undefined && job.attemptsMade >= (job.opts.attempts ?? JOB_ATTEMPTS);
    logger.error({ err: error, jobId: job?.id, jobName: job?.name, finalFailure }, 'Dispatch job failed');

    // After the last retry, leave a trace for operations. The maintenance sweep
    // will still pick the order up again if it is READY and unassigned.
    if (finalFailure && job.name === JOB_DISPATCH_ORDER) {
      const orderId = dispatchJobSchema.safeParse(job.data);
      if (orderId.success) {
        prisma.dispatchAttempt
          .create({
            data: { orderId: orderId.data.orderId, round: 0, outcome: 'FAILED', detail: error.message.slice(0, 300) },
          })
          .catch((writeError: unknown) => {
            logger.error({ err: writeError }, 'Could not record dispatch failure');
          });
      }
    }
  });

  const everyMs = options.maintenanceIntervalMs ?? env.MAINTENANCE_INTERVAL_SECONDS * 1000;
  await getDispatchQueue().upsertJobScheduler(
    'maintenance-schedule',
    { every: everyMs },
    { name: JOB_MAINTENANCE, opts: { removeOnComplete: true, removeOnFail: 20, attempts: 1 } },
  );

  logger.info({ concurrency: env.DISPATCH_CONCURRENCY, everyMs }, 'Dispatch worker started');

  return {
    close: async () => {
      await worker.close();
      await closeDispatchQueue();
    },
  };
}
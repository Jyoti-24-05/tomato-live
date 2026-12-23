import type { Prisma } from '../../generated/prisma/client.js';

/**
 * Gives back one reserved capacity slot. The "activeLoad > 0" condition means a
 * duplicate release can never push the counter below zero.
 */
export async function releaseRiderSlot(
  tx: Prisma.TransactionClient,
  riderId: string,
): Promise<void> {
  await tx.rider.updateMany({
    where: { userId: riderId, activeLoad: { gt: 0 } },
    data: { activeLoad: { decrement: 1 } },
  });
}
import { prisma } from '../../src/lib/prisma.js';

/** Empties every table. Cascades from User to everything that belongs to it. */
export async function resetDb(): Promise<void> {
  await prisma.$executeRawUnsafe('TRUNCATE TABLE "User" CASCADE');
}
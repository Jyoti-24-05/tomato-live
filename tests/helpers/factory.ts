import { randomUUID } from 'node:crypto';
import { Role } from '../../src/generated/prisma/enums.js';
import { signToken } from '../../src/lib/jwt.js';
import { prisma } from '../../src/lib/prisma.js';

export interface Actor {
  id: string;
  token: string;
};

interface ActorOptions {
  lat?: number;
  lng?: number;
  capacity?: number;
}

/** Creates a user plus the matching profile row directly in the database. */
export async function createActor(role: Role, options: ActorOptions = {}): Promise<Actor> {
  const user = await prisma.user.create({
    data: {
      email: `${role.toLowerCase()}-${randomUUID()}@test.local`,
      passwordHash: 'not-a-real-hash',
      name: `Test ${role}`,
      role,
      ...(role === Role.CUSTOMER && { customer: { create: {} } }),
      ...(role === Role.RESTAURANT && {
        restaurant: { create: { lat: options.lat ?? 23.36, lng: options.lng ?? 85.33 } },
      }),
      ...(role === Role.RIDER && { rider: { create: { capacity: options.capacity ?? 2 } } }),
    },
  });
  return { id: user.id, token: signToken({ sub: user.id, role: user.role }) };
}

export const bearer = (actor: Actor): [string, string] => ['Authorization', `Bearer ${actor.token}`];

interface OrderRowOptions {
  customerId: string;
  restaurantId: string;
  status?: 'PLACED' | 'ACCEPTED' | 'READY' | 'PICKED_UP' | 'DELIVERED' | 'CANCELLED';
  readyAgoMs?: number;
}

/** Inserts an order directly, by default already READY and waiting for a rider. */
export async function createOrderRow(options: OrderRowOptions) {
  const status = options.status ?? 'READY';
  return prisma.order.create({
    data: {
      customerId: options.customerId,
      restaurantId: options.restaurantId,
      status,
      total: 100,
      dropLat: 23.37,
      dropLng: 85.34,
      paidAt: new Date(),
      readyAt: status === 'READY' ? new Date(Date.now() - (options.readyAgoMs ?? 10_000)) : null,
    },
  });
}

/** Makes a pending offer overdue, the way 30 seconds passing would. */
export async function makeOfferOverdue(offerId: string): Promise<void> {
  await prisma.$executeRaw`UPDATE "RiderOffer" SET "expiresAt" = clock_timestamp() - interval '1 second' WHERE "id" = ${offerId}`;
}
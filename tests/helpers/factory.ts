import { randomUUID } from 'node:crypto';
import { Role } from '../../src/generated/prisma/enums.js';
import { signToken } from '../../src/lib/jwt.js';
import { prisma } from '../../src/lib/prisma.js';

export interface Actor {
  id: string;
  token: string;
}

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
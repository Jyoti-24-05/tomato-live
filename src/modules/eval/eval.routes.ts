import { randomBytes, randomUUID } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { Role } from '../../generated/prisma/enums.js';
import { signToken } from '../../lib/jwt.js';
import { hashPassword } from '../../lib/password.js';
import { prisma } from '../../lib/prisma.js';
import { validateBody } from '../../middleware/validate.js';

/**
 * Test hook used by automated evaluation. It is only mounted when
 * ENABLE_EVAL_HOOKS=true, because it creates accounts without any login.
 */
export const evalRouter = Router();

const count = z.int().min(0).max(500).default(0);

const actorsSchema = z.object({
  riders: count,
  restaurants: count,
  customers: count,
  near: z
    .object({ lat: z.number().min(-85).max(85), lng: z.number().min(-180).max(180) })
    .default({ lat: 23.36, lng: 85.33 }),
  rider_capacity: z.int().min(1).max(10).default(2),
});

type ActorsInput = z.infer<typeof actorsSchema>;

interface NewUser {
  id: string;
  email: string;
  role: Role;
}

evalRouter.post('/actors', validateBody(actorsSchema), async (req, res) => {
  const input = req.body as ActorsInput;
  const runId = randomBytes(4).toString('hex');
  // These accounts cannot be logged into with a password; they only use the tokens returned here.
  const passwordHash = await hashPassword(randomBytes(24).toString('hex'));

  const make = (role: Role, index: number): NewUser => ({
    id: randomUUID(),
    email: `eval-${runId}-${role.toLowerCase()}-${index}@eval.test`,
    role,
  });
  const riders = Array.from({ length: input.riders }, (_, i) => make(Role.RIDER, i));
  const restaurants = Array.from({ length: input.restaurants }, (_, i) => make(Role.RESTAURANT, i));
  const customers = Array.from({ length: input.customers }, (_, i) => make(Role.CUSTOMER, i));

  await prisma.$transaction(async (tx) => {
    const all = [...riders, ...restaurants, ...customers];
    await tx.user.createMany({
      data: all.map((u) => ({
        id: u.id,
        email: u.email,
        name: `Eval ${u.role.toLowerCase()}`,
        role: u.role,
        passwordHash,
      })),
    });
    await tx.rider.createMany({
      data: riders.map((u) => ({ userId: u.id, capacity: input.rider_capacity })),
    });
    // Restaurants are spread within about 300 m of the requested point.
    await tx.restaurant.createMany({
      data: restaurants.map((u, i) => ({
        userId: u.id,
        lat: input.near.lat + ((i % 5) - 2) * 0.001,
        lng: input.near.lng + ((Math.floor(i / 5) % 5) - 2) * 0.001,
      })),
    });
    await tx.customer.createMany({ data: customers.map((u) => ({ userId: u.id })) });
  });

  const token = (u: NewUser): string => signToken({ sub: u.id, role: u.role });

  res.status(201).json({
    riders: riders.map((u) => ({ id: u.id, token: token(u), capacity: input.rider_capacity })),
    restaurants: restaurants.map((u) => ({ id: u.id, token: token(u) })),
    customers: customers.map((u) => ({ id: u.id, token: token(u) })),
  });
});
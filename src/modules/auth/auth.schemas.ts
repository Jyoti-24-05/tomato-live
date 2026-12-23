import { z } from 'zod';

const email = z.string().trim().toLowerCase().pipe(z.email().max(254));
const password = z
  .string()
  .min(8, 'Password must be at least 8 characters')
  .max(72, 'Password must be at most 72 characters')
  .regex(/[A-Za-z]/, 'Password must contain a letter')
  .regex(/[0-9]/, 'Password must contain a digit');
const name = z.string().trim().min(1).max(100);

const base = { email, password, name };

export const registerSchema = z.discriminatedUnion('role', [
  z.object({ ...base, role: z.literal('CUSTOMER') }),
  z.object({
    ...base,
    role: z.literal('RESTAURANT'),
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  z.object({
    ...base,
    role: z.literal('RIDER'),
    capacity: z.number().int().min(1).max(10).default(2),
  }),
]);

export const loginSchema = z.object({
  email,
  password: z.string().min(1).max(72),
});

export type RegisterInput = z.infer<typeof registerSchema>;
export type LoginInput = z.infer<typeof loginSchema>;
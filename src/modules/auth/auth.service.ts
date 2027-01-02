import { Prisma } from '../../generated/prisma/client.js';
import type { Role } from '../../generated/prisma/enums.js';
import { AppError } from '../../lib/errors.js';
import { signToken } from '../../lib/jwt.js';
import { hashPassword, verifyPassword } from '../../lib/password.js';
import { prisma } from '../../lib/prisma.js';
import type { LoginInput, RegisterInput } from './auth.schemas.js';

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: Role;
}

export interface AuthResult {
  token: string;
  user: PublicUser;
}

function toPublicUser(user: PublicUser): PublicUser {
  return { id: user.id, email: user.email, name: user.name, role: user.role };
}

// Used so that logging in with an unknown email takes as long as a wrong password.
const DUMMY_HASH = '$2b$10$CwTycUXWue0Thq9StjUM0uJ8.5mV5n6eY3jq0u4zZ0hQmE2Q1x6aK';

export async function register(input: RegisterInput): Promise<AuthResult> {
  const passwordHash = await hashPassword(input.password);

  try {
    const user = await prisma.user.create({
      data: {
        email: input.email,
        name: input.name,
        role: input.role,
        passwordHash,
        ...(input.role === 'CUSTOMER' && { customer: { create: {} } }),
        ...(input.role === 'RESTAURANT' && {
          restaurant: { create: { lat: input.lat, lng: input.lng } },
        }),
        ...(input.role === 'RIDER' && { rider: { create: { capacity: input.capacity } } }),
      },
    });
    return { token: signToken({ sub: user.id, role: user.role }), user: toPublicUser(user) };
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      throw new AppError(409, 'EMAIL_TAKEN', 'An account with this email already exists');
    }
    throw error;
  }
}

export async function login(input: LoginInput): Promise<AuthResult> {
  const user = await prisma.user.findUnique({ where: { email: input.email } });
  const passwordOk = await verifyPassword(input.password, user?.passwordHash ?? DUMMY_HASH);

  if (!user || !passwordOk) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  return { token: signToken({ sub: user.id, role: user.role }), user: toPublicUser(user) };
}

export interface ProfileUser extends PublicUser {
  /** Role-specific details: a rider's capacity and current load, or a restaurant's location. */
  profile: { capacity: number; active_load: number } | { lat: number; lng: number } | null;
}

export async function getProfile(userId: string): Promise<ProfileUser> {
  const user = await prisma.user.findUnique({
    where: { id: userId },
    include: { restaurant: true, rider: true },
  });
  if (!user) {
    throw new AppError(401, 'UNAUTHORIZED', 'Account no longer exists');
  }

  const profile =
    user.role === 'RIDER' && user.rider
      ? { capacity: user.rider.capacity, active_load: user.rider.activeLoad }
      : user.role === 'RESTAURANT' && user.restaurant
        ? { lat: user.restaurant.lat, lng: user.restaurant.lng }
        : null;

  return { ...toPublicUser(user), profile };
}
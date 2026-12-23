import type { OrderStatus, Role } from '../../generated/prisma/enums.js';

/**
 * Legal transitions and who may perform them.
 *
 *   PLACED -> ACCEPTED -> READY -> PICKED_UP -> DELIVERED
 *
 * Cancellation: customer or restaurant until the restaurant starts handing the
 * order over (PLACED, ACCEPTED). Only an admin can cancel a READY order.
 * Nobody can cancel once the rider has picked the order up.
 * DELIVERED and CANCELLED are final.
 */
const RULES: Record<OrderStatus, Partial<Record<OrderStatus, readonly Role[]>>> = {
  PLACED: {
    ACCEPTED: ['RESTAURANT', 'ADMIN'],
    CANCELLED: ['CUSTOMER', 'RESTAURANT', 'ADMIN'],
  },
  ACCEPTED: {
    READY: ['RESTAURANT', 'ADMIN'],
    CANCELLED: ['CUSTOMER', 'RESTAURANT', 'ADMIN'],
  },
  READY: {
    PICKED_UP: ['RIDER', 'ADMIN'],
    CANCELLED: ['ADMIN'],
  },
  PICKED_UP: {
    DELIVERED: ['RIDER', 'ADMIN'],
  },
  DELIVERED: {},
  CANCELLED: {},
};

export type TransitionCheck =
  | { ok: true }
  | { ok: false; reason: 'ILLEGAL_TRANSITION' | 'ROLE_NOT_ALLOWED' };

export function checkTransition(from: OrderStatus, to: OrderStatus, role: Role): TransitionCheck {
  const allowedRoles = RULES[from][to];
  if (!allowedRoles) return { ok: false, reason: 'ILLEGAL_TRANSITION' };
  if (!allowedRoles.includes(role)) return { ok: false, reason: 'ROLE_NOT_ALLOWED' };
  return { ok: true };
}

export function nextStatuses(from: OrderStatus): OrderStatus[] {
  return Object.keys(RULES[from]) as OrderStatus[];
}
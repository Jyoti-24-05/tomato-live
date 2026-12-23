import { describe, expect, it } from 'vitest';
import type { OrderStatus, Role } from '../../src/generated/prisma/enums.js';
import { checkTransition } from '../../src/modules/orders/order.state-machine.js';

const ALL: OrderStatus[] = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'];

describe('order state machine', () => {
  it.each([
    ['PLACED', 'ACCEPTED', 'RESTAURANT'],
    ['ACCEPTED', 'READY', 'RESTAURANT'],
    ['READY', 'PICKED_UP', 'RIDER'],
    ['PICKED_UP', 'DELIVERED', 'RIDER'],
    ['PLACED', 'CANCELLED', 'CUSTOMER'],
    ['ACCEPTED', 'CANCELLED', 'CUSTOMER'],
    ['READY', 'CANCELLED', 'ADMIN'],
  ] as [OrderStatus, OrderStatus, Role][])('allows %s -> %s for %s', (from, to, role) => {
    expect(checkTransition(from, to, role)).toEqual({ ok: true });
  });

  it.each([
    ['READY', 'CANCELLED', 'CUSTOMER'],
    ['READY', 'CANCELLED', 'RESTAURANT'],
    ['PLACED', 'ACCEPTED', 'CUSTOMER'],
    ['ACCEPTED', 'READY', 'RIDER'],
    ['READY', 'PICKED_UP', 'RESTAURANT'],
  ] as [OrderStatus, OrderStatus, Role][])('rejects %s -> %s for %s by role', (from, to, role) => {
    expect(checkTransition(from, to, role)).toEqual({ ok: false, reason: 'ROLE_NOT_ALLOWED' });
  });

  it('rejects every skipped, backward and repeated transition', () => {
    const legal = new Set([
      'PLACED>ACCEPTED',
      'PLACED>CANCELLED',
      'ACCEPTED>READY',
      'ACCEPTED>CANCELLED',
      'READY>PICKED_UP',
      'READY>CANCELLED',
      'PICKED_UP>DELIVERED',
    ]);
    for (const from of ALL) {
      for (const to of ALL) {
        if (legal.has(`${from}>${to}`)) continue;
        expect(checkTransition(from, to, 'ADMIN')).toEqual({ ok: false, reason: 'ILLEGAL_TRANSITION' });
      }
    }
  });

  it('cannot cancel after pickup, even as admin', () => {
    expect(checkTransition('PICKED_UP', 'CANCELLED', 'ADMIN').ok).toBe(false);
  });
});
import { describe, expect, it } from 'vitest';
import { THRESHOLDS, classifyDelay, describeDuration } from '../../src/modules/support/delay-classifier.js';
import type { OrderFacts } from '../../src/modules/support/support.facts.js';

const NOW = 1_800_000_000_000;
const ago = (seconds: number): Date => new Date(NOW - seconds * 1000);

function facts(overrides: Partial<OrderFacts> = {}): OrderFacts {
  return {
    orderId: 'order-1',
    customerId: 'customer-1',
    restaurantName: 'Spice House',
    status: 'PLACED',
    total: 100,
    items: [{ name: 'Thali', quantity: 1, price: 100 }],
    createdAt: ago(10),
    paidAt: null,
    readyAt: null,
    assignedAt: null,
    pickedUpAt: null,
    deliveredAt: null,
    cancelledAt: null,
    paymentStatus: 'PENDING',
    failedPaymentEvents: 0,
    riderId: null,
    rider: null,
    offers: { total: 0, pending: 0, expired: 0, revoked: 0, accepted: 0 },
    attempts: { total: 0, noEligible: 0, failed: 0, lastOutcome: null, lastAt: null },
    history: [],
    eta: null,
    etaUnavailableReason: 'No rider has been assigned yet.',
    ...overrides,
  };
}

describe('classifyDelay', () => {
  it('reports finished orders as not late', () => {
    expect(classifyDelay(facts({ status: 'DELIVERED' }), NOW)).toMatchObject({ late: false });
    expect(classifyDelay(facts({ status: 'CANCELLED' }), NOW)).toMatchObject({ late: false });
  });

  describe('payment', () => {
    it('is fine just after ordering', () => {
      expect(classifyDelay(facts({ createdAt: ago(60) }), NOW).late).toBe(false);
    });

    it('flags PAYMENT_DELAY when payment has not arrived, with failed attempts as evidence', () => {
      const result = classifyDelay(facts({ createdAt: ago(THRESHOLDS.paymentSeconds + 60), failedPaymentEvents: 2 }), NOW);

      expect(result).toMatchObject({ category: 'PAYMENT_DELAY', late: true, confidence: 'HIGH' });
      expect(result.evidence.join(' ')).toContain('2 payment attempt(s) failed');
    });
  });

  describe('restaurant', () => {
    it('is fine within the usual preparation time', () => {
      expect(classifyDelay(facts({ status: 'ACCEPTED', paidAt: ago(600) }), NOW).late).toBe(false);
    });

    it('flags RESTAURANT_PREPARATION when preparation overruns', () => {
      const result = classifyDelay(facts({ status: 'ACCEPTED', paidAt: ago(30 * 60) }), NOW);

      expect(result).toMatchObject({ category: 'RESTAURANT_PREPARATION', late: true });
      expect(result.evidence[0]).toContain('30 minutes');
    });
  });

  describe('ready but no rider yet', () => {
    const base = { status: 'READY', readyAt: ago(5 * 60), createdAt: ago(30 * 60) };

    it('is fine in the first couple of minutes', () => {
      expect(classifyDelay(facts({ ...base, readyAt: ago(30) }), NOW).late).toBe(false);
    });

    it('flags RIDER_UNAVAILABLE when attempts found nobody', () => {
      const result = classifyDelay(
        facts({ ...base, attempts: { total: 3, noEligible: 3, failed: 0, lastOutcome: 'NO_ELIGIBLE_RIDER', lastAt: ago(5) } }),
        NOW,
      );

      expect(result).toMatchObject({ category: 'RIDER_UNAVAILABLE', late: true, confidence: 'HIGH' });
      expect(result.evidence.join(' ')).toContain('3 assignment attempt(s)');
    });

    it('flags DISPATCH_DELAY when offers went out but nobody accepted', () => {
      const result = classifyDelay(facts({ ...base, offers: { total: 4, pending: 0, expired: 4, revoked: 0, accepted: 0 } }), NOW);

      expect(result).toMatchObject({ category: 'DISPATCH_DELAY', late: true, confidence: 'HIGH' });
      expect(result.evidence.join(' ')).toContain('4 offer(s)');
    });

    it('flags DISPATCH_DELAY with lower confidence when nothing was recorded at all', () => {
      const result = classifyDelay(facts(base), NOW);

      expect(result).toMatchObject({ category: 'DISPATCH_DELAY', confidence: 'MEDIUM' });
      expect(result.evidence.join(' ')).toContain('No rider offer has been recorded');
    });
  });

  describe('rider on the road', () => {
    it('is fine while the rider is on the way to the restaurant', () => {
      expect(classifyDelay(facts({ status: 'READY', riderId: 'r', assignedAt: ago(300) }), NOW).late).toBe(false);
    });

    it('flags RIDER_TRAVEL when pickup takes too long', () => {
      const result = classifyDelay(facts({ status: 'READY', riderId: 'r', assignedAt: ago(20 * 60) }), NOW);
      expect(result).toMatchObject({ category: 'RIDER_TRAVEL', late: true });
    });

    it('flags RIDER_TRAVEL when the trip to the customer takes too long', () => {
      const result = classifyDelay(facts({ status: 'PICKED_UP', riderId: 'r', pickedUpAt: ago(40 * 60) }), NOW);
      expect(result).toMatchObject({ category: 'RIDER_TRAVEL', late: true, confidence: 'HIGH' });
    });

    it('mentions a silent rider as evidence', () => {
      const rider = { online: false, lat: 1, lng: 1, lastSeenMs: NOW - 5 * 60 * 1000 };
      const result = classifyDelay(facts({ status: 'PICKED_UP', riderId: 'r', pickedUpAt: ago(300), rider }), NOW);

      expect(result.late).toBe(true);
      expect(result.evidence.join(' ')).toContain("rider's location has not updated");
    });

    it('is fine on a normal trip', () => {
      const rider = { online: true, lat: 1, lng: 1, lastSeenMs: NOW - 1000 };
      expect(classifyDelay(facts({ status: 'PICKED_UP', riderId: 'r', pickedUpAt: ago(300), rider }), NOW).late).toBe(false);
    });
  });
});

describe('describeDuration', () => {
  it('uses seconds for short spans and minutes after that', () => {
    expect(describeDuration(1)).toBe('1 second');
    expect(describeDuration(40)).toBe('40 seconds');
    expect(describeDuration(90)).toBe('2 minutes');
    expect(describeDuration(60 * 30)).toBe('30 minutes');
  });
});
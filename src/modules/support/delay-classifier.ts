import type { OrderFacts } from './support.facts.js';

export type DelayCategory =
  | 'RESTAURANT_PREPARATION'
  | 'RIDER_UNAVAILABLE'
  | 'DISPATCH_DELAY'
  | 'RIDER_TRAVEL'
  | 'PAYMENT_DELAY'
  | 'UNKNOWN';

/** How long each stage normally takes. A stage that overruns its time is what delays the order. */
export const THRESHOLDS = {
  paymentSeconds: 2 * 60,
  preparationSeconds: 20 * 60,
  dispatchSeconds: 2 * 60,
  pickupSeconds: 15 * 60,
  travelSeconds: 30 * 60,
  overallSeconds: 45 * 60,
};

export interface DelayClassification {
  category: DelayCategory;
  /** True when a stage has run longer than it normally does. */
  late: boolean;
  confidence: 'HIGH' | 'MEDIUM' | 'LOW';
  /** One sentence that is safe to show a customer. */
  summary: string;
  /** The facts behind the decision, each taken from real operational data. */
  evidence: string[];
}

const seconds = (from: Date | null, now: number): number | null =>
  from ? Math.max(0, Math.round((now - from.getTime()) / 1000)) : null;

/** "5 minutes", "1 minute", "40 seconds". */
export function describeDuration(totalSeconds: number): string {
  if (totalSeconds < 90) return `${totalSeconds} second${totalSeconds === 1 ? '' : 's'}`;
  const minutes = Math.round(totalSeconds / 60);
  return `${minutes} minute${minutes === 1 ? '' : 's'}`;
}

const onTime = (summary: string, evidence: string[] = []): DelayClassification => ({
  category: 'UNKNOWN',
  late: false,
  confidence: 'HIGH',
  summary,
  evidence,
});

/**
 * Decides why an order is late, using only recorded data. It never guesses: when
 * no stage has overrun, the order is reported as not late.
 */
export function classifyDelay(facts: OrderFacts, now: number = Date.now()): DelayClassification {
  if (facts.status === 'DELIVERED') return onTime('The order was delivered.');
  if (facts.status === 'CANCELLED') return onTime('The order was cancelled.');

  const age = seconds(facts.createdAt, now) ?? 0;

  switch (facts.status) {
    case 'PLACED': {
      if (age <= THRESHOLDS.paymentSeconds) return onTime('The order was just placed and is waiting for payment confirmation.');
      const evidence = [
        `The order was placed ${describeDuration(age)} ago and payment has not been confirmed.`,
        `Payment status is ${facts.paymentStatus ?? 'unknown'}.`,
      ];
      if (facts.failedPaymentEvents > 0) evidence.push(`${facts.failedPaymentEvents} payment attempt(s) failed.`);
      return {
        category: 'PAYMENT_DELAY',
        late: true,
        confidence: facts.failedPaymentEvents > 0 ? 'HIGH' : 'MEDIUM',
        summary: 'We have not received a confirmed payment for this order yet.',
        evidence,
      };
    }

    case 'ACCEPTED': {
      const since = seconds(facts.paidAt ?? facts.createdAt, now) ?? 0;
      if (since <= THRESHOLDS.preparationSeconds) return onTime('The restaurant is preparing the order within the usual time.');
      return {
        category: 'RESTAURANT_PREPARATION',
        late: true,
        confidence: 'HIGH',
        summary: 'The restaurant is taking longer than usual to prepare the order.',
        evidence: [
          `The order was accepted ${describeDuration(since)} ago and the restaurant has not marked it ready.`,
          `Preparation normally takes about ${describeDuration(THRESHOLDS.preparationSeconds)}.`,
        ],
      };
    }

    case 'READY': {
      if (!facts.riderId) {
        const since = seconds(facts.readyAt, now) ?? 0;
        if (since <= THRESHOLDS.dispatchSeconds) return onTime('The order is ready and we are finding a rider.');
        const noRiders = facts.attempts.noEligible > 0 && facts.offers.pending === 0;
        if (noRiders) {
          return {
            category: 'RIDER_UNAVAILABLE',
            late: true,
            confidence: 'HIGH',
            summary: 'No rider is available near the restaurant right now.',
            evidence: [
              `The order has been ready for ${describeDuration(since)} with no rider assigned.`,
              `${facts.attempts.noEligible} assignment attempt(s) found no available rider nearby.`,
            ],
          };
        }
        const evidence = [`The order has been ready for ${describeDuration(since)} with no rider assigned.`];
        if (facts.offers.total > 0) {
          evidence.push(`${facts.offers.total} offer(s) were sent to riders; ${facts.offers.expired} expired without an answer.`);
        } else {
          evidence.push('No rider offer has been recorded yet.');
        }
        return {
          category: 'DISPATCH_DELAY',
          late: true,
          confidence: facts.offers.total > 0 ? 'HIGH' : 'MEDIUM',
          summary: 'We are still assigning a rider to your order.',
          evidence,
        };
      }

      const since = seconds(facts.assignedAt, now) ?? 0;
      if (since <= THRESHOLDS.pickupSeconds) return onTime('A rider is on the way to collect the order.');
      return {
        category: 'RIDER_TRAVEL',
        late: true,
        confidence: 'MEDIUM',
        summary: 'The rider is taking longer than expected to collect the order.',
        evidence: [`A rider was assigned ${describeDuration(since)} ago and has not picked the order up yet.`],
      };
    }

    case 'PICKED_UP': {
      const since = seconds(facts.pickedUpAt, now) ?? 0;
      const stale = facts.rider !== null && !facts.rider.online;
      if (since <= THRESHOLDS.travelSeconds && !stale) return onTime('The rider is on the way to you.');
      const evidence = [`The order was picked up ${describeDuration(since)} ago and is not delivered yet.`];
      if (stale) evidence.push("The rider's location has not updated recently.");
      return {
        category: 'RIDER_TRAVEL',
        late: true,
        confidence: since > THRESHOLDS.travelSeconds ? 'HIGH' : 'MEDIUM',
        summary: 'The delivery is taking longer than expected on the road.',
        evidence,
      };
    }

    default:
      return {
        category: 'UNKNOWN',
        late: age > THRESHOLDS.overallSeconds,
        confidence: 'LOW',
        summary: 'We cannot tell the cause from the recorded data.',
        evidence: [`The order is ${describeDuration(age)} old.`],
      };
  }
}
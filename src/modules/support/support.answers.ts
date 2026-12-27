import { describeDuration, type DelayClassification } from './delay-classifier.js';
import type { OrderFacts } from './support.facts.js';

/** Does the customer want to know why the order is late (rather than where it is)? */
export function isDelayQuestion(question: string): boolean {
  return /\b(late|delay|delayed|slow|slowly|taking|long|why|stuck|still)\b/i.test(question);
}

const STATUS_SENTENCE: Record<string, (facts: OrderFacts) => string> = {
  PLACED: (f) => `Your order from ${f.restaurantName} has been placed and is waiting for payment confirmation.`,
  ACCEPTED: (f) => `Your order from ${f.restaurantName} has been accepted and the restaurant is preparing it.`,
  READY: (f) =>
    f.riderId
      ? `Your order from ${f.restaurantName} is ready and a rider has been assigned to collect it.`
      : `Your order from ${f.restaurantName} is ready and we are finding a rider.`,
  PICKED_UP: () => 'Your order has been picked up and is on its way to you.',
  DELIVERED: () => 'Your order has been delivered.',
  CANCELLED: () => 'Your order was cancelled.',
};

function riderSentence(facts: OrderFacts, now: number): string | null {
  if (!facts.riderId) return null;
  if (!facts.rider) return 'Your rider has not shared a location yet.';
  const ago = describeDuration(Math.max(0, Math.round((now - facts.rider.lastSeenMs) / 1000)));
  return facts.rider.online
    ? `Your rider's location was last updated ${ago} ago.`
    : `We have not received a location from your rider for ${ago}.`;
}

function etaSentence(facts: OrderFacts): string | null {
  if (facts.status === 'DELIVERED' || facts.status === 'CANCELLED') return null;
  if (facts.eta) {
    const minutes = facts.eta.minutes;
    return `Estimated arrival: about ${minutes} minute${minutes === 1 ? '' : 's'}.`;
  }
  return `I cannot give an arrival time yet. ${facts.etaUnavailableReason ?? ''}`.trim();
}

/**
 * The answer built only from recorded facts, with fixed wording. It is used when
 * the AI is unavailable or when an AI answer cannot be backed by the data.
 */
export function buildFallbackAnswer(
  facts: OrderFacts,
  classification: DelayClassification,
  question: string,
  now: number = Date.now(),
): string {
  const parts: string[] = [(STATUS_SENTENCE[facts.status] ?? (() => `Your order status is ${facts.status}.`))(facts)];

  const rider = riderSentence(facts, now);
  if (rider) parts.push(rider);
  const eta = etaSentence(facts);
  if (eta) parts.push(eta);

  if (isDelayQuestion(question)) {
    if (classification.late) {
      parts.push(`${classification.summary} ${classification.evidence[0] ?? ''}`.trim());
    } else if (facts.status !== 'DELIVERED' && facts.status !== 'CANCELLED') {
      parts.push('Your order is not running late right now.');
    }
  }
  return parts.join(' ');
}
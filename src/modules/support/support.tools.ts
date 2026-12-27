import { classifyDelay } from './delay-classifier.js';
import type { ToolDeclaration } from './llm.gemini.js';
import { loadOrderFacts, type OrderFacts } from './support.facts.js';

/*
 * The only way the assistant can learn anything about an order. Every tool reads
 * recorded data and returns plain facts. The customer id comes from the login
 * token, never from the model, so a tool can only ever see that customer's orders.
 */

const orderIdParameter = {
  type: 'object',
  properties: {
    order_id: { type: 'string', description: "The order's id, exactly as given in the conversation." },
  },
  required: ['order_id'],
};

export const TOOL_DECLARATIONS: ToolDeclaration[] = [
  {
    name: 'getOrderDetails',
    description: 'Basic facts about the order: status, restaurant, items, total, payment status, and how long ago it was placed.',
    parameters: orderIdParameter,
  },
  {
    name: 'getOrderStatus',
    description: 'The current status of the order and the history of status changes.',
    parameters: orderIdParameter,
  },
  {
    name: 'getRiderLocation',
    description: "The assigned rider's last reported location and how old it is. Says clearly when there is no rider or no location.",
    parameters: orderIdParameter,
  },
  {
    name: 'calculateCurrentETA',
    description: 'The estimated time until delivery. Says clearly when no estimate is available and why.',
    parameters: orderIdParameter,
  },
  {
    name: 'getDispatchHistory',
    description: 'How the search for a rider went: offers sent, expired, accepted, and searches that found no rider.',
    parameters: orderIdParameter,
  },
  {
    name: 'classifyDelayReason',
    description: 'Whether the order is running late and the most likely cause, with the recorded evidence.',
    parameters: orderIdParameter,
  },
];

export const TOOL_NAMES = new Set(TOOL_DECLARATIONS.map((tool) => tool.name));

export interface ToolContext {
  customerId: string;
  now: number;
}

export type ToolResult = Record<string, unknown>;

const minutesAgo = (date: Date | null, now: number): number | null =>
  date ? Math.max(0, Math.round((now - date.getTime()) / 60_000)) : null;

const NOT_FOUND: ToolResult = {
  error: 'ORDER_NOT_FOUND',
  message: 'There is no order with that id on this customer account.',
};

const handlers: Record<string, (facts: OrderFacts, now: number) => ToolResult> = {
  getOrderDetails: (facts, now) => ({
    order_id: facts.orderId,
    status: facts.status,
    restaurant: facts.restaurantName,
    total: facts.total,
    items: facts.items,
    payment_status: facts.paymentStatus,
    placed_minutes_ago: minutesAgo(facts.createdAt, now),
    rider_assigned: facts.riderId !== null,
  }),

  getOrderStatus: (facts, now) => ({
    order_id: facts.orderId,
    status: facts.status,
    history: facts.history.map((row) => ({ status: row.to, minutes_ago: minutesAgo(row.at, now) })),
  }),

  getRiderLocation: (facts, now) => {
    if (!facts.riderId) {
      return { rider_assigned: false, location_available: false, message: 'No rider has been assigned yet.' };
    }
    if (!facts.rider) {
      return { rider_assigned: true, location_available: false, message: 'The rider has not shared a location yet.' };
    }
    return {
      rider_assigned: true,
      location_available: true,
      lat: facts.rider.lat,
      lng: facts.rider.lng,
      last_updated_seconds_ago: Math.max(0, Math.round((now - facts.rider.lastSeenMs) / 1000)),
      rider_online: facts.rider.online,
    };
  },

  calculateCurrentETA: (facts) =>
    facts.eta
      ? {
          available: true,
          eta_minutes: facts.eta.minutes,
          eta_seconds: facts.eta.seconds,
          distance_km: facts.eta.distanceKm,
        }
      : { available: false, reason: facts.etaUnavailableReason },

  getDispatchHistory: (facts, now) => ({
    offers_sent: facts.offers.total,
    offers_pending: facts.offers.pending,
    offers_expired: facts.offers.expired,
    offers_accepted: facts.offers.accepted,
    searches_without_available_rider: facts.attempts.noEligible,
    last_attempt_minutes_ago: minutesAgo(facts.attempts.lastAt, now),
  }),

  classifyDelayReason: (facts, now) => {
    const result = classifyDelay(facts, now);
    return {
      late: result.late,
      category: result.category,
      confidence: result.confidence,
      summary: result.summary,
      evidence: result.evidence,
    };
  },
};

export async function executeTool(name: string, args: Record<string, unknown>, context: ToolContext): Promise<ToolResult> {
  const handler = handlers[name];
  if (!handler) return { error: 'UNKNOWN_TOOL', message: `There is no tool called ${name}.` };

  const orderId = typeof args.order_id === 'string' ? args.order_id : '';
  if (!orderId) return { error: 'MISSING_ORDER_ID', message: 'order_id is required.' };

  const facts = await loadOrderFacts(orderId, context.now).catch(() => null);
  // A missing order and someone else's order get exactly the same answer.
  if (!facts || facts.customerId !== context.customerId) return NOT_FOUND;

  return handler(facts, context.now);
}
import { prisma } from '../../lib/prisma.js';
import { AppError } from '../../lib/errors.js';
import { classifyDelay, type DelayClassification } from './delay-classifier.js';
import { buildFallbackAnswer } from './support.answers.js';
import { loadOrderFacts, type OrderFacts } from './support.facts.js';

export interface SupportAnswer {
  answer: string;
  /**
   * ai: written by the language model from tool results.
   * database_fallback: fixed wording built from the recorded data (the AI was unavailable or its answer failed a check).
   * system: no order to talk about.
   */
  source: 'ai' | 'database_fallback' | 'system';
  fallback_reason?: string;
  order_id: string | null;
  tools_used: string[];
  delay?: { late: boolean; category: string; summary: string };
}

export interface GeneratedAnswer {
  text: string;
  toolsUsed: string[];
  /** Every tool result the model saw, so the answer can be checked against them. */
  toolResults: unknown[];
}

export interface SupportDeps {
  now?: number;
  /** Produces an AI answer, or throws when it cannot. Absent when no AI is configured. */
  generate?: (args: { customerId: string; question: string; facts: OrderFacts }) => Promise<GeneratedAnswer>;
  /** Checks an AI answer against the data. Returns what is wrong, or an empty list. */
  verify?: (generated: GeneratedAnswer, facts: OrderFacts, question: string) => string[];
}

async function resolveOrderId(customerId: string, orderId: string | undefined): Promise<string | null> {
  if (orderId) return orderId;
  const active = await prisma.order.findFirst({
    where: { customerId, status: { notIn: ['DELIVERED', 'CANCELLED'] } },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  });
  if (active) return active.id;
  const latest = await prisma.order.findFirst({
    where: { customerId },
    orderBy: { createdAt: 'desc' },
    select: { id: true },
  });
  return latest?.id ?? null;
}

export async function askSupport(
  input: { customerId: string; question: string; orderId?: string | undefined },
  deps: SupportDeps = {},
): Promise<SupportAnswer> {
  const now = deps.now ?? Date.now();
  const orderId = await resolveOrderId(input.customerId, input.orderId);

  if (!orderId) {
    return {
      answer: "I can't find any orders on your account yet, so there is nothing to look up.",
      source: 'system',
      order_id: null,
      tools_used: [],
    };
  }

  const facts = await loadOrderFacts(orderId, now);
  // A missing order and someone else's order look exactly the same to the caller.
  if (!facts || facts.customerId !== input.customerId) {
    throw new AppError(404, 'ORDER_NOT_FOUND', 'Order not found');
  }

  const classification = classifyDelay(facts, now);
  const delay = {
    late: classification.late,
    category: classification.category,
    summary: classification.summary,
  };
  const fallback = (reason: string, toolsUsed: string[] = []): SupportAnswer => ({
    answer: buildFallbackAnswer(facts, classification, input.question, now),
    source: 'database_fallback',
    fallback_reason: reason,
    order_id: facts.orderId,
    tools_used: toolsUsed,
    delay,
  });

  if (!deps.generate) return fallback('LLM_NOT_CONFIGURED');

  try {
    const generated = await deps.generate({ customerId: input.customerId, question: input.question, facts });
    const problems = deps.verify?.(generated, facts, input.question) ?? [];
    if (problems.length > 0) {
      return fallback(`UNGROUNDED_ANSWER: ${problems.join('; ')}`, generated.toolsUsed);
    }
    return {
      answer: generated.text,
      source: 'ai',
      order_id: facts.orderId,
      tools_used: generated.toolsUsed,
      delay,
    };
  } catch (error) {
    return fallback(`LLM_ERROR: ${error instanceof Error ? error.message.slice(0, 120) : 'unknown'}`);
  }
}

export type { DelayClassification };
import type { OrderFacts } from './support.facts.js';

/*
 * A last check on the model's answer. It cannot prove an answer is right, but it
 * catches the mistakes that matter most: numbers that no tool returned, and
 * claims that the order is delivered or cancelled when it is not. When a check
 * fails, the caller falls back to fixed wording built from the same data.
 */

const NUMBER_WORDS =
  'one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|ninety|hundred';

const numbersIn = (text: string): string[] => text.match(/\d+(?:\.\d+)?/g) ?? [];

export interface GuardInput {
  answer: string;
  question: string;
  facts: OrderFacts;
  /** Every tool result the model saw. */
  toolResults: unknown[];
}

/** Returns what is wrong with the answer. An empty list means it passed. */
export function verifyAnswer({ answer, question, facts, toolResults }: GuardInput): string[] {
  const problems: string[] = [];

  if (answer.trim().length === 0) return ['the answer is empty'];
  if (answer.length > 1_500) problems.push('the answer is too long');

  // 1. Every number must come from a tool result (or from the customer's own question).
  const allowed = new Set([...numbersIn(JSON.stringify(toolResults)), ...numbersIn(question)]);
  const unsupported = numbersIn(answer).filter((value) => !allowed.has(value));
  if (unsupported.length > 0) {
    problems.push(`numbers not found in the data: ${[...new Set(unsupported)].join(', ')}`);
  }

  // 2. Quantities written out in words cannot be checked, so they are not allowed.
  if (new RegExp(`\\b(${NUMBER_WORDS})\\b[\\s-]+(?:\\w+\\s+)?(?:minutes?|mins?|hours?|seconds?|km|kilometres?|kilometers?)\\b`, 'i').test(answer)) {
    problems.push('a quantity is written in words');
  }

  // 3. Strong claims about how the order ended must match the real status.
  if (facts.status !== 'DELIVERED' && /\b(has been|was|is|already|successfully) delivered\b|\bhas arrived\b/i.test(answer)) {
    problems.push('claims the order was delivered, but it was not');
  }
  if (facts.status !== 'CANCELLED' && /\b(has been|was|is|already) cancell?ed\b/i.test(answer)) {
    problems.push('claims the order was cancelled, but it was not');
  }

  return problems;
}
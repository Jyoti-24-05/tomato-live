import { describe, expect, it } from 'vitest';
import { verifyAnswer } from '../../src/modules/support/support.guard.js';
import type { OrderFacts } from '../../src/modules/support/support.facts.js';

const facts = { status: 'READY' } as OrderFacts;
const results = [{ eta_minutes: 12, eta_seconds: 700, distance_km: 2.35, status: 'READY' }, { evidence: ['The order was accepted 30 minutes ago'] }];

const check = (answer: string, status = 'READY', question = 'where is my order?') =>
  verifyAnswer({ answer, question, facts: { ...facts, status } as OrderFacts, toolResults: results });

describe('verifyAnswer', () => {
  it('accepts an answer whose numbers all come from the tools', () => {
    expect(check('Your order should arrive in about 12 minutes, roughly 2.35 km away.')).toEqual([]);
    expect(check('It was accepted 30 minutes ago and is ready.')).toEqual([]);
  });

  it('accepts an answer with no numbers at all', () => {
    expect(check('Your order is ready and a rider is on the way.')).toEqual([]);
  });

  it('rejects a number the tools never returned', () => {
    expect(check('It will arrive in about 15 minutes.')[0]).toContain('numbers not found in the data: 15');
  });

  it('allows numbers the customer wrote in their own question', () => {
    expect(check('Yes, 25 minutes have not passed yet.', 'READY', 'Is 25 minutes too long?')).toEqual([]);
  });

  it('rejects quantities written in words, which cannot be checked', () => {
    expect(check('It should be there in about twelve minutes.')).toContain('a quantity is written in words');
    expect(check('Roughly five minutes away.')).toContain('a quantity is written in words');
  });

  it('rejects claiming delivery or cancellation that did not happen', () => {
    expect(check('Your order has been delivered.')).toContain('claims the order was delivered, but it was not');
    expect(check('Your order has arrived!')).toContain('claims the order was delivered, but it was not');
    expect(check('Your order was cancelled.')).toContain('claims the order was cancelled, but it was not');
  });

  it('allows those claims when they are true', () => {
    expect(check('Your order has been delivered.', 'DELIVERED')).toEqual([]);
    expect(check('Your order was cancelled.', 'CANCELLED')).toEqual([]);
  });

  it('does not mistake "not delivered yet" for a delivery claim', () => {
    expect(check('Your order has not been delivered yet.')).toEqual([]);
  });

  it('rejects empty and overlong answers', () => {
    expect(check('   ')).toEqual(['the answer is empty']);
    expect(check('word '.repeat(400))).toContain('the answer is too long');
  });
});
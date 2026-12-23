import { describe, expect, it } from 'vitest';
import {
  computeSignature,
  signWebhook,
  verifyWebhookSignature,
} from '../../src/modules/payments/webhook-signature.js';

const SECRET = 'whsec_aiopen_r2_test';
const body = Buffer.from('{"id":"evt_1","type":"payment.succeeded"}');
const NOW = 1_800_000_000;

function verify(header: string | undefined, overrides: { rawBody?: Buffer; nowSeconds?: number } = {}) {
  return verifyWebhookSignature({
    header,
    rawBody: overrides.rawBody ?? body,
    secret: SECRET,
    toleranceSeconds: 300,
    nowSeconds: overrides.nowSeconds ?? NOW,
  });
}

describe('webhook signature', () => {
  it('matches the documented formula', () => {
    // HMAC-SHA256(secret, "<t>.<raw body>")
    const expected = computeSignature(SECRET, NOW, body);
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
    expect(signWebhook(SECRET, body, NOW)).toBe(`t=${NOW},v1=${expected}`);
  });

  it('accepts a correct signature', () => {
    expect(verify(signWebhook(SECRET, body, NOW))).toEqual({ ok: true, timestamp: NOW });
  });

  it('rejects a missing header', () => {
    expect(verify(undefined)).toEqual({ ok: false, reason: 'MISSING' });
  });

  it.each(['garbage', 't=abc,v1=00', `t=${NOW}`, 'v1=abcd', ''])('rejects malformed header %j', (header) => {
    const result = verify(header);
    expect(result.ok).toBe(false);
  });

  it('rejects a signature made with another secret', () => {
    expect(verify(signWebhook('whsec_wrong', body, NOW))).toEqual({ ok: false, reason: 'MISMATCH' });
  });

  it('rejects a changed body', () => {
    const header = signWebhook(SECRET, body, NOW);
    expect(verify(header, { rawBody: Buffer.from('{"id":"evt_1","type":"payment.failed"}') })).toEqual({
      ok: false,
      reason: 'MISMATCH',
    });
  });

  it('rejects a signature that is not 64 hex characters', () => {
    expect(verify(`t=${NOW},v1=abc123`)).toEqual({ ok: false, reason: 'MISMATCH' });
  });

  it('rejects old and far-future timestamps', () => {
    expect(verify(signWebhook(SECRET, body, NOW - 301))).toEqual({ ok: false, reason: 'STALE' });
    expect(verify(signWebhook(SECRET, body, NOW + 301))).toEqual({ ok: false, reason: 'STALE' });
    expect(verify(signWebhook(SECRET, body, NOW - 299)).ok).toBe(true);
  });

  it('cannot reuse a signature with a different timestamp', () => {
    const real = computeSignature(SECRET, NOW - 1000, body);
    expect(verify(`t=${NOW},v1=${real}`)).toEqual({ ok: false, reason: 'MISMATCH' });
  });

  it('accepts any matching v1 value, to allow secret rotation', () => {
    const good = computeSignature(SECRET, NOW, body);
    expect(verify(`t=${NOW},v1=${'0'.repeat(64)},v1=${good}`).ok).toBe(true);
  });
});
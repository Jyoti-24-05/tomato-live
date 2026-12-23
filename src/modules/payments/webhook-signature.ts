import { createHmac, timingSafeEqual } from 'node:crypto';

export type SignatureFailure = 'MISSING' | 'MALFORMED' | 'MISMATCH' | 'STALE';

export type SignatureResult =
  | { ok: true; timestamp: number }
  | { ok: false; reason: SignatureFailure };

/** HMAC-SHA256(secret, "<t>.<raw body>") as lowercase hex. */
export function computeSignature(secret: string, timestamp: number, rawBody: Buffer | string): string {
  return createHmac('sha256', secret).update(`${timestamp}.`).update(rawBody).digest('hex');
}

/** Builds a valid "X-Signature" header value. Used by tests and the demo script. */
export function signWebhook(
  secret: string,
  rawBody: Buffer | string,
  timestamp: number = Math.floor(Date.now() / 1000),
): string {
  return `t=${timestamp},v1=${computeSignature(secret, timestamp, rawBody)}`;
}

function parseHeader(header: string): { timestamp: number; signatures: string[] } | null {
  let timestamp: number | null = null;
  const signatures: string[] = [];

  for (const part of header.split(',')) {
    const index = part.indexOf('=');
    if (index === -1) return null;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (key === 't') {
      if (!/^\d{1,12}$/.test(value)) return null;
      timestamp = Number(value);
    } else if (key === 'v1') {
      signatures.push(value);
    }
  }

  if (timestamp === null || signatures.length === 0) return null;
  return { timestamp, signatures };
}

function safeEqualHex(expected: string, provided: string): boolean {
  if (!/^[0-9a-fA-F]{64}$/.test(provided)) return false;
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(provided, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

interface VerifyOptions {
  header: string | undefined;
  rawBody: Buffer;
  secret: string;
  toleranceSeconds: number;
  nowSeconds?: number;
}

/**
 * Checks the signature over the raw bytes first, then the timestamp window.
 * Any v1 value may match, which allows secret rotation.
 */
export function verifyWebhookSignature(options: VerifyOptions): SignatureResult {
  const { header, rawBody, secret, toleranceSeconds } = options;
  if (!header) return { ok: false, reason: 'MISSING' };

  const parsed = parseHeader(header);
  if (!parsed) return { ok: false, reason: 'MALFORMED' };

  const expected = computeSignature(secret, parsed.timestamp, rawBody);
  const matches = parsed.signatures.some((signature) => safeEqualHex(expected, signature));
  if (!matches) return { ok: false, reason: 'MISMATCH' };

  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - parsed.timestamp) > toleranceSeconds) {
    return { ok: false, reason: 'STALE' };
  }

  return { ok: true, timestamp: parsed.timestamp };
}
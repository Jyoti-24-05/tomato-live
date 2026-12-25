import express, { Router } from 'express';
import { env } from '../../config/env.js';
import { AppError } from '../../lib/errors.js';
import { publishOrderEvent } from '../tracking/tracking.events.js';
import { webhookEventSchema } from './payment.schemas.js';
import { isHandledEventType, processWebhookEvent } from './payment.service.js';
import { verifyWebhookSignature, type SignatureFailure } from './webhook-signature.js';

export const paymentRouter = Router();

const FAILURES: Record<SignatureFailure, { status: number; code: string; message: string }> = {
  MISSING: { status: 401, code: 'SIGNATURE_MISSING', message: 'X-Signature header is required' },
  MALFORMED: { status: 400, code: 'SIGNATURE_MALFORMED', message: 'X-Signature header is malformed' },
  MISMATCH: { status: 401, code: 'INVALID_SIGNATURE', message: 'Webhook signature is invalid' },
  STALE: { status: 401, code: 'STALE_TIMESTAMP', message: 'Webhook timestamp is outside the allowed window' },
};

// express.raw keeps the body as an untouched Buffer, which is what the signature covers.
paymentRouter.post(
  '/webhook',
  express.raw({ type: () => true, limit: '100kb' }),
  async (req, res) => {
    const rawBody: unknown = req.body;
    if (!Buffer.isBuffer(rawBody) || rawBody.length === 0) {
      throw new AppError(400, 'EMPTY_BODY', 'Webhook body is required');
    }

    const verification = verifyWebhookSignature({
      header: req.header('X-Signature'),
      rawBody,
      secret: env.PAYMENT_WEBHOOK_SECRET,
      toleranceSeconds: env.WEBHOOK_TOLERANCE_SECONDS,
    });
    if (!verification.ok) {
      const failure = FAILURES[verification.reason];
      throw new AppError(failure.status, failure.code, failure.message);
    }

    // Only after the signature is verified is the body parsed.
    let json: unknown;
    try {
      json = JSON.parse(rawBody.toString('utf8'));
    } catch {
      throw new AppError(400, 'INVALID_JSON', 'Webhook body is not valid JSON');
    }
    const event = webhookEventSchema.parse(json);

    if (!isHandledEventType(event.type)) {
      res.json({ received: true, outcome: 'IGNORED' });
      return;
    }

    const result = await processWebhookEvent(event);
    if (result.outcome === 'ACCEPTED') {
      await publishOrderEvent(event.data.order_id); // wake up anyone tracking this order
    }
    res.json({
      received: true,
      outcome: result.outcome,
      duplicate: result.outcome === 'DUPLICATE',
      order_status: result.orderStatus,
    });
  },
);
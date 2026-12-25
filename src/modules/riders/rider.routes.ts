import { Router } from 'express';
import { z } from 'zod';
import { AppError } from '../../lib/errors.js';
import { authenticate, authorize } from '../../middleware/auth.js';
import { validateBody, validateParams } from '../../middleware/validate.js';
import { acceptOffer, listPendingOffers } from '../dispatch/dispatch.service.js';
import { publishLocation, publishOrderEvent } from '../tracking/tracking.events.js';
import { getRiderPresence, recordLocation } from './rider-location.service.js';
import { locationSchema, riderIdParamSchema } from './rider.schemas.js';

export const riderRouter = Router();

const offerParamsSchema = z.object({ id: z.uuid(), offerId: z.uuid() });

riderRouter.use(authenticate);

// High-frequency endpoint: it only touches Redis, never PostgreSQL.
riderRouter.post(
  '/:id/location',
  authorize('RIDER'),
  validateParams(riderIdParamSchema),
  validateBody(locationSchema),
  async (req, res) => {
    const { id } = req.params as { id: string };
    if (id !== req.user!.id) {
      throw new AppError(403, 'FORBIDDEN', 'Riders can only report their own location');
    }

    const { lat, lng } = req.body as { lat: number; lng: number };
    const now = Date.now();
    await recordLocation(id, lat, lng, now);
    await publishLocation(id, lat, lng, now); // customers tracking this rider's order see it live

    res.json({ status: 'ok', rider_id: id, lat, lng, last_seen: new Date(now).toISOString() });
  },
);

riderRouter.get('/:id/location', validateParams(riderIdParamSchema), async (req, res) => {
  const { id } = req.params as { id: string };
  const user = req.user!;
  if (user.role !== 'ADMIN' && !(user.role === 'RIDER' && user.id === id)) {
    throw new AppError(403, 'FORBIDDEN', 'You cannot view this rider');
  }

  const presence = await getRiderPresence(id);
  if (!presence) {
    res.json({ rider_id: id, status: 'OFFLINE', lat: null, lng: null, last_seen: null });
    return;
  }

  res.json({
    rider_id: id,
    status: presence.online ? 'ONLINE' : 'OFFLINE',
    lat: presence.lat,
    lng: presence.lng,
    last_seen: new Date(presence.lastSeenMs).toISOString(),
  });
});

// Offers waiting for this rider to accept. The response shape is fixed by the API contract.
riderRouter.get('/:id/offers', validateParams(riderIdParamSchema), async (req, res) => {
  const { id } = req.params as { id: string };
  const user = req.user!;
  if (user.role !== 'ADMIN' && !(user.role === 'RIDER' && user.id === id)) {
    throw new AppError(403, 'FORBIDDEN', "You cannot view this rider's offers");
  }

  res.json({ offers: await listPendingOffers(id) });
});

riderRouter.post(
  '/:id/offers/:offerId/accept',
  authorize('RIDER'),
  validateParams(offerParamsSchema),
  async (req, res) => {
    const { id, offerId } = req.params as { id: string; offerId: string };
    if (id !== req.user!.id) {
      throw new AppError(403, 'FORBIDDEN', 'Riders can only accept their own offers');
    }

    const result = await acceptOffer(id, offerId);
    if (!result.alreadyAccepted) {
      await publishOrderEvent(result.orderId); // the customer now sees who is coming
    }
    res.json({
      offer_id: result.offerId,
      order_id: result.orderId,
      rider_id: id,
      status: 'ACCEPTED',
      already_accepted: result.alreadyAccepted,
    });
  },
);
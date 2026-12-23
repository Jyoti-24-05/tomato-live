import { z } from 'zod';
import { MAX_GEO_LATITUDE } from './rider-location.service.js';

const lat = z.number().min(-MAX_GEO_LATITUDE).max(MAX_GEO_LATITUDE);
const lng = z.number().min(-180).max(180);

/** Accepts { lat, lng } or { latitude, longitude }. */
export const locationSchema = z
  .object({
    lat: lat.optional(),
    lng: lng.optional(),
    latitude: lat.optional(),
    longitude: lng.optional(),
  })
  .superRefine((raw, ctx) => {
    if ((raw.lat ?? raw.latitude) === undefined) {
      ctx.addIssue({ code: 'custom', path: ['lat'], message: 'lat is required' });
    }
    if ((raw.lng ?? raw.longitude) === undefined) {
      ctx.addIssue({ code: 'custom', path: ['lng'], message: 'lng is required' });
    }
  })
  .transform((raw) => ({
    lat: (raw.lat ?? raw.latitude) as number,
    lng: (raw.lng ?? raw.longitude) as number,
  }));

export const riderIdParamSchema = z.object({ id: z.uuid() });
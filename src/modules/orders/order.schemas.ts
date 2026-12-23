import { z } from 'zod';
import { OrderStatus } from '../../generated/prisma/enums.js';

const latLng = z.object({
  lat: z.number().min(-90).max(90),
  lng: z.number().min(-180).max(180),
});

const rawItem = z.object({
  name: z.string().trim().min(1).max(120),
  quantity: z.int().min(1).max(50).default(1),
  price: z.int().min(0).max(100_000).optional(),
  unit_price: z.int().min(0).max(100_000).optional(),
});

const rawCreateOrder = z.object({
  restaurant_id: z.uuid().optional(),
  restaurantId: z.uuid().optional(),
  items: z.array(rawItem).min(1).max(50).optional(),
  total: z.int().min(1).max(100_000_000).optional(),
  drop: latLng.optional(),
  delivery_location: latLng.optional(),
});

export interface CreateOrderInput {
  restaurantId: string;
  items: { name: string; quantity: number; price: number }[];
  drop: { lat: number; lng: number } | null;
}

/**
 * Accepts { restaurant_id, items: [{ name, quantity, price }], drop?: { lat, lng } }.
 * Prices are integers in the smallest currency unit. If no items are sent, a
 * positive integer "total" creates a single-line order. When both are sent, the
 * items win and "total" is ignored.
 */
export const createOrderSchema = rawCreateOrder
  .superRefine((raw, ctx) => {
    if (!raw.restaurant_id && !raw.restaurantId) {
      ctx.addIssue({ code: 'custom', path: ['restaurant_id'], message: 'restaurant_id is required' });
    }
    if (!raw.items && raw.total === undefined) {
      ctx.addIssue({ code: 'custom', path: ['items'], message: 'items (or total) is required' });
    }
    raw.items?.forEach((item, index) => {
      if (item.price === undefined && item.unit_price === undefined) {
        ctx.addIssue({ code: 'custom', path: ['items', index, 'price'], message: 'price is required' });
      }
    });
  })
  .transform(
    (raw): CreateOrderInput => ({
      restaurantId: (raw.restaurant_id ?? raw.restaurantId) as string,
      items: raw.items
        ? raw.items.map((item) => ({
            name: item.name,
            quantity: item.quantity,
            price: (item.price ?? item.unit_price) as number,
          }))
        : [{ name: 'Order', quantity: 1, price: raw.total as number }],
      drop: raw.drop ?? raw.delivery_location ?? null,
    }),
  );

export const idempotencyKeySchema = z.string().trim().min(1).max(255);

export const idParamSchema = z.object({ id: z.uuid() });

export const changeStatusSchema = z.object({ status: z.enum(OrderStatus) });

export const restaurantOrdersQuerySchema = z.object({
  status: z.enum(OrderStatus).optional(),
});
import { z } from 'zod';

export const webhookEventSchema = z.object({
  id: z.string().min(1).max(255),
  type: z.string().min(1).max(100),
  data: z.object({
    order_id: z.string().min(1).max(100),
    amount: z.int().min(0),
  }),
});

export type WebhookEvent = z.infer<typeof webhookEventSchema>;
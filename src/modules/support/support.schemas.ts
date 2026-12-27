import { z } from 'zod';

export const askSchema = z
  .object({
    question: z.string().trim().min(1, 'question is required').max(500),
    order_id: z.uuid().optional(),
    orderId: z.uuid().optional(),
  })
  .transform((raw) => ({ question: raw.question, orderId: raw.order_id ?? raw.orderId }));

export type AskBody = z.infer<typeof askSchema>;
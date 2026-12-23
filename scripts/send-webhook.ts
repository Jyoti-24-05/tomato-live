import 'dotenv/config';
import { parseArgs } from 'node:util';
import { signWebhook } from '../src/modules/payments/webhook-signature.js';

const { values } = parseArgs({
  options: {
    order: { type: 'string' },
    amount: { type: 'string' },
    type: { type: 'string', default: 'payment.succeeded' },
    id: { type: 'string' },
    url: { type: 'string', default: `http://localhost:${process.env.PORT ?? '3000'}` },
  },
});

const secret = process.env.PAYMENT_WEBHOOK_SECRET;
if (!secret || !values.order || !values.amount) {
  console.error(
    'Usage: npm run webhook:send -- --order <orderId> --amount <total> [--type payment.succeeded] [--id evt_x] [--url https://host]\n' +
      'PAYMENT_WEBHOOK_SECRET must be set in .env or the environment.',
  );
  process.exit(1);
}

const body = JSON.stringify({
  id: values.id ?? `evt_${Date.now()}`,
  type: values.type,
  data: { order_id: values.order, amount: Number(values.amount) },
});

const response = await fetch(`${values.url}/api/payments/webhook`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', 'X-Signature': signWebhook(secret, body) },
  body,
});

console.log(response.status, await response.text());
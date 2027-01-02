type Json = Record<string, unknown>;

const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });
const jsonContent = (schema: Json): Json => ({ 'application/json': { schema } });
const problem = (description: string): Json => ({ description, content: jsonContent(ref('Error')) });
const bearer = [{ bearerAuth: [] }];

export const webPaths: Json = {
  '/api/auth/me': {
    get: {
      tags: ['Auth'],
      summary: 'The logged-in user, with role-specific details',
      description: 'A rider gets `profile.capacity` and `profile.active_load`; a restaurant gets `profile.lat` and `profile.lng`.',
      security: bearer,
      responses: {
        '200': {
          description: 'Current user',
          content: jsonContent({
            type: 'object',
            properties: {
              user: {
                type: 'object',
                properties: {
                  id: { type: 'string', format: 'uuid' },
                  email: { type: 'string' },
                  name: { type: 'string' },
                  role: { type: 'string', enum: ['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'] },
                  profile: { type: 'object', nullable: true, additionalProperties: true },
                },
              },
            },
          }),
        },
        '401': problem('Missing, invalid or expired token'),
      },
    },
  },
  '/api/orders/{id}/mock-payment': {
    post: {
      tags: ['Payments'],
      summary: 'Demo payment for the web app (customers, own order)',
      description:
        'Only exists when `ENABLE_MOCK_PAYMENT=true`. Runs the same verified payment logic as the webhook, for the order total. `simulate: "failure"` records a failed payment, leaving the order unpaid so payment can be retried.',
      security: bearer,
      parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string', format: 'uuid' } }],
      requestBody: {
        required: false,
        content: jsonContent({
          type: 'object',
          properties: { simulate: { type: 'string', enum: ['success', 'failure'], default: 'success' } },
        }),
      },
      responses: {
        '200': {
          description: 'Result',
          content: jsonContent({
            type: 'object',
            properties: {
              outcome: { type: 'string', enum: ['ACCEPTED', 'DUPLICATE', 'ALREADY_PAID', 'ORDER_CANCELLED', 'RECORDED'] },
              order_status: { type: 'string' },
            },
          }),
        },
        '401': problem('Missing or invalid token'),
        '403': problem('Customers only'),
        '404': problem('Order not found (or not yours)'),
      },
    },
  },
};

// Adds the order list to the existing "/api/orders" path, which already has POST.
export const orderListOperation: Json = {
  tags: ['Orders'],
  summary: "List the logged-in user's orders, newest first",
  description:
    'Customers see their own orders, restaurants their own, riders the orders assigned to them, admins all orders.',
  security: bearer,
  parameters: [
    { name: 'status', in: 'query', required: false, schema: ref('OrderStatus') },
    { name: 'limit', in: 'query', required: false, schema: { type: 'integer', minimum: 1, maximum: 100, default: 30 } },
  ],
  responses: {
    '200': {
      description: 'Orders',
      content: jsonContent({ type: 'object', properties: { orders: { type: 'array', items: ref('Order') } } }),
    },
    '400': problem('Invalid status or limit'),
    '401': problem('Missing or invalid token'),
  },
};
/*
 * OpenAPI 3.0 description of the API, served at /docs (interactive) and /docs.json.
 * Every endpoint of the contract is described here, with the exact paths and shapes.
 */

type Json = Record<string, unknown>;

const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });
const jsonContent = (schema: Json, example?: unknown): Json => ({
  'application/json': { schema, ...(example !== undefined && { example }) },
});
const body = (schema: Json, example?: unknown): Json => ({ required: true, content: jsonContent(schema, example) });
const ok = (description: string, schema: Json, example?: unknown): Json => ({
  description,
  content: jsonContent(schema, example),
});
const problem = (description: string): Json => ({ description, content: jsonContent(ref('Error')) });

const bearer = [{ bearerAuth: [] }];
const idParam = (name = 'id', description = 'Resource id (UUID)'): Json => ({
  name,
  in: 'path',
  required: true,
  description,
  schema: { type: 'string', format: 'uuid' },
});

const authErrors = {
  '401': problem('Missing, invalid or expired token'),
  '403': problem('Not allowed for this role or not the owner'),
};

const uuidExample = '3f2b9c1e-8d4a-4b6e-9f0a-1c2d3e4f5a6b';

export const openApiDocument: Json = {
  openapi: '3.0.3',
  info: {
    title: 'Tomato Live: Order Dispatch and Live Tracking API',
    version: '1.0.0',
    description: [
      'Backend for order dispatch and live tracking.',
      '',
      '**Flow.** A customer places an order (idempotent), a signed payment webhook accepts it, the restaurant marks it READY, ',
      'a queue worker offers it to the nearest available rider (30 second offers), the rider accepts, and the customer ',
      'follows the rider live over Server-Sent Events.',
      '',
      '**Errors** always look like `{ "error": { "code", "message", "details?", "requestId" } }`.',
      '',
      '**Money** is an integer in the smallest currency unit.',
    ].join('\n'),
  },
  servers: [{ url: '/', description: 'This server' }],
  tags: [
    { name: 'Auth' },
    { name: 'Orders' },
    { name: 'Restaurants' },
    { name: 'Riders' },
    { name: 'Payments' },
    { name: 'Evaluation', description: 'Test hooks, available only when ENABLE_EVAL_HOOKS=true' },
    { name: 'Health' },
  ],
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
    },
    schemas: {
      Error: {
        type: 'object',
        properties: {
          error: {
            type: 'object',
            required: ['code', 'message'],
            properties: {
              code: { type: 'string', example: 'VALIDATION_ERROR' },
              message: { type: 'string' },
              details: {},
              requestId: { type: 'string' },
            },
          },
        },
      },
      OrderStatus: {
        type: 'string',
        enum: ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED', 'CANCELLED'],
      },
      LatLng: {
        type: 'object',
        required: ['lat', 'lng'],
        properties: { lat: { type: 'number', example: 23.36 }, lng: { type: 'number', example: 85.33 } },
      },
      OrderItem: {
        type: 'object',
        required: ['name', 'price'],
        properties: {
          name: { type: 'string', example: 'Biryani' },
          quantity: { type: 'integer', minimum: 1, maximum: 50, default: 1 },
          price: { type: 'integer', minimum: 0, description: 'Unit price in the smallest currency unit', example: 150 },
        },
      },
      CreateOrderRequest: {
        type: 'object',
        required: ['restaurant_id'],
        description: 'Send `items`, or a single positive integer `total` for a one-line order. If both are sent, items win.',
        properties: {
          restaurant_id: { type: 'string', format: 'uuid' },
          items: { type: 'array', minItems: 1, maxItems: 50, items: ref('OrderItem') },
          total: { type: 'integer', minimum: 1 },
          drop: { ...ref('LatLng'), description: 'Delivery location. Defaults to the restaurant location.' },
        },
      },
      Order: {
        type: 'object',
        required: ['id', 'status', 'total'],
        properties: {
          id: { type: 'string', format: 'uuid' },
          status: ref('OrderStatus'),
          total: { type: 'integer', example: 340 },
          customer_id: { type: 'string', format: 'uuid' },
          restaurant_id: { type: 'string', format: 'uuid' },
          rider_id: { type: 'string', format: 'uuid', nullable: true },
          payment_status: { type: 'string', enum: ['PENDING', 'SUCCEEDED', 'REFUND_PENDING'], nullable: true },
          items: { type: 'array', items: ref('OrderItem') },
          drop: ref('LatLng'),
          created_at: { type: 'string', format: 'date-time' },
          updated_at: { type: 'string', format: 'date-time' },
          paid_at: { type: 'string', format: 'date-time', nullable: true },
          ready_at: { type: 'string', format: 'date-time', nullable: true },
          assigned_at: { type: 'string', format: 'date-time', nullable: true },
          picked_up_at: { type: 'string', format: 'date-time', nullable: true },
          delivered_at: { type: 'string', format: 'date-time', nullable: true },
          cancelled_at: { type: 'string', format: 'date-time', nullable: true },
        },
      },
      ChangeStatusRequest: {
        type: 'object',
        required: ['status'],
        properties: { status: ref('OrderStatus') },
      },
      RegisterRequest: {
        type: 'object',
        required: ['email', 'password', 'name', 'role'],
        description: 'RESTAURANT also needs `lat` and `lng`. RIDER may send `capacity` (default 2). ADMIN cannot self-register.',
        properties: {
          email: { type: 'string', format: 'email' },
          password: { type: 'string', minLength: 8, maxLength: 72, description: 'At least one letter and one digit' },
          name: { type: 'string' },
          role: { type: 'string', enum: ['CUSTOMER', 'RESTAURANT', 'RIDER'] },
          lat: { type: 'number' },
          lng: { type: 'number' },
          capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 },
        },
      },
      LoginRequest: {
        type: 'object',
        required: ['email', 'password'],
        properties: { email: { type: 'string', format: 'email' }, password: { type: 'string' } },
      },
      User: {
        type: 'object',
        properties: {
          id: { type: 'string', format: 'uuid' },
          email: { type: 'string' },
          name: { type: 'string' },
          role: { type: 'string', enum: ['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN'] },
        },
      },
      AuthResult: {
        type: 'object',
        properties: { token: { type: 'string', description: 'JWT for the Authorization header' }, user: ref('User') },
      },
      LocationRequest: {
        type: 'object',
        description: 'Latitude must be within ±85.05 because of the geo index. `latitude`/`longitude` are accepted as alternatives.',
        required: ['lat', 'lng'],
        properties: { lat: { type: 'number', minimum: -85.05, maximum: 85.05 }, lng: { type: 'number', minimum: -180, maximum: 180 } },
      },
      Offers: {
        type: 'object',
        required: ['offers'],
        properties: {
          offers: {
            type: 'array',
            items: {
              type: 'object',
              required: ['offer_id', 'order_id'],
              properties: { offer_id: { type: 'string', format: 'uuid' }, order_id: { type: 'string', format: 'uuid' } },
            },
          },
        },
      },
      WebhookEvent: {
        type: 'object',
        required: ['id', 'type', 'data'],
        properties: {
          id: { type: 'string', example: 'evt_123', description: 'Unique event id. A repeat is processed only once.' },
          type: { type: 'string', example: 'payment.succeeded', description: '`payment.succeeded` or `payment.failed`; other types are ignored' },
          data: {
            type: 'object',
            required: ['order_id', 'amount'],
            properties: {
              order_id: { type: 'string' },
              amount: { type: 'integer', description: 'Must equal the order total', example: 100 },
            },
          },
        },
      },
      WebhookResult: {
        type: 'object',
        properties: {
          received: { type: 'boolean' },
          outcome: { type: 'string', enum: ['ACCEPTED', 'DUPLICATE', 'ALREADY_PAID', 'ORDER_CANCELLED', 'RECORDED', 'IGNORED'] },
          duplicate: { type: 'boolean' },
          order_status: ref('OrderStatus'),
        },
      },
      EvalActorsRequest: {
        type: 'object',
        properties: {
          riders: { type: 'integer', minimum: 0, maximum: 500, example: 10 },
          restaurants: { type: 'integer', minimum: 0, maximum: 500, example: 5 },
          customers: { type: 'integer', minimum: 0, maximum: 500, example: 10 },
          near: ref('LatLng'),
          rider_capacity: { type: 'integer', minimum: 1, maximum: 10, default: 2 },
        },
      },
      EvalActorsResponse: {
        type: 'object',
        properties: {
          riders: {
            type: 'array',
            items: {
              type: 'object',
              properties: { id: { type: 'string' }, token: { type: 'string' }, capacity: { type: 'integer' } },
            },
          },
          restaurants: {
            type: 'array',
            items: { type: 'object', properties: { id: { type: 'string' }, token: { type: 'string' } } },
          },
          customers: {
            type: 'array',
            items: { type: 'object', properties: { id: { type: 'string' }, token: { type: 'string' } } },
          },
        },
      },
      TrackEvent: {
        type: 'object',
        description: 'Payload of every tracking event. `eta_seconds` is null whenever an estimate would be a guess.',
        properties: {
          type: { type: 'string', enum: ['snapshot', 'location', 'status'] },
          order_id: { type: 'string', format: 'uuid' },
          status: ref('OrderStatus'),
          rider_id: { type: 'string', nullable: true },
          rider_location: {
            nullable: true,
            type: 'object',
            properties: { lat: { type: 'number' }, lng: { type: 'number' }, updated_at: { type: 'string', format: 'date-time' } },
          },
          lat: { type: 'number', nullable: true },
          lng: { type: 'number', nullable: true },
          eta_seconds: { type: 'integer', nullable: true },
          eta_minutes: { type: 'integer', nullable: true },
          distance_km: { type: 'number', nullable: true },
          updated_at: { type: 'string', format: 'date-time' },
          timestamp: { type: 'string', format: 'date-time' },
        },
      },
    },
  },
  paths: {
    '/health': {
      get: {
        tags: ['Health'],
        summary: 'Liveness check',
        security: [],
        responses: { '200': ok('The process is running', { type: 'object', properties: { status: { type: 'string', example: 'ok' } } }) },
      },
    },
    '/health/ready': {
      get: {
        tags: ['Health'],
        summary: 'Readiness check (PostgreSQL and Redis)',
        security: [],
        responses: {
          '200': ok('Dependencies are reachable', { type: 'object', properties: { status: { type: 'string', example: 'ready' } } }),
          '503': ok('A dependency is down', { type: 'object', properties: { status: { type: 'string', example: 'unavailable' } } }),
        },
      },
    },
    '/api/auth/register': {
      post: {
        tags: ['Auth'],
        summary: 'Create an account',
        security: [],
        requestBody: body(ref('RegisterRequest'), { email: 'ada@example.com', password: 'Secret123', name: 'Ada', role: 'CUSTOMER' }),
        responses: {
          '201': ok('Account created', ref('AuthResult')),
          '400': problem('Validation failed'),
          '409': problem('Email already registered'),
        },
      },
    },
    '/api/auth/login': {
      post: {
        tags: ['Auth'],
        summary: 'Log in and receive a JWT',
        security: [],
        requestBody: body(ref('LoginRequest')),
        responses: { '200': ok('Logged in', ref('AuthResult')), '400': problem('Validation failed'), '401': problem('Invalid email or password') },
      },
    },
    '/api/auth/me': {
      get: {
        tags: ['Auth'],
        summary: 'The logged-in user',
        security: bearer,
        responses: { '200': ok('Current user', { type: 'object', properties: { user: ref('User') } }), '401': authErrors['401'] },
      },
    },
    '/api/orders': {
      post: {
        tags: ['Orders'],
        summary: 'Place an order (customers only, idempotent)',
        description:
          'Requires the `Idempotency-Key` header. Repeating the same key with the same body returns the same order (header `Idempotent-Replayed: true`). The same key with a different body returns 422.',
        security: bearer,
        parameters: [
          {
            name: 'Idempotency-Key',
            in: 'header',
            required: true,
            schema: { type: 'string', minLength: 1, maxLength: 255 },
            example: 'order-2026-12-26-0001',
          },
        ],
        requestBody: body(ref('CreateOrderRequest'), {
          restaurant_id: uuidExample,
          items: [{ name: 'Biryani', quantity: 2, price: 150 }],
        }),
        responses: {
          '201': ok('Order placed (or the original order, for a repeated key)', ref('Order')),
          '400': problem('Validation failed or Idempotency-Key missing'),
          '404': problem('Restaurant not found'),
          '422': problem('Idempotency-Key reused with a different body'),
          ...authErrors,
        },
      },
    },
    '/api/orders/{id}': {
      get: {
        tags: ['Orders'],
        summary: 'Get an order',
        description: "Visible to the order's customer, its restaurant, its assigned rider and admins.",
        security: bearer,
        parameters: [idParam()],
        responses: { '200': ok('The order', ref('Order')), '404': problem('Order not found'), ...authErrors },
      },
    },
    '/api/orders/{id}/status': {
      post: {
        tags: ['Orders'],
        summary: "Change an order's status",
        description: [
          'Legal moves: PLACED→ACCEPTED→READY→PICKED_UP→DELIVERED.',
          '',
          '- ACCEPTED: restaurant or admin, only after payment succeeded (the payment webhook normally does this).',
          '- READY: restaurant or admin. This queues dispatch; no rider is assigned inside the request.',
          '- PICKED_UP, DELIVERED: the assigned rider or an admin.',
          '- CANCELLED: customer or restaurant while PLACED or ACCEPTED; admin also while READY; never after pickup.',
          '',
          'Illegal moves return 409.',
        ].join('\n'),
        security: bearer,
        parameters: [idParam()],
        requestBody: body(ref('ChangeStatusRequest'), { status: 'READY' }),
        responses: {
          '200': ok('Updated order', ref('Order')),
          '400': problem('Unknown status value'),
          '404': problem('Order not found'),
          '409': problem('Illegal transition, or payment required'),
          ...authErrors,
        },
      },
    },
    '/api/orders/{id}/track': {
      get: {
        tags: ['Orders'],
        summary: 'Live tracking (Server-Sent Events)',
        description: [
          'Opens an event stream. Send the JWT in the `Authorization` header (browser `EventSource` cannot, so use `fetch` streaming).',
          '',
          'Events: `snapshot` (first, always), `location` (rider moved), `status` (order or rider changed), `end` (order finished; close the stream).',
          'Every event carries the full state (see TrackEvent), so reconnecting simply starts with a fresh snapshot.',
          'A `: heartbeat` comment is sent every 15 seconds.',
        ].join('\n'),
        security: bearer,
        parameters: [idParam()],
        responses: {
          '200': { description: 'Event stream', content: { 'text/event-stream': { schema: ref('TrackEvent') } } },
          '404': problem('Order not found'),
          ...authErrors,
        },
      },
    },
    '/api/restaurants': {
      get: {
        tags: ['Restaurants'],
        summary: 'List restaurants',
        security: bearer,
        responses: {
          '200': ok('Restaurants', {
            type: 'object',
            properties: {
              restaurants: {
                type: 'array',
                items: { type: 'object', properties: { id: { type: 'string' }, name: { type: 'string' }, lat: { type: 'number' }, lng: { type: 'number' } } },
              },
            },
          }),
          '401': authErrors['401'],
        },
      },
    },
    '/api/restaurants/me/orders': {
      get: {
        tags: ['Restaurants'],
        summary: "The restaurant's own order queue (restaurants only)",
        security: bearer,
        parameters: [{ name: 'status', in: 'query', required: false, schema: ref('OrderStatus') }],
        responses: {
          '200': ok('Orders, newest first', { type: 'object', properties: { orders: { type: 'array', items: ref('Order') } } }),
          ...authErrors,
        },
      },
    },
    '/api/riders/{id}/location': {
      post: {
        tags: ['Riders'],
        summary: "Report the rider's location (every 5 seconds)",
        description: 'Stored in Redis only. A rider silent for more than 60 seconds is OFFLINE and receives no offers.',
        security: bearer,
        parameters: [idParam('id', "The rider's own id")],
        requestBody: body(ref('LocationRequest'), { lat: 23.36, lng: 85.33 }),
        responses: {
          '200': ok('Stored', { type: 'object', properties: { status: { type: 'string', example: 'ok' }, last_seen: { type: 'string', format: 'date-time' } } }),
          '400': problem('Invalid coordinates'),
          ...authErrors,
        },
      },
      get: {
        tags: ['Riders'],
        summary: 'Last known location and ONLINE/OFFLINE status (the rider or an admin)',
        security: bearer,
        parameters: [idParam()],
        responses: {
          '200': ok('Presence', {
            type: 'object',
            properties: {
              rider_id: { type: 'string' },
              status: { type: 'string', enum: ['ONLINE', 'OFFLINE'] },
              lat: { type: 'number', nullable: true },
              lng: { type: 'number', nullable: true },
              last_seen: { type: 'string', format: 'date-time', nullable: true },
            },
          }),
          ...authErrors,
        },
      },
    },
    '/api/riders/{id}/offers': {
      get: {
        tags: ['Riders'],
        summary: 'Offers waiting for this rider (not expired)',
        security: bearer,
        parameters: [idParam()],
        responses: { '200': ok('Pending offers', ref('Offers'), { offers: [{ offer_id: uuidExample, order_id: uuidExample }] }), ...authErrors },
      },
    },
    '/api/riders/{id}/offers/{offerId}/accept': {
      post: {
        tags: ['Riders'],
        summary: 'Accept an offer',
        description: 'Succeeds only while the offer is pending and within its 30 seconds. Repeating a successful accept is harmless.',
        security: bearer,
        parameters: [idParam('id', "The rider's own id"), idParam('offerId', 'Offer id (UUID)')],
        responses: {
          '200': ok('Offer accepted; the order is assigned to the rider', {
            type: 'object',
            properties: {
              offer_id: { type: 'string' },
              order_id: { type: 'string' },
              rider_id: { type: 'string' },
              status: { type: 'string', example: 'ACCEPTED' },
              already_accepted: { type: 'boolean' },
            },
          }),
          '404': problem('Offer not found'),
          '409': problem('Offer expired or withdrawn, or the order is no longer available'),
          ...authErrors,
        },
      },
    },
    '/api/payments/webhook': {
      post: {
        tags: ['Payments'],
        summary: 'Payment provider webhook',
        description: [
          'Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256>` where the HMAC is `HMAC-SHA256(secret, "<t>.<raw body>")`.',
          'The signature is checked over the raw bytes; timestamps more than 5 minutes off are rejected.',
          '',
          'A valid `payment.succeeded` whose `amount` equals the order total accepts the order. A repeated event id is answered with `duplicate: true` and changes nothing.',
        ].join('\n'),
        security: [],
        parameters: [
          { name: 'X-Signature', in: 'header', required: true, schema: { type: 'string' }, example: 't=1798190000,v1=9f2c...' },
        ],
        requestBody: body(ref('WebhookEvent'), { id: 'evt_123', type: 'payment.succeeded', data: { order_id: uuidExample, amount: 100 } }),
        responses: {
          '200': ok('Processed (or ignored, or a duplicate)', ref('WebhookResult')),
          '400': problem('Malformed signature header, invalid JSON or body'),
          '401': problem('Missing or invalid signature, or stale timestamp'),
          '404': problem('Unknown order'),
          '422': problem('Amount does not match the order total'),
        },
      },
    },
    '/api/eval/actors': {
      post: {
        tags: ['Evaluation'],
        summary: 'Create test riders, restaurants and customers with tokens',
        description: 'Only available when `ENABLE_EVAL_HOOKS=true`. Restaurants are placed within about 300 m of `near`. Riders have no location until they send pings.',
        security: [],
        requestBody: body(ref('EvalActorsRequest'), {
          riders: 10,
          restaurants: 5,
          customers: 10,
          near: { lat: 23.36, lng: 85.33 },
          rider_capacity: 2,
        }),
        responses: { '201': ok('Created', ref('EvalActorsResponse')), '400': problem('Validation failed') },
      },
    },
  },
};
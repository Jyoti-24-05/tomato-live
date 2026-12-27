type Json = Record<string, unknown>;

const ref = (name: string): Json => ({ $ref: `#/components/schemas/${name}` });
const jsonContent = (schema: Json, example?: unknown): Json => ({
  'application/json': { schema, ...(example !== undefined && { example }) },
});
const problem = (description: string): Json => ({ description, content: jsonContent(ref('Error')) });
const bearer = [{ bearerAuth: [] }];

export const supportTags: Json[] = [
  { name: 'Support', description: 'Customer support assistant' },
  { name: 'Admin', description: 'Operations endpoints (admins only)' },
];

export const supportSchemas: Json = {
  AskRequest: {
    type: 'object',
    required: ['question'],
    properties: {
      question: { type: 'string', maxLength: 500, example: 'Where is my order?' },
      order_id: { type: 'string', format: 'uuid', description: 'Defaults to your most recent unfinished order' },
    },
  },
  AskResponse: {
    type: 'object',
    properties: {
      answer: { type: 'string' },
      source: {
        type: 'string',
        enum: ['ai', 'database_fallback', 'system'],
        description:
          '`ai`: written by the language model from database tool results. `database_fallback`: fixed wording built from the same data (AI unavailable or its answer failed a grounding check). `system`: there is no order to talk about.',
      },
      fallback_reason: { type: 'string' },
      order_id: { type: 'string', format: 'uuid', nullable: true },
      tools_used: { type: 'array', items: { type: 'string' } },
      delay: {
        type: 'object',
        properties: { late: { type: 'boolean' }, category: { type: 'string' }, summary: { type: 'string' } },
      },
    },
  },
  DelayClassification: {
    type: 'object',
    properties: {
      order_id: { type: 'string', format: 'uuid' },
      status: { type: 'string' },
      category: {
        type: 'string',
        enum: ['RESTAURANT_PREPARATION', 'RIDER_UNAVAILABLE', 'DISPATCH_DELAY', 'RIDER_TRAVEL', 'PAYMENT_DELAY', 'UNKNOWN'],
      },
      late: { type: 'boolean' },
      confidence: { type: 'string', enum: ['HIGH', 'MEDIUM', 'LOW'] },
      summary: { type: 'string' },
      evidence: { type: 'array', items: { type: 'string' }, description: 'Facts from recorded operational data' },
    },
  },
};

const idParam: Json = {
  name: 'id',
  in: 'path',
  required: true,
  schema: { type: 'string', format: 'uuid' },
};

export const supportPaths: Json = {
  '/api/support/ask': {
    post: {
      tags: ['Support'],
      summary: 'Ask about your order ("Where is my order?", "Why is it late?")',
      description: [
        'Customers only, limited per user per minute. The answer is built from tools that read the database; nothing is invented.',
        'If the language model is unavailable, or its answer contains something the data does not support, a fixed-wording answer built from the same data is returned and `source` says so.',
        'You can only ask about your own orders.',
      ].join('\n'),
      security: bearer,
      requestBody: { required: true, content: jsonContent(ref('AskRequest')) },
      responses: {
        '200': { description: 'Answer', content: jsonContent(ref('AskResponse')) },
        '400': problem('Validation failed'),
        '401': problem('Missing or invalid token'),
        '403': problem('Customers only'),
        '404': problem('Order not found (or not yours)'),
        '429': problem('Too many questions'),
      },
    },
  },
  '/api/admin/orders/{id}/delay': {
    get: {
      tags: ['Admin'],
      summary: 'Why is this order late? (admins only)',
      security: bearer,
      parameters: [idParam],
      responses: {
        '200': { description: 'Classification with evidence', content: jsonContent(ref('DelayClassification')) },
        '404': problem('Order not found'),
        '401': problem('Missing or invalid token'),
        '403': problem('Admins only'),
      },
    },
  },
  '/api/admin/delays': {
    get: {
      tags: ['Admin'],
      summary: 'Delay classification for all unfinished orders (admins only)',
      security: bearer,
      responses: {
        '200': {
          description: 'Orders oldest first, with counts per cause',
          content: jsonContent({
            type: 'object',
            properties: {
              checked: { type: 'integer' },
              late: { type: 'integer' },
              counts: { type: 'object', additionalProperties: { type: 'integer' } },
              orders: { type: 'array', items: ref('DelayClassification') },
            },
          }),
        },
        '401': problem('Missing or invalid token'),
        '403': problem('Admins only'),
      },
    },
  },
};
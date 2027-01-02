import { openApiDocument as base } from './openapi.js';
import { supportPaths, supportSchemas, supportTags } from './openapi.support.js';
import { orderListOperation, webPaths } from './openapi.web.js';

type Json = Record<string, unknown>;
interface BaseShape {
  tags: unknown[];
  paths: Json;
  components: { schemas: Json } & Json;
}

const shape = base as unknown as BaseShape;

// "/api/orders" already documents POST; the order list adds GET to the same path.
const ordersPath = { ...(shape.paths['/api/orders'] as Json), get: orderListOperation };

/** The full API description: the core document plus the support, admin and web-app parts. */
export const openApiSpec: Json = {
  ...base,
  tags: [...shape.tags, ...supportTags],
  paths: { ...shape.paths, ...supportPaths, ...webPaths, '/api/orders': ordersPath },
  components: { ...shape.components, schemas: { ...shape.components.schemas, ...supportSchemas } },
};
import { openApiDocument as base } from './openapi.js';
import { supportPaths, supportSchemas, supportTags } from './openapi.support.js';

type Json = Record<string, unknown>;
interface BaseShape {
  tags: unknown[];
  paths: Json;
  components: { schemas: Json } & Json;
}

const shape = base as unknown as BaseShape;

/** The full API description: the core document plus the support and admin parts. */
export const openApiSpec: Json = {
  ...base,
  tags: [...shape.tags, ...supportTags],
  paths: { ...shape.paths, ...supportPaths },
  components: { ...shape.components, schemas: { ...shape.components.schemas, ...supportSchemas } },
};
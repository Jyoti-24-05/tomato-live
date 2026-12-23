import type { RequestHandler } from 'express';
import type { ZodType } from 'zod';

/** Validates and replaces req.body. Validation errors reach the error handler as 400s. */
export function validateBody(schema: ZodType): RequestHandler {
  return (req, _res, next) => {
    try {
      req.body = schema.parse(req.body ?? {});
      next();
    } catch (error) {
      next(error);
    }
  };
}

/** Validates req.params (for example, that an :id is a UUID). */
export function validateParams(schema: ZodType): RequestHandler {
  return (req, _res, next) => {
    try {
      req.params = schema.parse(req.params) as typeof req.params;
      next();
    } catch (error) {
      next(error);
    }
  };
}
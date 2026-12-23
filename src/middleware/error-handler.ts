import type { ErrorRequestHandler, RequestHandler } from 'express';
import { ZodError } from 'zod';
import { logger } from '../config/logger.js';
import { AppError } from '../lib/errors.js';

export const notFoundHandler: RequestHandler = (req, _res, next) => {
  next(new AppError(404, 'NOT_FOUND', `Route ${req.method} ${req.path} not found`));
};

function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;

  if (error instanceof ZodError) {
    const details = error.issues.map((issue) => ({
      path: issue.path.join('.'),
      message: issue.message,
    }));
    return new AppError(400, 'VALIDATION_ERROR', 'Request validation failed', details);
  }

  // ioredis gives up on a command after its retry limit when Redis is unreachable.
  if (error instanceof Error && error.name === 'MaxRetriesPerRequestError') {
    return new AppError(503, 'SERVICE_UNAVAILABLE', 'A required service is temporarily unavailable');
  }

  // Errors thrown by the Express body parsers carry a "type" and a 4xx "status".
  if (error instanceof Error && 'type' in error && 'status' in error) {
    const status = Number(error.status);
    if (error.type === 'entity.parse.failed') {
      return new AppError(400, 'INVALID_JSON', 'Request body is not valid JSON');
    }
    if (status >= 400 && status < 500) {
      return new AppError(status, 'BAD_REQUEST', error.message);
    }
  }

  return new AppError(500, 'INTERNAL_ERROR', 'Something went wrong');
}

export const errorHandler: ErrorRequestHandler = (error, req, res, next) => {
  if (res.headersSent) {
    next(error);
    return;
  }

  const appError = toAppError(error);

  if (appError.statusCode >= 500) {
    logger.error({ err: error, requestId: req.id }, 'Unhandled error');
  }

  res.status(appError.statusCode).json({
    error: {
      code: appError.code,
      message: appError.message,
      details: appError.details,
      requestId: req.id,
    },
  });
};
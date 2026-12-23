import type { RequestHandler } from 'express';
import type { Role } from '../generated/prisma/enums.js';
import { AppError } from '../lib/errors.js';
import { verifyToken } from '../lib/jwt.js';

/** Requires a valid "Authorization: Bearer <token>" header and sets req.user. */
export const authenticate: RequestHandler = (req, _res, next) => {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) {
    next(new AppError(401, 'UNAUTHORIZED', 'Missing or malformed Authorization header'));
    return;
  }

  const payload = verifyToken(header.slice('Bearer '.length).trim());
  if (!payload) {
    next(new AppError(401, 'UNAUTHORIZED', 'Invalid or expired token'));
    return;
  }

  req.user = { id: payload.sub, role: payload.role };
  next();
};

/** Allows only the listed roles. Must run after authenticate. */
export function authorize(...allowed: Role[]): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) {
      next(new AppError(401, 'UNAUTHORIZED', 'Authentication required'));
      return;
    }
    if (!allowed.includes(req.user.role)) {
      next(new AppError(403, 'FORBIDDEN', 'You do not have permission to perform this action'));
      return;
    }
    next();
  };
}
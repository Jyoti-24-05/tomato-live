import type { RequestHandler } from 'express';
import { logger } from '../config/logger.js';
import { AppError } from '../lib/errors.js';
import { redis } from '../lib/redis.js';

interface RateLimitOptions {
  /** Names the limit, so different endpoints count separately. */
  prefix: string;
  max: number;
  windowSeconds: number;
}

/**
 * Fixed-window limit per logged-in user (or IP), counted in Redis so it holds
 * across several API instances. If Redis is unreachable the request is let
 * through: a counting problem should not take the endpoint down.
 */
export function rateLimit(options: RateLimitOptions): RequestHandler {
  return async (req, res, next) => {
    const who = req.user?.id ?? req.ip ?? 'anonymous';
    const key = `ratelimit:${options.prefix}:${who}`;

    let count: number;
    let ttl: number;
    try {
      // SET NX EX creates the window once; INCR counts inside it. Both are atomic in one MULTI.
      const results = await redis
        .multi()
        .set(key, 0, 'EX', options.windowSeconds, 'NX')
        .incr(key)
        .ttl(key)
        .exec();
      count = Number(results?.[1]?.[1]);
      ttl = Number(results?.[2]?.[1]);
      if (!Number.isFinite(count)) throw new Error('Unexpected Redis reply');
    } catch (error) {
      logger.warn({ err: error }, 'Rate limiter unavailable; allowing the request');
      next();
      return;
    }

    res.setHeader('X-RateLimit-Limit', String(options.max));
    res.setHeader('X-RateLimit-Remaining', String(Math.max(options.max - count, 0)));

    if (count > options.max) {
      res.setHeader('Retry-After', String(Math.max(ttl, 1)));
      next(new AppError(429, 'RATE_LIMITED', 'Too many requests, please slow down'));
      return;
    }
    next();
  };
}
import type { NextFunction, Request, Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { authorize } from '../../src/middleware/auth.js';

function run(user: Request['user'], ...roles: Parameters<typeof authorize>) {
  const next = vi.fn() as unknown as NextFunction;
  authorize(...roles)({ user } as Request, {} as Response, next);
  return next as unknown as ReturnType<typeof vi.fn>;
}

describe('authorize middleware', () => {
  it('allows a listed role', () => {
    const next = run({ id: '1', role: 'ADMIN' }, 'ADMIN', 'RESTAURANT');
    expect(next).toHaveBeenCalledWith();
  });

  it('rejects an unlisted role with 403', () => {
    const next = run({ id: '1', role: 'CUSTOMER' }, 'ADMIN');
    expect(next.mock.calls[0]?.[0]).toMatchObject({ statusCode: 403, code: 'FORBIDDEN' });
  });

  it('rejects a missing user with 401', () => {
    const next = run(undefined, 'ADMIN');
    expect(next.mock.calls[0]?.[0]).toMatchObject({ statusCode: 401 });
  });
});
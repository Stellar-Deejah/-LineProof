import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { config } from '../config.js';

/**
 * Constant-time API key comparison.
 *
 * Both values are hashed to a fixed 32-byte digest before `timingSafeEqual`,
 * so the comparison does not leak the configured key's length either.
 */
export function constantTimeEqual(presented: string, expected: string): boolean {
  const a = crypto.createHash('sha256').update(presented, 'utf8').digest();
  const b = crypto.createHash('sha256').update(expected, 'utf8').digest();
  return crypto.timingSafeEqual(a, b);
}

function unauthorized(res: Response) {
  return res.status(401).json({ error: { message: 'Unauthorized', status: 401 } });
}

/**
 * Operator API-key guard (issue #50).
 *
 * Reads `X-API-Key` and compares it in constant time with `OPERATOR_API_KEY`.
 * Any missing, empty, or mismatched key returns the same 401 body.
 */
export function requireAuth(req: Request, res: Response, next: NextFunction) {
  const expected = config.operatorApiKey;
  const header = req.headers['x-api-key'];
  const presented = Array.isArray(header) ? header[0] : header;

  if (!expected || typeof presented !== 'string' || presented.length === 0) {
    return unauthorized(res);
  }
  if (!constantTimeEqual(presented, expected)) {
    return unauthorized(res);
  }
  return next();
}

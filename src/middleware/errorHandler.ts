import { Request, Response, NextFunction } from 'express';
import { logger } from '../utils/logger';
import { sendError } from '../utils/apiResponse';
import { env } from '../config/env';
import { query } from '../config/database';

/* 5xx errors are kept for the admin console's System Monitoring. Never blocks the response. */
function recordError(req: Request, status: number, code: string, message: string) {
  query('INSERT INTO api_errors (method, path, status, code, message, user_id) VALUES ($1,$2,$3,$4,$5,$6)',
    [req.method, (req.baseUrl + req.path).replace(/[0-9a-f]{8}-[0-9a-f-]{27,}/gi, ':id').replace(/\/\d+(?=\/|$)/g, '/:n').slice(0, 200), status, code, String(message || '').slice(0, 500), (req as any).user?.sub || null])
    .catch(() => {});
}

export class AppError extends Error {
  constructor(
    public statusCode: number,
    public code: string,
    message: string,
    public details?: unknown
  ) {
    super(message);
    this.name = 'AppError';
    Error.captureStackTrace(this, this.constructor);
  }
}

export function errorHandler(
  err: Error,
  req: Request,
  res: Response,
  _next: NextFunction
): void {
  if (err instanceof AppError) {
    if (err.statusCode >= 500) recordError(req, err.statusCode, err.code, err.message);
    sendError(res, err.statusCode, err.code, err.message, err.details);
    return;
  }

  // Postgres unique violation
  if ((err as NodeJS.ErrnoException).code === '23505') {
    sendError(res, 409, 'DUPLICATE_ENTRY', 'A record with this value already exists.');
    return;
  }

  recordError(req, 500, 'INTERNAL_ERROR', err.message);
  logger.error('Unhandled error', {
    message: err.message,
    stack:   env.NODE_ENV === 'development' ? err.stack : undefined,
  });

  sendError(
    res, 500, 'INTERNAL_ERROR',
    env.NODE_ENV === 'production'
      ? 'Something went wrong. Please try again.'
      : err.message
  );
}

export function notFound(_req: Request, res: Response): void {
  sendError(res, 404, 'NOT_FOUND', 'The requested endpoint does not exist.');
}

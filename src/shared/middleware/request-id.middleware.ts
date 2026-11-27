import { Request, Response, NextFunction } from 'express';
import { v4 as uuidv4 } from 'uuid';

/**
 * Attaches a unique request correlation ID (UUID) to every incoming request.
 * Sets the 'X-Request-Id' header on both request and response for end-to-end tracing.
 */
export function requestIdMiddleware(req: Request, res: Response, next: NextFunction): void {
  const headerKey = 'x-request-id';
  const requestId = (req.headers[headerKey] as string) || uuidv4();
  req.headers[headerKey] = requestId;
  res.setHeader('X-Request-Id', requestId);
  next();
}

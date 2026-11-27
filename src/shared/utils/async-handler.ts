import { Request, Response, NextFunction, RequestHandler } from 'express';

/**
 * Higher-order utility wrapping asynchronous Express controller route handlers.
 * Automatically catches rejected promises and forwards errors to the global error middleware (next(err)).
 * Eliminates repetitive try/catch blocks across controllers.
 */
export function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<unknown>
): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

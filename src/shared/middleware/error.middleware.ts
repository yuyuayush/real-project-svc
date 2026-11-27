import { Request, Response, NextFunction } from 'express';
import { ZodError } from 'zod';
import { AppError, NotFoundError } from '../errors/index.js';
import { logger } from '../../config/logger.js';
import { env } from '../../config/env.js';

interface ErrorResponsePayload {
  success: false;
  error: {
    code: string;
    message: string;
    details?: unknown;
    stack?: string;
  };
  requestId?: string;
  timestamp: string;
}

/**
 * 404 Catch-All Route Not Found Middleware
 */
export function notFoundHandler(req: Request, res: Response, next: NextFunction): void {
  next(new NotFoundError(`Endpoint '${req.method} ${req.originalUrl}' not found`));
}

/**
 * Global Error Handling Middleware
 * Centralizes all error formatting, logging, and status codes across the application.
 */
export function globalErrorHandler(
  err: Error | AppError,
  req: Request,
  res: Response,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  next: NextFunction
): void {
  const requestId = (req as Request & { id?: string }).id || (res.getHeader('x-request-id') as string) || undefined;
  const isProduction = env.NODE_ENV === 'production';

  // 1. Custom Application / Operational Errors (AppError subclasses)
  if (err instanceof AppError) {
    logger.warn(
      {
        requestId,
        method: req.method,
        path: req.originalUrl,
        statusCode: err.statusCode,
        message: err.message,
        details: err.details,
      },
      `⚠️ Operational Error [HTTP ${err.statusCode}]: ${err.message}`
    );

    const errorCode = err.errorCode || err.constructor.name.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase();

    const payload: ErrorResponsePayload = {
      success: false,
      error: {
        code: errorCode || 'APP_ERROR',
        message: err.message,
        details: err.details,
        ...(!isProduction && { stack: err.stack }),
      },
      requestId,
      timestamp: new Date().toISOString(),
    };

    res.status(err.statusCode).json(payload);
    return;
  }

  // 2. Unhandled Zod Validation Errors
  if (err instanceof ZodError) {
    const formattedIssues = err.errors.map((issue) => ({
      field: issue.path.join('.') || 'root',
      message: issue.message,
      code: issue.code,
    }));

    logger.warn(
      {
        requestId,
        method: req.method,
        path: req.originalUrl,
        issues: formattedIssues,
      },
      '⚠️ Zod Schema Validation Failed'
    );

    const payload: ErrorResponsePayload = {
      success: false,
      error: {
        code: 'VALIDATION_ERROR',
        message: 'Request payload validation failed',
        details: formattedIssues,
        ...(!isProduction && { stack: err.stack }),
      },
      requestId,
      timestamp: new Date().toISOString(),
    };

    res.status(400).json(payload);
    return;
  }

  // 3. MongoDB Duplicate Key (E11000) Error
  if (err && typeof err === 'object' && 'code' in err && (err as { code: number }).code === 11000) {
    const mongoErr = err as { keyPattern?: Record<string, number>; keyValue?: Record<string, unknown> };
    const fieldKeys = mongoErr.keyPattern ? Object.keys(mongoErr.keyPattern) : ['field'];
    const field = fieldKeys.join(', ');
    const value = fieldKeys.length === 1 && mongoErr.keyValue ? mongoErr.keyValue[fieldKeys[0]] : mongoErr.keyValue;

    logger.warn(
      {
        requestId,
        method: req.method,
        path: req.originalUrl,
        field,
        value,
      },
      '⚠️ MongoDB Duplicate Key Collision'
    );

    const payload: ErrorResponsePayload = {
      success: false,
      error: {
        code: 'DUPLICATE_RESOURCE_CONFLICT',
        message: `A record with that ${field} already exists.`,
        details: { field, value },
      },
      requestId,
      timestamp: new Date().toISOString(),
    };

    res.status(409).json(payload);
    return;
  }

  // 4. Mongoose Cast Error (Invalid ObjectId / String format)
  if (err.name === 'CastError') {
    const castErr = err as unknown as { path: string; value: unknown };
    logger.warn(
      {
        requestId,
        path: castErr.path,
        value: castErr.value,
      },
      '⚠️ Mongoose Cast Error'
    );

    const payload: ErrorResponsePayload = {
      success: false,
      error: {
        code: 'INVALID_IDENTIFIER_FORMAT',
        message: `Invalid format for field '${castErr.path}'`,
        details: { field: castErr.path, value: castErr.value },
      },
      requestId,
      timestamp: new Date().toISOString(),
    };

    res.status(400).json(payload);
    return;
  }

  // 5. Stripe Signature Verification Errors
  if (err.message && err.message.includes('Stripe-Signature')) {
    logger.error(
      {
        requestId,
        err: err.message,
      },
      '💥 Stripe Webhook Signature Verification Failed'
    );

    const payload: ErrorResponsePayload = {
      success: false,
      error: {
        code: 'INVALID_WEBHOOK_SIGNATURE',
        message: 'Stripe webhook signature verification failed',
      },
      requestId,
      timestamp: new Date().toISOString(),
    };

    res.status(400).json(payload);
    return;
  }

  // 6. Generic Programmer or Infrastructure Internal Errors (500)
  logger.error(
    {
      requestId,
      method: req.method,
      path: req.originalUrl,
      errorName: err.name,
      errorMessage: err.message,
      stack: err.stack,
    },
    `💥 Unhandled 500 Server Error: ${err.message}`
  );

  const payload: ErrorResponsePayload = {
    success: false,
    error: {
      code: 'INTERNAL_SERVER_ERROR',
      message: isProduction
        ? 'An unexpected error occurred. Please try again later.'
        : err.message,
      ...(!isProduction && { stack: err.stack }),
    },
    requestId,
    timestamp: new Date().toISOString(),
  };

  res.status(500).json(payload);
}

/**
 * Backward compatibility alias for globalErrorHandler
 */
export const errorHandler = globalErrorHandler;

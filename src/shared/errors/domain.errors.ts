import { AppError } from './app.error.js';

export class BadRequestError extends AppError {
  constructor(message: string = 'Bad request', detailsOrErrorCode?: unknown, details?: unknown) {
    let errorCode = 'BAD_REQUEST';
    let errorDetails: unknown = undefined;

    if (typeof detailsOrErrorCode === 'string') {
      errorCode = detailsOrErrorCode;
      errorDetails = details;
    } else if (detailsOrErrorCode !== undefined) {
      errorDetails = detailsOrErrorCode;
      if (typeof details === 'string') {
        errorCode = details;
      }
    }

    super(message, 400, errorCode, errorDetails);
  }
}

export class UnauthorizedError extends AppError {
  constructor(message: string = 'Unauthorized: Authentication required', errorCode?: string, details?: unknown) {
    super(message, 401, errorCode || 'UNAUTHORIZED', details);
  }
}

export class ForbiddenError extends AppError {
  constructor(message: string = 'Forbidden: Access denied', errorCode?: string, details?: unknown) {
    super(message, 403, errorCode || 'FORBIDDEN', details);
  }
}

export class NotFoundError extends AppError {
  constructor(message: string = 'Requested resource not found', errorCode?: string, details?: unknown) {
    super(message, 404, errorCode || 'NOT_FOUND', details);
  }
}

export class ConflictError extends AppError {
  constructor(message: string = 'Conflict: Resource already exists or state modified', errorCode?: string, details?: unknown) {
    super(message, 409, errorCode || 'CONFLICT', details);
  }
}

export interface ValidationErrorDetail {
  field: string;
  message: string;
}

export class ValidationError extends AppError {
  public readonly errors: ValidationErrorDetail[];

  constructor(message: string = 'Validation failed', errors: ValidationErrorDetail[] = []) {
    super(message, 400, 'VALIDATION_ERROR', errors);
    this.errors = errors;
  }
}

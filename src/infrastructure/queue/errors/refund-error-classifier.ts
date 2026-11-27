import Stripe from 'stripe';
import { UnrecoverableError } from 'bullmq';

/**
 * Standardized categorization of refund errors for retry decision-making.
 */
export enum RefundErrorCategory {
  NETWORK_TIMEOUT = 'NETWORK_TIMEOUT',
  RATE_LIMIT = 'RATE_LIMIT',
  STRIPE_SERVER_ERROR = 'STRIPE_SERVER_ERROR',
  INFRASTRUCTURE_FAILURE = 'INFRASTRUCTURE_FAILURE',
  INVALID_PAYLOAD = 'INVALID_PAYLOAD',
  INVALID_AMOUNT = 'INVALID_AMOUNT',
  INVALID_RELATIONSHIP = 'INVALID_RELATIONSHIP',
  PERMANENT_VALIDATION = 'PERMANENT_VALIDATION',
  AUTHENTICATION_ERROR = 'AUTHENTICATION_ERROR',
  ALREADY_REFUNDED = 'ALREADY_REFUNDED',
  UNKNOWN = 'UNKNOWN',
}

export interface ClassifiedRefundError {
  category: RefundErrorCategory;
  isRetryable: boolean;
  requiresManualReview: boolean;
  errorCode: string;
  statusCode?: number;
  message: string;
  originalError: unknown;
}

export interface RefundValidationContext {
  orderId?: string;
  paymentIntentId?: string;
  amount?: number;
  orderTotal?: number;
  currency?: string;
}

/**
 * Classifies an error into retryable vs permanent categories using typed error classes,
 * HTTP status codes, and network error codes rather than solely generic string matching.
 */
export function classifyRefundError(
  err: unknown,
  context?: RefundValidationContext
): ClassifiedRefundError {
  const errorObj = err as Record<string, any> | undefined;
  const rawCode = errorObj?.code || errorObj?.raw?.code || errorObj?.name || 'UNKNOWN_ERROR';
  const statusCode = errorObj?.statusCode || errorObj?.status;
  const rawMessage = errorObj?.message || String(err || 'Unknown error');

  // 1. Explicit BullMQ UnrecoverableError
  if (err instanceof UnrecoverableError) {
    return {
      category: RefundErrorCategory.PERMANENT_VALIDATION,
      isRetryable: false,
      requiresManualReview: true,
      errorCode: 'UNRECOVERABLE_JOB_ERROR',
      message: rawMessage,
      originalError: err,
    };
  }

  // 2. Stripe Already-Refunded Detection (Financial Idempotency)
  if (
    rawCode === 'charge_already_refunded' ||
    rawCode === 'already_refunded' ||
    rawMessage.includes('already been refunded')
  ) {
    return {
      category: RefundErrorCategory.ALREADY_REFUNDED,
      isRetryable: false,
      requiresManualReview: false,
      errorCode: 'CHARGE_ALREADY_REFUNDED',
      statusCode: 400,
      message: 'Charge has already been refunded on Stripe',
      originalError: err,
    };
  }

  // 3. Stripe Rate Limiting (HTTP 429) -> RETRYABLE
  if (
    err instanceof Stripe.errors.StripeRateLimitError ||
    statusCode === 429 ||
    rawCode === 'rate_limit'
  ) {
    return {
      category: RefundErrorCategory.RATE_LIMIT,
      isRetryable: true,
      requiresManualReview: false,
      errorCode: 'STRIPE_RATE_LIMIT_EXCEEDED',
      statusCode: 429,
      message: 'Stripe API rate limit exceeded. Backing off before retry.',
      originalError: err,
    };
  }

  // 4. Network / Connection Timeouts -> RETRYABLE
  const isNetworkTimeout =
    err instanceof Stripe.errors.StripeConnectionError ||
    rawCode === 'ECONNRESET' ||
    rawCode === 'ETIMEDOUT' ||
    rawCode === 'ENOTFOUND' ||
    rawCode === 'EAI_AGAIN' ||
    rawCode === 'UND_ERR_CONNECT_TIMEOUT' ||
    rawCode === 'ESOCKETTIMEDOUT' ||
    rawCode === 'ECONNREFUSED' ||
    rawMessage.includes('Connection is closed');

  if (isNetworkTimeout) {
    return {
      category: RefundErrorCategory.NETWORK_TIMEOUT,
      isRetryable: true,
      requiresManualReview: false,
      errorCode: typeof rawCode === 'string' ? rawCode : 'NETWORK_TIMEOUT',
      message: rawMessage,
      originalError: err,
    };
  }

  // 5. Temporary Stripe Server Errors (HTTP 5xx) -> RETRYABLE
  if (
    (err instanceof Stripe.errors.StripeAPIError && statusCode && statusCode >= 500) ||
    (typeof statusCode === 'number' && statusCode >= 500)
  ) {
    return {
      category: RefundErrorCategory.STRIPE_SERVER_ERROR,
      isRetryable: true,
      requiresManualReview: false,
      errorCode: 'STRIPE_INTERNAL_SERVER_ERROR',
      statusCode,
      message: `Stripe temporary server outage (HTTP ${statusCode}). BullMQ will retry per backoff schedule.`,
      originalError: err,
    };
  }

  // 6. Database / Infrastructure Recoverable Failures -> RETRYABLE
  const isTransientDb =
    errorObj?.name === 'MongooseServerSelectionError' ||
    errorObj?.name === 'MongoNetworkError' ||
    errorObj?.name === 'MongoTimeoutError' ||
    rawCode === 'EACCES';

  if (isTransientDb) {
    return {
      category: RefundErrorCategory.INFRASTRUCTURE_FAILURE,
      isRetryable: true,
      requiresManualReview: false,
      errorCode: 'DATABASE_TRANSIENT_FAILURE',
      message: `Database connection transient error: ${rawMessage}`,
      originalError: err,
    };
  }

  // 7. Stripe Authentication or Permission Errors -> NON-RETRYABLE (Requires human credential fix)
  if (
    err instanceof Stripe.errors.StripeAuthenticationError ||
    err instanceof Stripe.errors.StripePermissionError ||
    statusCode === 401 ||
    statusCode === 403
  ) {
    return {
      category: RefundErrorCategory.AUTHENTICATION_ERROR,
      isRetryable: false,
      requiresManualReview: true,
      errorCode: 'STRIPE_CREDENTIALS_INVALID',
      statusCode,
      message: `Authentication error with Stripe API: ${rawMessage}. Requires operator credential check.`,
      originalError: err,
    };
  }

  // 8. Stripe Permanent Validation / Invalid Request -> NON-RETRYABLE
  if (
    err instanceof Stripe.errors.StripeInvalidRequestError ||
    errorObj?.type === 'StripeInvalidRequestError' ||
    errorObj?.type === 'invalid_request_error'
  ) {
    return {
      category: RefundErrorCategory.PERMANENT_VALIDATION,
      isRetryable: false,
      requiresManualReview: true,
      errorCode: typeof rawCode === 'string' ? rawCode : 'STRIPE_INVALID_REQUEST',
      statusCode: statusCode || 400,
      message: `Permanent Stripe rejection: ${rawMessage}`,
      originalError: err,
    };
  }

  // 9. Context-driven payload validation errors
  if (context) {
    if (!context.orderId || !context.paymentIntentId) {
      return {
        category: RefundErrorCategory.INVALID_PAYLOAD,
        isRetryable: false,
        requiresManualReview: true,
        errorCode: 'INVALID_PAYLOAD',
        message: 'Missing essential refund parameters (orderId or paymentIntentId)',
        originalError: err,
      };
    }

    if (context.amount !== undefined && context.amount <= 0) {
      return {
        category: RefundErrorCategory.INVALID_AMOUNT,
        isRetryable: false,
        requiresManualReview: true,
        errorCode: 'INVALID_REFUND_AMOUNT',
        message: `Refund amount ${context.amount} must be greater than 0`,
        originalError: err,
      };
    }
  }

  // 10. Check explicit custom flags set by earlier interceptors
  if (errorObj?.isTransient === true) {
    return {
      category: RefundErrorCategory.STRIPE_SERVER_ERROR,
      isRetryable: true,
      requiresManualReview: false,
      errorCode: 'TRANSIENT_INTERCEPTED_ERROR',
      message: rawMessage,
      originalError: err,
    };
  }

  if (errorObj?.isPermanent === true) {
    return {
      category: RefundErrorCategory.PERMANENT_VALIDATION,
      isRetryable: false,
      requiresManualReview: true,
      errorCode: 'PERMANENT_INTERCEPTED_ERROR',
      message: rawMessage,
      originalError: err,
    };
  }

  // Default: Treat unknown errors safely as retryable to avoid abandoning unexpected transient hiccups
  return {
    category: RefundErrorCategory.UNKNOWN,
    isRetryable: true,
    requiresManualReview: false,
    errorCode: 'UNKNOWN_ERROR',
    message: rawMessage,
    originalError: err,
  };
}

/**
 * Returns an UnrecoverableError if the failure is non-retryable,
 * or standard Error if retryable so BullMQ handles backoff.
 */
export function toUnrecoverableIfPermanent(classified: ClassifiedRefundError): Error {
  if (classified.isRetryable) {
    return classified.originalError instanceof Error
      ? classified.originalError
      : new Error(classified.message);
  }

  if (classified.originalError instanceof UnrecoverableError) {
    return classified.originalError;
  }

  return new UnrecoverableError(classified.message);
}

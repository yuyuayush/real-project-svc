import { DLQFailureCategory } from '../../../types/dlq.types.js';

const SENSITIVE_KEYS = new Set([
  'password',
  'passwd',
  'secret',
  'token',
  'accesstoken',
  'refreshtoken',
  'apikey',
  'api_key',
  'authorization',
  'auth',
  'cookie',
  'cookies',
  'cardnumber',
  'card_number',
  'cvc',
  'cvv',
  'securitycode',
  'pan',
  'accountnumber',
  'account_number',
]);

/**
 * Deeply sanitizes an object, masking sensitive credentials, payment tokens,
 * or personal financial secrets before storing in the database or surfacing in DLQ.
 */
export function sanitizePayload(payload: unknown, depth = 0): any {
  if (depth > 8 || payload === null || payload === undefined) {
    return payload;
  }

  if (typeof payload === 'string') {
    // Redact Bearer tokens if present in strings
    if (payload.toLowerCase().startsWith('bearer ')) {
      return 'Bearer [REDACTED]';
    }
    // Redact potential 16-digit credit card patterns
    if (/\b\d{4}[ -]?\d{4}[ -]?\d{4}[ -]?\d{4}\b/.test(payload)) {
      return '[REDACTED_CARD_NUMBER]';
    }
    return payload;
  }

  if (Array.isArray(payload)) {
    return payload.map((item) => sanitizePayload(item, depth + 1));
  }

  if (typeof payload === 'object') {
    const sanitized: Record<string, any> = {};
    for (const [key, value] of Object.entries(payload as Record<string, any>)) {
      const lowerKey = key.toLowerCase().replace(/[-_]/g, '');
      if (SENSITIVE_KEYS.has(lowerKey)) {
        sanitized[key] = '[REDACTED]';
      } else {
        sanitized[key] = sanitizePayload(value, depth + 1);
      }
    }
    return sanitized;
  }

  return payload;
}

/**
 * Sanitizes an error stack trace, removing local environment credentials or raw headers.
 */
export function sanitizeErrorStack(stack?: string): string {
  if (!stack) return '';
  return stack
    .replace(/Bearer\s+[a-zA-Z0-9_\-\.]+/gi, 'Bearer [REDACTED]')
    .replace(/sk_live_[a-zA-Z0-9]+/gi, 'sk_live_[REDACTED]')
    .replace(/sk_test_[a-zA-Z0-9]+/gi, 'sk_test_[REDACTED]')
    .slice(0, 4000); // Limit stack trace size for clean DB storage
}

/**
 * Categorizes an arbitrary error into standard DLQ failure categories.
 */
export function classifyFailureCategory(err: unknown): DLQFailureCategory {
  if (!err) return DLQFailureCategory.UNKNOWN;

  const errorObj = err as Record<string, any>;
  const message = (errorObj.message || String(err)).toLowerCase();
  const code = (errorObj.code || errorObj.raw?.code || '').toLowerCase();
  const statusCode = errorObj.statusCode || errorObj.status;

  // 1. Rate Limiting
  if (
    statusCode === 429 ||
    code.includes('rate_limit') ||
    message.includes('rate limit') ||
    message.includes('too many requests')
  ) {
    return DLQFailureCategory.RATE_LIMIT;
  }

  // 2. Network & Timeouts
  if (
    code === 'etimedout' ||
    code === 'econnreset' ||
    code === 'econnrefused' ||
    code === 'enotfound' ||
    code === 'eai_again' ||
    message.includes('timeout') ||
    message.includes('network') ||
    message.includes('connection dropped')
  ) {
    return DLQFailureCategory.NETWORK_TIMEOUT;
  }

  // 3. Upstream 5xx Server Errors
  if (
    statusCode >= 500 ||
    message.includes('internal server error') ||
    message.includes('bad gateway') ||
    message.includes('service unavailable')
  ) {
    return DLQFailureCategory.UPSTREAM_SERVER_ERROR;
  }

  // 4. Authentication / Access Errors
  if (
    statusCode === 401 ||
    statusCode === 403 ||
    code.includes('auth') ||
    message.includes('unauthorized') ||
    message.includes('invalid api key')
  ) {
    return DLQFailureCategory.AUTHENTICATION_ERROR;
  }

  // 5. Business State Conflict
  if (
    code === 'conflict' ||
    statusCode === 409 ||
    message.includes('already completed') ||
    message.includes('already refunded') ||
    message.includes('reservation expired') ||
    message.includes('depleted') ||
    message.includes('state conflict')
  ) {
    return DLQFailureCategory.BUSINESS_STATE_CONFLICT;
  }

  // 6. Permanent Validation Errors
  if (
    statusCode === 400 ||
    code.includes('invalid') ||
    message.includes('validation') ||
    message.includes('missing') ||
    message.includes('syntax') ||
    message.includes('permanent')
  ) {
    return DLQFailureCategory.PERMANENT_VALIDATION;
  }

  // 7. Configuration Error
  if (message.includes('config') || message.includes('environment') || message.includes('placeholder')) {
    return DLQFailureCategory.CONFIGURATION_ERROR;
  }

  return DLQFailureCategory.UNKNOWN;
}

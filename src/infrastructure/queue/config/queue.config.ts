import { DefaultJobOptions } from 'bullmq';
import { env } from '../../../config/env.js';

export const QUEUE_NAMES = {
  EMAIL: env.QUEUE_NAME || 'mailQueue',
  INVOICE: 'invoiceQueue',
  NOTIFICATION: 'notificationQueue',
  RESERVATION_EXPIRATION: 'inventory-reservation-expiry',
  RECONCILIATION: 'inventory-reconciliation',
  REFUND: 'payment-refund',
} as const;

export type QueueName = (typeof QUEUE_NAMES)[keyof typeof QUEUE_NAMES];

/**
 * Standard enterprise job configuration for BullMQ queues.
 */
export const DEFAULT_JOB_OPTIONS: DefaultJobOptions = {
  attempts: env.QUEUE_MAX_ATTEMPTS || 3,
  backoff: {
    type: 'exponential',
    delay: env.QUEUE_BACKOFF_DELAY_MS || 2000,
  },
  removeOnComplete: {
    age: 86400, // Keep completed jobs for 24 hours
    count: 2000, // Maximum of 2000 completed jobs retained
  },
  removeOnFail: {
    age: 604800, // Keep failed jobs for 7 days for audit & replay
    count: 5000, // Maximum of 5000 failed jobs retained
  },
};

/**
 * Enterprise job configuration for reservation expiration queue.
 */
export const RESERVATION_EXPIRY_JOB_OPTIONS = {
  attempts: 5,
  backoff: {
    type: 'exponential' as const,
    delay: 2000,
  },
  removeOnComplete: {
    age: 3600, // Keep completed for 1 hour
    count: 1000,
  },
  removeOnFail: false, // Keep failed jobs for manual replay/auditing
} as const;

/**
 * Enterprise job configuration for inventory & payment reconciliation queue.
 * Retryable with exponential backoff on transient failures (e.g. database/Stripe connection timeouts).
 */
export const RECONCILIATION_JOB_OPTIONS = {
  attempts: 3,
  backoff: {
    type: 'exponential' as const,
    delay: 5000,
  },
  removeOnComplete: {
    age: 86400, // Retain completed runs for 24 hours
    count: 500,
  },
  removeOnFail: {
    age: 604800, // Retain failed runs for 7 days for audit & investigation
    count: 1000,
  },
} as const;

/**
 * Calculates exponential backoff with randomized jitter to prevent retry storms.
 *
 * @param attemptsMade - Zero-based or one-based attempt counter from BullMQ
 * @param initialDelayMs - Base initial delay in ms (default: 5000ms)
 * @param maxDelayMs - Upper ceiling for backoff delay (default: 60000ms / 1 min)
 * @param jitterRatio - Spread ratio for randomization around the base exponential curve (default: 0.25 = +/-25%)
 */
export function calculateExponentialBackoffWithJitter(
  attemptsMade: number,
  initialDelayMs: number = 5000,
  maxDelayMs: number = 60000,
  jitterRatio: number = 0.25
): number {
  const exponent = Math.max(0, attemptsMade - 1);
  const baseDelay = Math.min(maxDelayMs, initialDelayMs * Math.pow(2, exponent));
  const minDelay = Math.floor(baseDelay * (1 - jitterRatio));
  const maxDelay = Math.ceil(baseDelay * (1 + jitterRatio));
  const jittered = Math.floor(minDelay + Math.random() * (maxDelay - minDelay + 1));
  return Math.max(initialDelayMs, Math.min(maxDelayMs, jittered));
}

/**
 * Enterprise job configuration for automated payment refund queue.
 * - Maximum attempts: 5 (initial attempt + 4 retries)
 * - Exponential backoff with initial 5-second delay and jitter
 * - Failed jobs retained indefinitely (removeOnFail: false) for financial audit & replay
 * - Completed jobs cleaned up based on retention convention
 */
export const REFUND_JOB_OPTIONS = {
  attempts: 5,
  backoff: {
    type: 'exponentialWithJitter' as const,
    delay: 5000, // 5 seconds initial delay
  },
  removeOnComplete: {
    age: 86400 * 7, // Retain completed refunds for 7 days
    count: 2000, // Retain up to 2000 completed jobs
  },
  removeOnFail: false, // Keep failed jobs indefinitely for financial audit & investigation
} as const;

/**
 * Worker-specific execution settings.
 */
export const WORKER_CONFIG = {
  concurrency: env.QUEUE_CONCURRENCY || 5,
  lockDuration: 30000, // 30 seconds visibility lock
  stalledInterval: 30000, // Check for stalled jobs every 30 seconds
  maxStalledCount: 2, // Re-try stalled jobs at most twice
  shutdownTimeoutMs: 10000, // 10s graceful worker drain period
} as const;

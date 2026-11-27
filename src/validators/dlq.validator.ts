import { z } from 'zod';
import {
  DeadLetterStatus,
  DLQFailureCategory,
  DLQEntityType,
} from '../types/dlq.types.js';

/**
 * Validation schema for DLQ paginated list filtering and sorting query parameters.
 */
export const dlqFilterSchema = z.object({
  page: z.coerce.number().int().positive().optional().default(1),
  limit: z.coerce.number().int().positive().max(100).optional().default(20),
  status: z.nativeEnum(DeadLetterStatus).optional(),
  queueName: z.string().optional(),
  jobType: z.string().optional(),
  failureCategory: z.nativeEnum(DLQFailureCategory).optional(),
  entityType: z.nativeEnum(DLQEntityType).optional(),
  search: z.string().optional(),
  startDate: z.string().optional(),
  endDate: z.string().optional(),
  sortBy: z.string().optional().default('lastFailedAt'),
  sortOrder: z.enum(['asc', 'desc']).optional().default('desc'),
});

/**
 * Validation schema for retrying / recovering a single dead letter job.
 */
export const retryBodySchema = z.object({
  notes: z.string().optional(),
});

/**
 * Validation schema for marking a dead letter job as manually resolved.
 */
export const resolveBodySchema = z.object({
  notes: z.string().min(5, 'Resolution notes must be at least 5 characters'),
});

/**
 * Validation schema for permanently discarding a dead letter job.
 */
export const discardBodySchema = z.object({
  reason: z.string().min(5, 'Discard reason must be at least 5 characters'),
});

/**
 * Validation schema for bulk retry / batch recovery of multiple dead letter jobs.
 */
export const bulkRetryBodySchema = z.object({
  ids: z.array(z.string()).min(1, 'At least one job ID must be provided'),
  notes: z.string().optional(),
});

/**
 * Validation schema for bulk discarding multiple dead letter jobs.
 */
export const bulkDiscardBodySchema = z.object({
  ids: z.array(z.string()).min(1, 'At least one job ID must be provided'),
  reason: z.string().min(5, 'Discard reason must be at least 5 characters'),
});

export type DLQFilterInput = z.infer<typeof dlqFilterSchema>;
export type RetryBodyInput = z.infer<typeof retryBodySchema>;
export type ResolveBodyInput = z.infer<typeof resolveBodySchema>;
export type DiscardBodyInput = z.infer<typeof discardBodySchema>;
export type BulkRetryBodyInput = z.infer<typeof bulkRetryBodySchema>;
export type BulkDiscardBodyInput = z.infer<typeof bulkDiscardBodySchema>;


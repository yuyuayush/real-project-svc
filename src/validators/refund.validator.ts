import { z } from 'zod';
import { RefundRecordStatus } from '../types/refund.types.js';

/**
 * Validation schema for creating / requesting a refund.
 */
export const createRefundSchema = z.object({
  orderId: z.string().min(1, 'Order ID is required'),
  amount: z.number().int().positive('Refund amount must be a positive integer in cents').optional(),
  reason: z.string().trim().optional(),
  customerEmail: z.string().email('Invalid customer email address').optional(),
});

/**
 * Validation schema for querying paginated refunds.
 */
export const listRefundsSchema = z.object({
  page: z.coerce.number().int().positive().optional().default(1),
  limit: z.coerce.number().int().positive().max(100).optional().default(20),
  status: z.nativeEnum(RefundRecordStatus).optional(),
  orderId: z.string().optional(),
  search: z.string().optional(),
  sortBy: z.string().optional().default('createdAt'),
  sortOrder: z.enum(['asc', 'desc']).optional().default('desc'),
});

/**
 * Validation schema for reconciling a refund against Stripe.
 */
export const reconcileRefundSchema = z.object({
  notes: z.string().optional(),
});

export type CreateRefundInput = z.infer<typeof createRefundSchema>;
export type ListRefundsInput = z.infer<typeof listRefundsSchema>;
export type ReconcileRefundInput = z.infer<typeof reconcileRefundSchema>;

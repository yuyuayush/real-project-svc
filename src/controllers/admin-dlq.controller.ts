import { Request, Response } from 'express';
import { deadLetterService } from '../services/dead-letter.service.js';
import { ApiResponse } from '../shared/responses/api-response.js';
import { asyncHandler } from '../shared/utils/async-handler.js';
import { NotFoundError } from '../shared/errors/index.js';
import { DLQAdminUser } from '../types/dlq.types.js';
import {
  dlqFilterSchema,
  retryBodySchema,
  resolveBodySchema,
  discardBodySchema,
  bulkRetryBodySchema,
  bulkDiscardBodySchema,
} from '../validators/dlq.validator.js';

function getAdminUser(req: Request): DLQAdminUser {
  if (req.user) {
    return {
      id: req.user.id || 'admin_usr',
      email: req.user.email || 'admin@payflow.com',
      name: req.user.name || 'Admin Operator',
      role: req.user.role,
    };
  }
  return {
    id: 'system_admin',
    email: 'ops@payflow.internal',
    name: 'Ops Administrator',
    role: 'admin',
  };
}

export class AdminDLQController {
  /**
   * GET /api/v1/admin/dlq
   * Query failed jobs with filtering, pagination, and full-text search.
   */
  listFailedJobs = asyncHandler(async (req: Request, res: Response) => {
    const filter = dlqFilterSchema.parse(req.query);
    const result = await deadLetterService.listFailedJobs(filter);

    return ApiResponse.paginated(
      res,
      result.items,
      result.total,
      'Failed jobs retrieved successfully'
    );
  });

  /**
   * GET /api/v1/admin/dlq/stats
   * Aggregated dashboard telemetry counters.
   */
  getStats = asyncHandler(async (_req: Request, res: Response) => {
    const stats = await deadLetterService.getDashboardStats();
    return ApiResponse.success(res, stats, 'DLQ dashboard telemetry retrieved');
  });

  /**
   * GET /api/v1/admin/dlq/:id
   * Complete audit detail of a single failed job with live entity & Stripe context.
   */
  getJobDetail = asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const detail = await deadLetterService.getJobDetail(id);

    if (!detail) {
      throw new NotFoundError(`Dead Letter Queue record with ID '${id}' not found`);
    }

    return ApiResponse.success(res, detail, 'DLQ job audit details retrieved');
  });

  /**
   * POST /api/v1/admin/dlq/:id/retry
   * Safely recover a failed job with entity state validation.
   */
  retryJob = asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const body = retryBodySchema.parse(req.body || {});
    const admin = getAdminUser(req);

    const result = await deadLetterService.recoverJob(id, admin, body);
    return ApiResponse.success(res, result, result.message);
  });

  /**
   * POST /api/v1/admin/dlq/:id/reconcile
   * Explicitly reconcile state against external provider without re-enqueueing.
   */
  reconcileJob = asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const body = retryBodySchema.parse(req.body || {});
    const admin = getAdminUser(req);

    const result = await deadLetterService.reconcileJob(id, admin, body);
    return ApiResponse.success(res, result, result.message);
  });

  /**
   * POST /api/v1/admin/dlq/:id/resolve
   * Mark as manually resolved with required notes.
   */
  resolveJob = asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const body = resolveBodySchema.parse(req.body);
    const admin = getAdminUser(req);

    const resolved = await deadLetterService.resolveJob(id, admin, body.notes);
    return ApiResponse.success(res, resolved, 'Job marked as resolved');
  });

  /**
   * POST /api/v1/admin/dlq/:id/discard
   * Permanently discard a job with required reason.
   */
  discardJob = asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const body = discardBodySchema.parse(req.body);
    const admin = getAdminUser(req);

    const discarded = await deadLetterService.discardJob(id, admin, body.reason);
    return ApiResponse.success(res, discarded, 'Job marked as discarded');
  });

  /**
   * POST /api/v1/admin/dlq/bulk-retry
   * Safe batch recovery of selected failed jobs.
   */
  bulkRetry = asyncHandler(async (req: Request, res: Response) => {
    const body = bulkRetryBodySchema.parse(req.body);
    const admin = getAdminUser(req);

    const result = await deadLetterService.bulkRecoverJobs(body.ids, admin, { notes: body.notes });
    return ApiResponse.success(
      res,
      result,
      `Processed ${result.total} jobs (${result.succeeded} succeeded, ${result.blocked} blocked, ${result.failed} failed)`
    );
  });

  /**
   * POST /api/v1/admin/dlq/bulk-discard
   * Batch discard of selected jobs.
   */
  bulkDiscard = asyncHandler(async (req: Request, res: Response) => {
    const body = bulkDiscardBodySchema.parse(req.body);
    const admin = getAdminUser(req);

    const result = await deadLetterService.bulkDiscardJobs(body.ids, admin, body.reason);
    return ApiResponse.success(
      res,
      result,
      `Successfully discarded ${result.discardedCount} jobs`
    );
  });
}

export const adminDLQController = new AdminDLQController();

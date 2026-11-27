import { Request, Response } from 'express';
import { refundService } from '../services/refund.service.js';
import { refundProducer } from '../infrastructure/queue/producers/refund.producer.js';
import { ApiResponse } from '../shared/responses/api-response.js';
import { asyncHandler } from '../shared/utils/async-handler.js';
import {
  createRefundSchema,
  listRefundsSchema,
  reconcileRefundSchema,
} from '../validators/refund.validator.js';

export class RefundController {
  /**
   * POST /api/v1/refunds
   * Initiate a refund for an order (creates refund record & enqueues to BullMQ).
   */
  createRefund = asyncHandler(async (req: Request, res: Response) => {
    const body = createRefundSchema.parse(req.body);
    const initiatedBy = req.user?.email || req.user?.id || 'admin';

    const result = await refundService.initiateRefund({
      orderId: body.orderId,
      amount: body.amount,
      reason: body.reason,
      customerEmail: body.customerEmail,
      initiatedBy,
    });

    return ApiResponse.success(res, result, result.message, 201);
  });

  /**
   * GET /api/v1/refunds
   * Query paginated list of all refunds with status, order, or search filtering.
   */
  listRefunds = asyncHandler(async (req: Request, res: Response) => {
    const query = listRefundsSchema.parse(req.query);
    const result = await refundService.listRefunds(query);

    return ApiResponse.paginated(
      res,
      result.items,
      result.total,
      'Refunds retrieved successfully'
    );
  });

  /**
   * GET /api/v1/refunds/:id
   * Retrieve single refund details by ID or refundNumber along with associated order.
   */
  getRefundById = asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    const result = await refundService.getRefundById(id);

    return ApiResponse.success(res, result, 'Refund details retrieved successfully');
  });

  /**
   * GET /api/v1/refunds/order/:orderId
   * Retrieve all refund records associated with a specific order.
   */
  getRefundsByOrderId = asyncHandler(async (req: Request, res: Response) => {
    const orderId = String(req.params.orderId);
    const result = await refundService.getRefundsByOrderId(orderId);

    return ApiResponse.success(res, result, 'Order refunds retrieved successfully');
  });

  /**
   * POST /api/v1/refunds/:id/reconcile
   * Check and reconcile refund state against live Stripe gateway.
   */
  reconcileRefund = asyncHandler(async (req: Request, res: Response) => {
    const id = String(req.params.id);
    reconcileRefundSchema.parse(req.body || {});

    const result = await refundService.reconcileRefund(id);
    return ApiResponse.success(res, result, result.message);
  });

  /**
   * POST /api/v1/refunds/sweep
   * Enqueue a background refund reconciliation sweep job to BullMQ.
   */
  triggerSweep = asyncHandler(async (_req: Request, res: Response) => {
    const jobId = await refundProducer.triggerRefundReconciliation();
    return ApiResponse.success(
      res,
      { jobId },
      'Refund reconciliation sweep job enqueued to BullMQ background worker'
    );
  });
}

export const refundController = new RefundController();

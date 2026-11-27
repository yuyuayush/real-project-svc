import { Job } from 'bullmq';
import {
  RefundJobPayload,
  RefundJobResult,
  RefundJobType,
  RefundReconciliationSweepJobData,
} from '../types/queue.types.js';
import { refundService } from '../../../services/refund.service.js';
import { REFUND_JOB_OPTIONS } from '../config/queue.config.js';
import { logger } from '../../../config/logger.js';

/**
 * BullMQ processor for processing asynchronous, idempotent Stripe refunds.
 *
 * Enforces production-grade retry policies & backoff:
 * 1. Delegates to RefundService for financial idempotency and state claims.
 * 2. Classifies errors (Rate limiting, Network timeout, Stripe server vs permanent validation).
 * 3. Enforces exponential backoff with randomized jitter.
 * 4. Tracks telemetry (attempts, exhaustions, permanent failures, manual reviews).
 * 5. Handles automated repeatable reconciliation sweeps.
 */
export async function processRefundJob(
  job: Job<RefundJobPayload, RefundJobResult>
): Promise<RefundJobResult> {
  const { data, id, attemptsMade, opts } = job;
  const maxAttempts = opts?.attempts || REFUND_JOB_OPTIONS.attempts;

  logger.info(
    {
      jobId: id,
      jobType: data.jobType,
      attempt: attemptsMade + 1,
      maxAttempts,
    },
    '💳 [REFUND WORKER] Processing background refund job'
  );

  // 1. Handle Repeatable Refund Reconciliation Sweeps
  if (data.jobType === RefundJobType.REFUND_RECONCILIATION_SWEEP) {
    const sweepData = data as RefundReconciliationSweepJobData;
    const reconciledCount = await refundService.reconcilePendingRefunds(
      sweepData.cutoffMinutes || 10,
      sweepData.limit || 50
    );
    return {
      success: true,
      reconciledCount,
      status: 'SWEEP_COMPLETED',
      processedAt: new Date().toISOString(),
    };
  }

  // 2. Delegate standard refund execution to RefundService
  const refundData = data as any;
  return refundService.executeRefund({
    orderId: refundData.orderId,
    orderNumber: refundData.orderNumber,
    paymentIntentId: refundData.paymentIntentId,
    stripeChargeId: refundData.stripeChargeId,
    amount: refundData.amount,
    currency: refundData.currency,
    customerEmail: refundData.customerEmail,
    reason: refundData.reason,
    jobId: id || `refund_job_${Date.now()}`,
    attemptsMade,
    maxAttempts,
    correlationId: refundData.correlationId,
  });
}

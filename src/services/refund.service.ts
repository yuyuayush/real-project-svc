import { v4 as uuidv4 } from 'uuid';
import Stripe from 'stripe';
import { UnrecoverableError } from 'bullmq';
import { stripeService } from './stripe.service.js';
import { orderRepository } from '../repositories/order.repository.js';
import { refundRepository } from '../repositories/refund.repository.js';
import {
  RefundRecordStatus,
  DeadLetterRefundQuery,
  DeadLetterStats,
  ManualResolveRefundInput,
  ReplayRefundResult,
  ListRefundsQuery,
  InitiateRefundInput,
  InitiateRefundResult,
} from '../types/refund.types.js';
import { NotFoundError, BadRequestError } from '../shared/errors/index.js';
import { OrderStatus, PaymentStatus } from '../constants/order-status.js';
import {
  classifyRefundError,
  RefundErrorCategory,
  toUnrecoverableIfPermanent,
} from '../infrastructure/queue/errors/refund-error-classifier.js';
import { refundMetrics } from '../infrastructure/queue/monitoring/refund-metrics.js';
import {
  calculateExponentialBackoffWithJitter,
  REFUND_JOB_OPTIONS,
} from '../infrastructure/queue/config/queue.config.js';
import { logger } from '../config/logger.js';
import { RefundJobResult } from '../infrastructure/queue/types/queue.types.js';
import { refundProducer } from '../infrastructure/queue/producers/refund.producer.js';
import { emailProducer } from '../infrastructure/queue/producers/email.producer.js';

export interface ExecuteRefundParams {
  orderId: string;
  orderNumber?: string;
  paymentIntentId: string;
  stripeChargeId?: string;
  amount?: number;
  currency?: string;
  customerEmail?: string;
  reason?: string;
  jobId?: string;
  attemptsMade?: number;
  maxAttempts?: number;
  correlationId?: string;
}

export class RefundService {
  /**
   * ⚠️ BACKGROUND WORKER EXECUTION HANDLER ONLY
   *
   * This method is NEVER called directly by HTTP controllers or API endpoints.
   * It is strictly consumed and executed asynchronously by the BullMQ Refund Worker
   * (via `processRefundJob` in `src/infrastructure/queue/processors/refund.processor.ts`).
   *
   * Enforces end-to-end financial safety:
   * 1. Compare-and-swap atomic condition transitions (lock-free)
   * 2. Stable idempotency keys
   * 3. External Stripe API call with typed error classification
   * 4. Exponential backoff with jitter on transient failures
   * 5. Retry exhaustion & DLQ persistence
   */
  async executeRefund(params: ExecuteRefundParams): Promise<RefundJobResult> {
    const {
      orderId,
      orderNumber,
      paymentIntentId,
      stripeChargeId,
      amount,
      currency = 'USD',
      customerEmail,
      reason = 'Refund processing',
      jobId = `refund_job_${Date.now()}`,
      attemptsMade = 0,
      maxAttempts = REFUND_JOB_OPTIONS.attempts,
      correlationId = `ref_corr_${uuidv4().slice(0, 8)}`,
    } = params;

    const attemptNumber = attemptsMade + 1;
    const startTime = Date.now();

    // 1. Validate payload structure
    if (!orderId || !paymentIntentId) {
      const classified = classifyRefundError(
        new Error('Missing required orderId or paymentIntentId in refund payload'),
        { orderId, paymentIntentId, amount }
      );
      refundMetrics.incrementPermanentFailures();
      refundMetrics.incrementRefundsPendingManualReview();
      logger.error(
        {
          orderId,
          paymentIntentId,
          jobId,
          attemptNumber,
          maxAttempts,
          errorCategory: classified.category,
          isRetryable: false,
        },
        ' Non-retryable error: Missing essential refund parameters'
      );
      throw toUnrecoverableIfPermanent(classified);
    }

    // 2. Validate trusted order from database
    const order = await orderRepository.findById(orderId);
    if (!order) {
      const classified = classifyRefundError(
        new Error(`Order ${orderId} does not exist in database`),
        { orderId, paymentIntentId }
      );
      refundMetrics.incrementPermanentFailures();
      refundMetrics.incrementRefundsPendingManualReview();
      logger.error(
        {
          orderId,
          paymentIntentId,
          jobId,
          attemptNumber,
          errorCategory: classified.category,
        },
        '❌ Non-retryable error: Order not found'
      );
      throw toUnrecoverableIfPermanent(classified);
    }

    const orderPi =
      order.payment?.stripePaymentIntentId ||
      order.payment?.transactionId;

    if (orderPi && orderPi !== paymentIntentId) {
      const classified = classifyRefundError(
        new Error(`PaymentIntent ${paymentIntentId} does not match order record ${orderPi}`),
        { orderId, paymentIntentId }
      );
      refundMetrics.incrementPermanentFailures();
      refundMetrics.incrementRefundsPendingManualReview();
      logger.error(
        {
          orderId,
          providedPi: paymentIntentId,
          orderPi,
          errorCategory: classified.category,
        },
        '❌ Non-retryable error: Payment intent mismatch'
      );
      throw toUnrecoverableIfPermanent(classified);
    }

    const trustedAmount = amount !== undefined && amount > 0 ? amount : Math.round(order.total || 0);

    if (trustedAmount <= 0) {
      const classified = classifyRefundError(
        new Error(`Invalid refund amount: ${trustedAmount}`),
        { orderId, paymentIntentId, amount: trustedAmount }
      );
      refundMetrics.incrementPermanentFailures();
      refundMetrics.incrementRefundsPendingManualReview();
      logger.error(
        {
          orderId,
          amount: trustedAmount,
          errorCategory: classified.category,
        },
        '❌ Non-retryable error: Invalid refund amount'
      );
      throw toUnrecoverableIfPermanent(classified);
    }

    // 3. Resolve stable idempotency key (strictly reused across all retries)
    const idempotencyKey = jobId.startsWith('refund_')
      ? jobId
      : `refund_op_${order.id}_${paymentIntentId}`;

    // 4. Retrieve or initialize durable MongoDB refund record
    const { refund: refundRecord } = await refundRepository.getOrCreateRefund({
      orderId: order.id,
      orderNumber: orderNumber || order.orderNumber,
      customerEmail: customerEmail || order.customer?.email,
      paymentIntentId,
      stripeChargeId: stripeChargeId || order.payment?.stripeChargeId,
      amount: trustedAmount,
      currency: (currency || order.currency || 'USD').toUpperCase(),
      reason,
      idempotencyKey,
      jobId,
      metadata: { correlationId, maxAttempts },
    });

    // 5. Short-circuit if refund is already completed (Idempotent skip)
    if (refundRecord.status === RefundRecordStatus.SUCCEEDED && refundRecord.stripeRefundId) {
      logger.info(
        {
          refundId: refundRecord.id,
          orderId: order.id,
          paymentIntentId,
          stripeRefundId: refundRecord.stripeRefundId,
          jobId,
          attemptNumber,
        },
        'ℹ️ Refund is already marked SUCCEEDED in MongoDB. Skipping execution.'
      );

      await this.synchronizeOrderRefundState(order.id, refundRecord.stripeRefundId, refundRecord.amount, reason);

      return {
        success: true,
        refundId: refundRecord.stripeRefundId,
        orderId: order.id,
        paymentIntentId,
        amount: refundRecord.amount,
        status: 'succeeded',
        processedAt: refundRecord.completedAt?.toISOString() || new Date().toISOString(),
      };
    }

    // 6. Compare-and-swap atomic lease acquisition with automatic crash expiry protection
    const processingRecord = await refundRepository.acquireProcessingLease(
      refundRecord.id,
      2 * 60 * 1000 // 2-minute lease duration for external gateway call
    );

    if (!processingRecord) {
      const current = await refundRepository.findById(refundRecord.id);
      if (current?.status === RefundRecordStatus.SUCCEEDED) {
        logger.info(
          { refundId: current.id, orderId: order.id, stripeRefundId: current.stripeRefundId },
          'ℹ️ Refund was already completed by another execution. Skipping.'
        );
        return {
          success: true,
          refundId: current.stripeRefundId,
          orderId: order.id,
          paymentIntentId,
          amount: current.amount,
          status: 'succeeded',
          processedAt: current.completedAt?.toISOString() || new Date().toISOString(),
        };
      }

      if (current?.status === RefundRecordStatus.PROCESSING) {
        const remainingLeaseMs = current.leaseExpiresAt
          ? Math.max(0, current.leaseExpiresAt.getTime() - Date.now())
          : 0;

        logger.warn(
          { refundId: current.id, orderId: order.id, remainingSeconds: Math.round(remainingLeaseMs / 1000) },
          '⚠️ Active unexpired lease held by another worker. Yielding job.'
        );
        return {
          success: false,
          orderId: order.id,
          paymentIntentId,
          status: 'processing_concurrent',
          processedAt: new Date().toISOString(),
          error: 'Active unexpired lease held by another worker',
        };
      }
    }

    // 7. Call Stripe API with stable idempotency key
    let stripeRefund: Stripe.Refund;
    try {
      stripeRefund = await stripeService.createRefund({
        paymentIntentId,
        amountInCents: trustedAmount,
        reason: this.mapToStripeRefundReason(reason),
        idempotencyKey: refundRecord.idempotencyKey,
        metadata: {
          orderId: order.id,
          orderNumber: order.orderNumber || '',
          refundRecordId: refundRecord.id,
          jobId,
          attemptNumber: String(attemptNumber),
        },
      });
    } catch (rawErr: unknown) {
      // Classify error using typed rules and HTTP codes
      const classified = classifyRefundError(rawErr, {
        orderId: order.id,
        paymentIntentId,
        amount: trustedAmount,
      });

      const nextRetryDelayMs = classified.isRetryable
        ? calculateExponentialBackoffWithJitter(attemptNumber, REFUND_JOB_OPTIONS.backoff.delay)
        : undefined;

      // Structured logging with exact operational metrics
      logger.error(
        {
          refundId: refundRecord.id,
          orderId: order.id,
          paymentIntentId,
          jobId,
          attemptNumber,
          maxAttempts,
          errorCategory: classified.category,
          isRetryable: classified.isRetryable,
          requiresManualReview: classified.requiresManualReview,
          retryDelayMs: nextRetryDelayMs,
          errorCode: classified.errorCode,
          err: classified.message,
        },
        classified.isRetryable
          ? `⚠️ [REFUND RETRY] Transient failure on attempt ${attemptNumber}/${maxAttempts}. Will retry in ~${Math.round((nextRetryDelayMs || 0) / 1000)}s`
          : `❌ [REFUND PERMANENT] Non-retryable error on attempt ${attemptNumber}/${maxAttempts}`
      );

      // Check for Max Attempts Exhaustion
      if (classified.isRetryable && attemptNumber >= maxAttempts) {
        refundMetrics.incrementRetryExhaustion();
        refundMetrics.incrementRefundsPendingManualReview();

        await refundRepository.markExhausted(refundRecord.id, {
          code: classified.errorCode,
          reason: `Max attempts (${maxAttempts}) exhausted`,
          message: classified.message,
        });

        logger.error(
          {
            refundId: refundRecord.id,
            orderId: order.id,
            totalAttempts: attemptNumber,
            maxAttempts,
          },
          '🚨 [REFUND RETRY EXHAUSTION] Max attempts reached. Refund marked MANUAL_REVIEW_REQUIRED for operator review.'
        );

        // Throw UnrecoverableError to prevent BullMQ from looping past max attempts
        throw new UnrecoverableError(
          `Refund attempts exhausted (${attemptNumber}/${maxAttempts}): ${classified.message}`
        );
      }

      if (classified.isRetryable) {
        refundMetrics.incrementRetryAttempts();
        // Atomic condition: transition back to FAILED so the next BullMQ retry attempt can process it
        await refundRepository.markFailed(refundRecord.id, {
          code: classified.errorCode,
          reason: classified.category,
          message: classified.message,
          isPermanent: false,
        });
        // Rethrow standard error for BullMQ exponential backoff
        throw classified.originalError instanceof Error
          ? classified.originalError
          : new Error(classified.message);
      }

      // Permanent failure
      refundMetrics.incrementPermanentFailures();
      if (classified.requiresManualReview) {
        refundMetrics.incrementRefundsPendingManualReview();
      }

      await refundRepository.markFailed(refundRecord.id, {
        code: classified.errorCode,
        reason: classified.category,
        message: classified.message,
        isPermanent: true,
      });

      throw toUnrecoverableIfPermanent(classified);
    }

    const durationMs = Date.now() - startTime;

    // 8. Differentiate Stripe Response Status
    if (stripeRefund.status === 'succeeded') {
      await refundRepository.markCompleted(refundRecord.id, stripeRefund.id, {
        stripeStatus: stripeRefund.status,
        stripeAmount: stripeRefund.amount,
        stripeCurrency: stripeRefund.currency,
        durationMs,
        attemptsMade: attemptNumber,
      });

      await this.synchronizeOrderRefundState(order.id, stripeRefund.id, stripeRefund.amount, reason);

      refundMetrics.incrementRefundsSuccessfullyRecovered();

      logger.info(
        {
          refundId: refundRecord.id,
          orderId: order.id,
          paymentIntentId,
          stripeRefundId: stripeRefund.id,
          amount: stripeRefund.amount,
          currency: stripeRefund.currency,
          attemptNumber,
          durationMs,
        },
        '🎉 [REFUND SETTLED] Stripe refund succeeded and persisted to database'
      );

      return {
        success: true,
        refundId: stripeRefund.id,
        orderId: order.id,
        paymentIntentId,
        amount: stripeRefund.amount,
        status: 'succeeded',
        processedAt: new Date().toISOString(),
      };
    }

    if (stripeRefund.status === 'pending') {
      await refundRepository.markPendingSettlement(refundRecord.id, stripeRefund.id, {
        stripeStatus: stripeRefund.status,
        durationMs,
        attemptsMade: attemptNumber,
      });

      logger.warn(
        {
          refundId: refundRecord.id,
          orderId: order.id,
          stripeRefundId: stripeRefund.id,
          status: 'pending',
          attemptNumber,
        },
        '⏳ [REFUND PENDING] Stripe refund is pending settlement. Order remains in REFUND_PENDING.'
      );

      return {
        success: true,
        refundId: stripeRefund.id,
        orderId: order.id,
        paymentIntentId,
        amount: stripeRefund.amount,
        status: 'pending',
        processedAt: new Date().toISOString(),
      };
    }

    // Terminal failed or canceled response from Stripe
    await refundRepository.markFailed(refundRecord.id, {
      code: stripeRefund.failure_reason || 'STRIPE_STATUS_NOT_SUCCEEDED',
      reason: `Stripe status: ${stripeRefund.status}`,
      message: stripeRefund.failure_reason || 'Refund failed on payment network',
      isPermanent: true,
    });

    refundMetrics.incrementPermanentFailures();
    refundMetrics.incrementRefundsPendingManualReview();

    throw new UnrecoverableError(`Stripe refund failed with terminal status: ${stripeRefund.status}`);
  }

  /**
   * Reconciles unsettled, pending, or retry-exhausted refund records against Stripe.
   */
  async reconcilePendingRefunds(cutoffMinutes: number = 10, limit: number = 50): Promise<number> {
    const candidates = await refundRepository.findRefundsRequiringReconciliation(cutoffMinutes, limit);
    let reconciledCount = 0;

    for (const refund of candidates) {
      try {
        let stripeRefund: Stripe.Refund | null = null;

        if (refund.stripeRefundId) {
          stripeRefund = await stripeService.getRefund(refund.stripeRefundId).catch(() => null);
        } else if (refund.paymentIntentId) {
          const list = await stripeService.listRefundsForPaymentIntent(refund.paymentIntentId).catch(() => []);
          if (list && list.length > 0) {
            stripeRefund = list[0];
          }
        }

        if (stripeRefund && stripeRefund.status === 'succeeded') {
          await refundRepository.markCompleted(refund.id, stripeRefund.id, {
            reconciledBySweep: true,
            reconciledAt: new Date(),
          });

          await this.synchronizeOrderRefundState(refund.orderId, stripeRefund.id, stripeRefund.amount, refund.reason);
          reconciledCount++;
          refundMetrics.incrementRefundsSuccessfullyRecovered();

          logger.info(
            { refundId: refund.id, orderId: refund.orderId, stripeRefundId: stripeRefund.id },
            '✅ [RECONCILIATION] Successfully settled refund discovered via sweep'
          );
        }
      } catch (err: unknown) {
        logger.warn(
          { refundId: refund.id, err: (err as Error).message },
          'Non-blocking warning during refund reconciliation check'
        );
      }
    }

    return reconciledCount;
  }

  private async synchronizeOrderRefundState(
    orderId: string,
    stripeRefundId: string,
    amount: number,
    reason?: string
  ): Promise<void> {
    const order = await orderRepository.findById(orderId);
    if (order && order.status !== OrderStatus.REFUNDED) {
      const updatedOrder = await orderRepository.updateStatus(orderId, OrderStatus.REFUNDED, {
        paymentStatus: PaymentStatus.REFUNDED,
        refundId: stripeRefundId,
        refundAmount: amount,
        refundedAt: new Date(),
        refundReason: reason || 'Refund processed',
      });

      // Asynchronously trigger customer refund confirmation email via BullMQ email worker
      const targetOrder = updatedOrder || order;
      if (targetOrder.customer?.email) {
        try {
          const emailJobId = await emailProducer.sendRefundConfirmation(
            targetOrder,
            amount,
            reason
          );
          logger.info(
            {
              orderId,
              orderNumber: targetOrder.orderNumber,
              refundId: stripeRefundId,
              emailJobId,
              recipient: targetOrder.customer.email,
            },
            '📧 [REFUND EMAIL] Enqueued refund confirmation email to BullMQ email worker'
          );
        } catch (err: unknown) {
          logger.warn(
            { orderId, err: (err as Error).message },
            '⚠️ Non-blocking warning: Failed to enqueue refund confirmation email to BullMQ'
          );
        }
      }
    }
  }

  private mapToStripeRefundReason(reason?: string): Stripe.RefundCreateParams.Reason | undefined {
    if (!reason) return 'requested_by_customer';
    const lower = reason.toLowerCase();
    if (lower.includes('duplicate')) return 'duplicate';
    if (lower.includes('fraud')) return 'fraudulent';
    return 'requested_by_customer';
  }

  /**
   * High-level entry point to initiate a refund for an order.
   * Validates business state, ensures idempotency, creates the durable refund record,
   * enqueues background processing, and marks the order as REFUND_PENDING.
   */
  async initiateRefund(input: InitiateRefundInput): Promise<InitiateRefundResult> {
    const { orderId, amount, reason, customerEmail, initiatedBy } = input;

    const order = await orderRepository.findById(orderId);
    if (!order) {
      throw new NotFoundError(`Order with ID '${orderId}' was not found`);
    }

    const paymentIntentId = order.payment?.stripePaymentIntentId || order.payment?.transactionId;
    if (!paymentIntentId) {
      throw new BadRequestError(`Order '${orderId}' does not have an associated Stripe payment to refund`);
    }

    if (order.status === OrderStatus.REFUNDED || order.paymentStatus === PaymentStatus.REFUNDED) {
      throw new BadRequestError(`Order '${orderId}' has already been refunded`);
    }

    if (
      order.status === OrderStatus.REFUND_PENDING ||
      order.paymentStatus === PaymentStatus.REFUND_PENDING
    ) {
      throw new BadRequestError(`A refund for order '${orderId}' is already in progress`);
    }

    const orderTotal = Math.round(order.total || 0);
    const refundAmount = amount !== undefined ? amount : orderTotal;

    if (refundAmount <= 0) {
      throw new BadRequestError(`Refund amount must be greater than 0 (provided: ${refundAmount})`);
    }

    if (refundAmount > orderTotal) {
      throw new BadRequestError(
        `Refund amount (${refundAmount}) cannot exceed order total (${orderTotal})`
      );
    }

    const currency = (order.currency || 'USD').toUpperCase();
    const refundReason = reason || 'Customer requested refund';
    const idempotencyKey = `refund_op_${order.id}_${paymentIntentId}`;

    // Get or create the durable refund tracking record in MongoDB
    const { refund } = await refundRepository.getOrCreateRefund({
      orderId: order.id,
      orderNumber: order.orderNumber,
      userId: order.userId,
      customerEmail: customerEmail || order.customer?.email,
      paymentIntentId,
      stripeChargeId: order.payment?.stripeChargeId,
      amount: refundAmount,
      currency,
      reason: refundReason,
      idempotencyKey,
      metadata: {
        initiatedBy: initiatedBy || 'admin',
        orderStatusAtInitiation: order.status,
      },
    });

    if (refund.status === RefundRecordStatus.SUCCEEDED) {
      await this.synchronizeOrderRefundState(
        order.id,
        refund.stripeRefundId || 'manual_sync',
        refund.amount,
        refund.reason
      );
      return {
        refund,
        jobId: refund.jobId,
        alreadyProcessed: true,
        message: 'Refund was already completed in the gateway',
      };
    }

    // Enqueue refund to BullMQ
    const enqueueResult = await refundProducer.enqueueReturnRefund({
      order,
      paymentIntentId,
      amount: refundAmount,
      currency,
      reason: refundReason,
    });

    // Update order status to REFUND_PENDING
    await orderRepository.updateStatus(order.id, OrderStatus.REFUND_PENDING, {
      paymentStatus: PaymentStatus.REFUND_PENDING,
    });

    logger.info(
      {
        orderId: order.id,
        refundId: refund.id,
        jobId: enqueueResult.jobId,
        amount: refundAmount,
      },
      '💳 [REFUND INITIATED] Refund created and enqueued to BullMQ'
    );

    return {
      refund,
      jobId: enqueueResult.jobId,
      message: 'Refund initiated successfully and queued for background processing',
    };
  }

  /**
   * Retrieves a refund record by ID or refundNumber, including associated order details.
   */
  async getRefundById(id: string) {
    const refund = await refundRepository.findByIdOrNumber(id);
    if (!refund) {
      throw new NotFoundError(`Refund with ID or number '${id}' not found`);
    }
    const order = await orderRepository.findById(refund.orderId);
    return { refund, order };
  }

  /**
   * Retrieves all refunds associated with a specific order ID.
   */
  async getRefundsByOrderId(orderId: string) {
    const order = await orderRepository.findById(orderId);
    if (!order) {
      throw new NotFoundError(`Order with ID '${orderId}' not found`);
    }
    const refunds = await refundRepository.findByOrderId(orderId);
    return { order, refunds };
  }

  /**
   * Paginated query for all refunds across the system with filtering.
   */
  async listRefunds(query: ListRefundsQuery = {}) {
    return refundRepository.findRefunds(query);
  }

  /**
   * Reconciles a refund against Stripe in real time.
   */
  async reconcileRefund(id: string) {
    const refund = await refundRepository.findByIdOrNumber(id);
    if (!refund) {
      throw new NotFoundError(`Refund with ID or number '${id}' not found`);
    }

    // If already succeeded, return immediately
    if (refund.status === RefundRecordStatus.SUCCEEDED) {
      return { refund, reconciled: true, message: 'Refund is already confirmed SUCCEEDED' };
    }

    try {
      const stripeRefunds = await stripeService.listRefundsForPaymentIntent(refund.paymentIntentId);
      const matchingRefund = stripeRefunds?.find(
        (sr: any) =>
          sr.id === refund.stripeRefundId ||
          sr.status === 'succeeded' ||
          sr.amount === refund.amount
      );

      if (matchingRefund && matchingRefund.status === 'succeeded') {
        const updatedDoc = await refundRepository.markCompleted(
          refund.id,
          matchingRefund.id,
          { reconciledAt: new Date(), source: 'manual_reconcile_api' }
        );
        await this.synchronizeOrderRefundState(
          refund.orderId,
          matchingRefund.id,
          matchingRefund.amount,
          refund.reason
        );
        return {
          refund: updatedDoc || refund,
          reconciled: true,
          message: 'Refund confirmed on Stripe gateway and synchronized with local database',
        };
      }

      return {
        refund,
        reconciled: false,
        message: 'No completed refund found on Stripe gateway yet for this payment intent',
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new BadRequestError(`Failed to reconcile refund with Stripe: ${msg}`);
    }
  }

  /**
   * Retrieves paginated DLQ items requiring manual review or failed.
   */
  async getDeadLetterQueue(query: DeadLetterRefundQuery = {}) {
    return refundRepository.findDeadLetterJobs(query);
  }

  /**
   * Retrieves summary telemetry for DLQ items.
   */
  async getDeadLetterStats(): Promise<DeadLetterStats> {
    return refundRepository.getDeadLetterStats();
  }

  /**
   * Get detailed audit view of a single DLQ item including order data.
   */
  async getDeadLetterDetail(id: string) {
    const refund = await refundRepository.findById(id);
    if (!refund) return null;
    const order = await orderRepository.findById(refund.orderId);
    return { refund, order };
  }

  /**
   * Replays a specific failed/dead-letter refund job back into BullMQ.
   */
  async replayDeadLetterRefund(
    refundId: string,
    options: { notes?: string; requestedBy?: string } = {}
  ): Promise<ReplayRefundResult> {
    const refund = await refundRepository.findById(refundId);
    if (!refund) {
      throw new Error(`Refund record ${refundId} not found`);
    }

    if (refund.status === RefundRecordStatus.SUCCEEDED) {
      throw new Error(`Refund ${refundId} is already marked SUCCEEDED and cannot be replayed.`);
    }

    if (refund.status === RefundRecordStatus.RESOLVED_MANUALLY) {
      throw new Error(`Refund ${refundId} has already been resolved manually and cannot be replayed.`);
    }

    // Reset document state in MongoDB back to PENDING
    const resetDoc = await refundRepository.resetForReplay(refundId, options.notes);
    if (!resetDoc) {
      throw new Error(`Failed to reset refund record ${refundId} for replay.`);
    }

    // Re-enqueue job into BullMQ
    const enqueueResult = await refundProducer.enqueueReplayRefund({
      id: resetDoc.id,
      orderId: resetDoc.orderId,
      orderNumber: resetDoc.orderNumber,
      paymentIntentId: resetDoc.paymentIntentId,
      stripeChargeId: resetDoc.stripeChargeId,
      amount: resetDoc.amount,
      currency: resetDoc.currency,
      customerEmail: resetDoc.customerEmail,
      reason: resetDoc.reason,
      idempotencyKey: resetDoc.idempotencyKey,
      jobId: resetDoc.jobId,
    });

    logger.info(
      {
        refundId: resetDoc.id,
        orderId: resetDoc.orderId,
        jobId: enqueueResult.jobId,
        requestedBy: options.requestedBy || 'admin',
      },
      '🔁 [DLQ REPLAY] Refund re-enqueued for background execution'
    );

    return {
      refundId: resetDoc.id,
      jobId: enqueueResult.jobId,
      replayed: true,
      message: 'Refund successfully reset and re-enqueued for background processing',
    };
  }

  /**
   * Bulk replay multiple DLQ jobs.
   */
  async bulkReplayDeadLetterQueue(options: {
    ids?: string[];
    notes?: string;
    requestedBy?: string;
  } = {}): Promise<{
    totalRequested: number;
    replayedCount: number;
    failedCount: number;
    results: ReplayRefundResult[];
  }> {
    let targetIds = options.ids;

    if (!targetIds || targetIds.length === 0) {
      const pendingJobs = await refundRepository.findDeadLetterJobs({ limit: 50 });
      targetIds = pendingJobs.items.map((i) => i.id);
    }

    const results: ReplayRefundResult[] = [];
    let replayedCount = 0;
    let failedCount = 0;

    for (const id of targetIds) {
      try {
        const res = await this.replayDeadLetterRefund(id, {
          notes: options.notes,
          requestedBy: options.requestedBy,
        });
        results.push(res);
        replayedCount++;
      } catch (err: unknown) {
        failedCount++;
        results.push({
          refundId: id,
          jobId: '',
          replayed: false,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      totalRequested: targetIds.length,
      replayedCount,
      failedCount,
      results,
    };
  }

  /**
   * Manually resolve a DLQ item out-of-band.
   */
  async resolveDeadLetterRefund(
    refundId: string,
    input: ManualResolveRefundInput
  ) {
    const refund = await refundRepository.findById(refundId);
    if (!refund) {
      throw new Error(`Refund record ${refundId} not found`);
    }

    const resolved = await refundRepository.resolveManually(refundId, input);
    if (!resolved) {
      throw new Error(`Failed to update refund record ${refundId} to resolved.`);
    }

    if (input.stripeRefundId) {
      await this.synchronizeOrderRefundState(
        refund.orderId,
        input.stripeRefundId,
        refund.amount,
        `Manual resolution: ${input.notes}`
      );
    }

    logger.info(
      {
        refundId: resolved.id,
        orderId: resolved.orderId,
        resolvedBy: input.resolvedBy,
        stripeRefundId: input.stripeRefundId,
      },
      '✅ [DLQ RESOLVED] Refund manually resolved by operator'
    );

    return resolved;
  }
}

export const refundService = new RefundService();

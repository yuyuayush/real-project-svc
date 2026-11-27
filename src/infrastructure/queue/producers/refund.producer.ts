import { JobsOptions } from 'bullmq';
import { v4 as uuidv4 } from 'uuid';
import { getRefundQueue } from '../queues/refund.queue.js';
import { REFUND_JOB_OPTIONS, QUEUE_NAMES } from '../config/queue.config.js';
import {
  RefundJobPayload,
  RefundJobType,
  LatePaymentRefundJobData,
  OrderReturnRefundJobData,
  RefundReconciliationSweepJobData,
  JobPriority,
} from '../types/queue.types.js';
import { Order } from '../../../types/index.js';
import { logger } from '../../../config/logger.js';

/**
 * Refund job name constants
 */
export const REFUND_JOB_NAMES = {
  LATE_PAYMENT_REFUND: 'refund:late-payment-shortage',
  ORDER_CANCELLATION: 'refund:order-cancellation',
  ADMIN_REQUESTED: 'refund:admin-requested',
  ORDER_RETURN: 'refund:order-return',
  RECONCILIATION_SWEEP: 'refund:reconciliation-sweep',
} as const;

export interface EnqueueLatePaymentRefundParams {
  order: Order;
  paymentIntentId: string;
  amount?: number; // In cents / currency minor units
  currency?: string;
  reason?: string;
  reservationId?: string;
  shortageReason?: string;
  correlationId?: string;
  options?: JobsOptions;
}

export interface EnqueueReturnRefundParams {
  order: Order;
  paymentIntentId: string;
  amount?: number;
  currency?: string;
  reason?: string;
  correlationId?: string;
  options?: JobsOptions;
}

export interface EnqueueRefundResult {
  jobId: string;
  enqueued: boolean;
  alreadyQueued?: boolean;
}

export class RefundProducer {
  /**
   * Enqueue late payment refund job.
   *
   * Uses deterministic job ID (`refund_late_${order.id}_${paymentIntentId}`)
   * to guarantee idempotency across duplicate reconciliation runs or webhook replays.
   */
  async enqueueLatePaymentRefund(params: EnqueueLatePaymentRefundParams): Promise<EnqueueRefundResult> {
    const {
      order,
      paymentIntentId,
      amount,
      currency,
      reason = 'Physical inventory depleted before late payment arrival',
      reservationId,
      shortageReason,
      correlationId = `rec_refund_${uuidv4().replace(/-/g, '').slice(0, 12)}`,
      options,
    } = params;

    // Deterministic job ID guarantees idempotency across repeated reconciliation cycles
    const jobId = `refund_late_${order.id}_${paymentIntentId}`;

    const refundAmount = amount !== undefined ? amount : Math.round(order.total || 0);
    const refundCurrency = (currency || order.currency || 'USD').toUpperCase();

    const payload: LatePaymentRefundJobData = {
      jobType: RefundJobType.LATE_PAYMENT_EXPIRED_ORDER,
      orderId: order.id,
      orderNumber: order.orderNumber,
      paymentIntentId,
      stripeChargeId: order.payment?.stripeChargeId,
      amount: refundAmount,
      currency: refundCurrency,
      customerEmail: order.customer?.email,
      reason,
      reservationId,
      shortageReason,
      correlationId,
      enqueuedAt: new Date().toISOString(),
    };

    try {
      const queue = getRefundQueue();

      // Check if job with this deterministic ID already exists in queue (waiting, active, completed, or delayed)
      const existingJob = await queue.getJob(jobId).catch(() => null);
      if (existingJob) {
        const state = await existingJob.getState().catch(() => 'unknown');
        logger.info(
          { jobId, orderId: order.id, paymentIntentId, state },
          'Refund job already exists in BullMQ queue (idempotent skipped)'
        );
        return { jobId, enqueued: false, alreadyQueued: true };
      }

      const job = await queue.add(
        REFUND_JOB_NAMES.LATE_PAYMENT_REFUND,
        payload,
        {
          jobId,
          ...REFUND_JOB_OPTIONS,
          priority: JobPriority.CRITICAL, // Refunds have high financial priority
          ...options,
        }
      );

      logger.info(
        {
          jobId: job.id,
          orderId: order.id,
          orderNumber: order.orderNumber,
          amount: refundAmount,
          currency: refundCurrency,
          paymentIntentId,
          correlationId,
        },
        '💳 Enqueued late-payment refund job to BullMQ'
      );

      return { jobId: job.id || jobId, enqueued: true };
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      logger.error(
        { err: errorMsg, orderId: order.id, paymentIntentId, correlationId },
        '❌ Failed to enqueue refund job to BullMQ'
      );
      throw err;
    }
  }

  /**
   * Enqueue customer order return / refund request.
   * Uses deterministic job ID (`refund_return_${order.id}_${paymentIntentId}`)
   */
  async enqueueReturnRefund(params: EnqueueReturnRefundParams): Promise<EnqueueRefundResult> {
    const {
      order,
      paymentIntentId,
      amount,
      currency,
      reason = 'Customer requested order return / refund',
      correlationId = `ret_refund_${uuidv4().replace(/-/g, '').slice(0, 12)}`,
      options,
    } = params;

    const jobId = `refund_return_${order.id}_${paymentIntentId}`;
    const refundAmount = amount !== undefined ? amount : Math.round(order.total || 0);
    const refundCurrency = (currency || order.currency || 'USD').toUpperCase();

    const payload: OrderReturnRefundJobData = {
      jobType: RefundJobType.ORDER_RETURN,
      orderId: order.id,
      orderNumber: order.orderNumber,
      paymentIntentId,
      stripeChargeId: order.payment?.stripeChargeId,
      amount: refundAmount,
      currency: refundCurrency,
      customerEmail: order.customer?.email,
      reason,
      correlationId,
      enqueuedAt: new Date().toISOString(),
    };

    try {
      const queue = getRefundQueue();

      const existingJob = await queue.getJob(jobId).catch(() => null);
      if (existingJob) {
        const state = await existingJob.getState().catch(() => 'unknown');
        logger.info(
          { jobId, orderId: order.id, paymentIntentId, state },
          'ℹ️ Return refund job already exists in BullMQ queue (idempotent skipped)'
        );
        return { jobId, enqueued: false, alreadyQueued: true };
      }

      const job = await queue.add(
        REFUND_JOB_NAMES.ORDER_RETURN,
        payload,
        {
          jobId,
          ...REFUND_JOB_OPTIONS,
          priority: JobPriority.HIGH,
          ...options,
        }
      );

      logger.info(
        {
          jobId: job.id,
          orderId: order.id,
          orderNumber: order.orderNumber,
          amount: refundAmount,
          currency: refundCurrency,
          paymentIntentId,
          correlationId,
        },
        '📦 Enqueued order return refund job to BullMQ'
      );

      return { jobId: job.id || jobId, enqueued: true };
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      logger.error(
        { err: errorMsg, orderId: order.id, paymentIntentId, correlationId },
        '❌ Failed to enqueue return refund job to BullMQ'
      );
      throw err;
    }
  }

  /**
   * Sets up a repeatable background refund reconciliation schedule.
   * Runs periodically to verify pending refund documents against Stripe.
   */
  async setupRepeatableRefundReconciliation(
    intervalMs: number = 10 * 60 * 1000,
    cutoffMinutes: number = 10
  ): Promise<void> {
    const queue = getRefundQueue();
    const repeatableJobId = 'refund-reconciliation-sweep-repeatable';

    try {
      await queue.add(
        REFUND_JOB_NAMES.RECONCILIATION_SWEEP,
        {
          jobType: RefundJobType.REFUND_RECONCILIATION_SWEEP,
          cutoffMinutes,
          limit: 50,
          initiatedBy: 'bullmq_cron_scheduler',
          correlationId: `sweep_${uuidv4().replace(/-/g, '').slice(0, 12)}`,
          enqueuedAt: new Date().toISOString(),
        } as RefundReconciliationSweepJobData,
        {
          jobId: repeatableJobId,
          ...REFUND_JOB_OPTIONS,
          repeat: {
            every: intervalMs,
          },
        } as any
      );

      logger.info(
        { queue: QUEUE_NAMES.REFUND, intervalMs, cutoffMinutes },
        '⏰ Registered repeatable refund reconciliation schedule with BullMQ'
      );
    } catch (err: unknown) {
      logger.warn(
        { err: (err as Error).message },
        'Could not schedule repeatable refund reconciliation job (may be Redis connection issue)'
      );
    }
  }

  /**
   * Trigger an immediate on-demand refund reconciliation sweep.
   */
  async triggerRefundReconciliation(
    cutoffMinutes: number = 10,
    limit: number = 50
  ): Promise<string> {
    const queue = getRefundQueue();
    const correlationId = `rec_sweep_${uuidv4().replace(/-/g, '').slice(0, 12)}`;
    const jobId = `refund_sweep_immediate_${Date.now()}`;

    const job = await queue.add(
      REFUND_JOB_NAMES.RECONCILIATION_SWEEP,
      {
        jobType: RefundJobType.REFUND_RECONCILIATION_SWEEP,
        cutoffMinutes,
        limit,
        initiatedBy: 'manual_trigger',
        correlationId,
        enqueuedAt: new Date().toISOString(),
      } as RefundReconciliationSweepJobData,
      {
        jobId,
        ...REFUND_JOB_OPTIONS,
        priority: JobPriority.HIGH,
      }
    );

    return job.id || jobId;
  }

  /**
   * Replays a dead letter or failed refund job back into the BullMQ refund queue.
   */
  async enqueueReplayRefund(refund: {
    id: string;
    orderId: string;
    orderNumber?: string;
    paymentIntentId: string;
    stripeChargeId?: string;
    amount: number;
    currency: string;
    customerEmail?: string;
    reason: string;
    idempotencyKey: string;
    jobId?: string;
  }): Promise<EnqueueRefundResult> {
    const queue = getRefundQueue();
    const jobId = refund.jobId || refund.idempotencyKey || `refund_replay_${refund.orderId}_${refund.paymentIntentId}`;

    try {
      const existingJob = await queue.getJob(jobId);
      if (existingJob) {
        const state = await existingJob.getState();
        if (state === 'failed' || state === 'completed') {
          await existingJob.remove();
        }
      }
    } catch {
      // Non-fatal if Redis lookup fails
    }

    const payload: LatePaymentRefundJobData = {
      jobType: RefundJobType.LATE_PAYMENT_EXPIRED_ORDER,
      orderId: refund.orderId,
      orderNumber: refund.orderNumber || refund.orderId,
      paymentIntentId: refund.paymentIntentId,
      stripeChargeId: refund.stripeChargeId,
      amount: refund.amount,
      currency: refund.currency,
      customerEmail: refund.customerEmail,
      reason: refund.reason || 'DLQ replayed refund',
      correlationId: `dlq_replay_${uuidv4().replace(/-/g, '').slice(0, 12)}`,
      enqueuedAt: new Date().toISOString(),
    };

    const job = await queue.add(
      REFUND_JOB_NAMES.LATE_PAYMENT_REFUND,
      payload,
      {
        jobId,
        ...REFUND_JOB_OPTIONS,
        priority: JobPriority.HIGH,
      }
    );

    logger.info(
      {
        jobId: job.id,
        refundId: refund.id,
        orderId: refund.orderId,
      },
      '🔁 Re-enqueued DLQ refund job to BullMQ'
    );

    return { jobId: job.id || jobId, enqueued: true };
  }
}

export const refundProducer = new RefundProducer();

import { JobsOptions } from 'bullmq';
import { getEmailQueue } from '../queues/email.queue.js';
import {
  EmailJobPayload,
  EmailJobType,
  JobPriority,
  CustomTransactionalEmailJobData,
} from '../types/queue.types.js';
import { Order } from '../../../types/index.js';
import { logger } from '../../../config/logger.js';
import { isRedisConnected } from '../../../config/redis.js';

export class EmailProducer {
  /**
   * Helper to submit an email job to BullMQ queue with fallback capability.
   */
  private async addJob(
    name: string,
    payload: EmailJobPayload,
    options?: JobsOptions
  ): Promise<string> {
    
    const jobOptions: JobsOptions = {
      priority: JobPriority.NORMAL,
      ...options,
    };

    try {
      const queue = getEmailQueue();
      const job = await queue.add(name, payload, jobOptions);
      logger.debug(
        { jobId: job.id, jobType: payload.jobType, name },
        ' Enqueued email job to BullMQ'
      );
      return job.id || name;
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      logger.error(
        { err: errorMsg, jobType: payload.jobType, name },
        '❌ Failed to enqueue email job to BullMQ'
      );
      throw err;
    }
  }

  /**
   * Enqueue order payment confirmation receipt email.
   * Deterministic job ID guarantees idempotency across duplicate webhooks.
   */
  async sendOrderReceipt(order: Order, options?: JobsOptions): Promise<string> {
    const attemptCount = order.attempt?.count || 1;
    const jobId = `email_receipt_${order.id}_${attemptCount}`;

    const payload: EmailJobPayload = {
      jobType: EmailJobType.ORDER_RECEIPT,
      order,
      enqueuedAt: new Date().toISOString(),
    };

    return this.addJob('send-order-receipt', payload, {
      jobId,
      priority: JobPriority.HIGH,
      ...options,
    });
  }

  /**
   * Enqueue payment failure alert email.
   */
  async sendPaymentFailureAlert(
    order: Order,
    reason?: string,
    options?: JobsOptions
  ): Promise<string> {
    const attemptCount = order.attempt?.count || 1;
    const jobId = `email_failed_${order.id}_${attemptCount}`;

    const payload: EmailJobPayload = {
      jobType: EmailJobType.PAYMENT_FAILED,
      order,
      reason,
      enqueuedAt: new Date().toISOString(),
    };

    return this.addJob('send-payment-failed', payload, {
      jobId,
      priority: JobPriority.HIGH,
      ...options,
    });
  }

  /**
   * Enqueue refund confirmation email.
   */
  async sendRefundConfirmation(
    order: Order,
    refundAmount?: number,
    reason?: string,
    options?: JobsOptions
  ): Promise<string> {
    const refundSuffix = order.payment?.refundId || Date.now();
    const jobId = `email_refund_${order.id}_${refundSuffix}`;

    const payload: EmailJobPayload = {
      jobType: EmailJobType.REFUND_CONFIRMATION,
      order,
      refundAmount,
      reason,
      enqueuedAt: new Date().toISOString(),
    };

    return this.addJob('send-refund-confirmation', payload, {
      jobId,
      priority: JobPriority.NORMAL,
      ...options,
    });
  }

  /**
   * Enqueue a custom transactional email (e.g. password reset, verification).
   */
  async sendCustomEmail(
    data: Omit<CustomTransactionalEmailJobData, 'jobType'>,
    options?: JobsOptions
  ): Promise<string> {
    const payload: EmailJobPayload = {
      jobType: EmailJobType.CUSTOM_TRANSACTIONAL,
      ...data,
      enqueuedAt: new Date().toISOString(),
    };

    return this.addJob('send-custom-email', payload, options);
  }
}

export const emailProducer = new EmailProducer();

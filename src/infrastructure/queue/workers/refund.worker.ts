import { Worker, Job } from 'bullmq';
import {
  QUEUE_NAMES,
  WORKER_CONFIG,
  REFUND_JOB_OPTIONS,
  calculateExponentialBackoffWithJitter,
} from '../config/queue.config.js';
import { createBullRedisConnection } from '../redis/redis.connection.js';
import { processRefundJob } from '../processors/refund.processor.js';
import { RefundJobPayload, RefundJobResult } from '../types/queue.types.js';
import { logger } from '../../../config/logger.js';
import { deadLetterService } from '../../../services/dead-letter.service.js';

let refundWorkerInstance: Worker<RefundJobPayload, RefundJobResult> | null = null;

/**
 * Initializes and starts the dedicated BullMQ Refund Worker.
 * Consumes jobs from the 'payment-refund' queue.
 */
export function startRefundWorker(concurrency?: number): Worker<RefundJobPayload, RefundJobResult> {
  if (refundWorkerInstance) {
    return refundWorkerInstance;
  }

  // BullMQ Worker MUST have its own dedicated Redis connection
  const workerConnection = createBullRedisConnection('worker:payment-refund');
  const activeConcurrency = concurrency ?? Math.min(WORKER_CONFIG.concurrency, 3); // Capped concurrency for payment safety

  refundWorkerInstance = new Worker<RefundJobPayload, RefundJobResult>(
    QUEUE_NAMES.REFUND,
    processRefundJob,
    {
      connection: workerConnection,
      concurrency: activeConcurrency,
      lockDuration: 45000, // 45s lock duration for external payment gateway safety
      stalledInterval: 30000,
      maxStalledCount: 3,
      settings: {
        backoffStrategy: (attemptsMade: number, type?: string) => {
          if (type === 'exponentialWithJitter') {
            return calculateExponentialBackoffWithJitter(
              attemptsMade,
              REFUND_JOB_OPTIONS.backoff.delay,
              60000,
              0.25
            );
          }
          return Math.round(Math.pow(2, attemptsMade - 1) * REFUND_JOB_OPTIONS.backoff.delay);
        },
      },
    }
  );

  // Lifecycle Event Listeners
  refundWorkerInstance.on('ready', () => {
    logger.info(
      {
        queue: QUEUE_NAMES.REFUND,
        concurrency: activeConcurrency,
      },
      '👷 Refund Worker ready and listening for jobs'
    );
  });

  refundWorkerInstance.on('completed', (job: Job<RefundJobPayload, RefundJobResult>) => {
    logger.info(
      {
        jobId: job.id,
        orderId: job.returnvalue?.orderId,
        refundId: job.returnvalue?.refundId,
        status: job.returnvalue?.status,
        amount: job.returnvalue?.amount,
      },
      '🎉 Refund Worker completed job'
    );
  });

  refundWorkerInstance.on('failed', (job: Job<RefundJobPayload, RefundJobResult> | undefined, err: Error) => {
    logger.error(
      {
        jobId: job?.id,
        orderId: (job?.data as any)?.orderId,
        attemptsMade: job?.attemptsMade,
        err: err.message,
      },
      '❌ Refund Worker job failed'
    );

    if (job) {
      const maxAttempts = job.opts?.attempts || REFUND_JOB_OPTIONS.attempts;
      const isTerminal = (job.attemptsMade || 0) >= maxAttempts || err.name === 'UnrecoverableError';
      if (isTerminal) {
        deadLetterService.recordJobFailure({
          jobId: job.id || `refund_${Date.now()}`,
          queueName: QUEUE_NAMES.REFUND,
          jobType: job.data?.jobType || 'refund',
          jobName: job.name,
          orderId: (job.data as any)?.orderId,
          orderNumber: (job.data as any)?.orderNumber,
          paymentIntentId: (job.data as any)?.paymentIntentId,
          refundId: (job.data as any)?.refundId,
          customerEmail: (job.data as any)?.customerEmail,
          rawPayload: job.data,
          error: err,
          attemptsMade: job.attemptsMade,
          maxAttempts,
        }).catch((e) => {
          logger.warn({ err: e.message }, 'Failed to record refund DLQ entry');
        });
      }
    }
  });

  refundWorkerInstance.on('stalled', (jobId: string) => {
    logger.warn({ queue: QUEUE_NAMES.REFUND, jobId }, '⚠️ Refund Worker detected stalled job');
  });

  refundWorkerInstance.on('error', (err: Error) => {
    logger.error({ queue: QUEUE_NAMES.REFUND, err: err.message }, '💥 Refund Worker connection error');
  });

  return refundWorkerInstance;
}

/**
 * Access the active Refund Worker instance.
 */
export function getRefundWorker(): Worker<RefundJobPayload, RefundJobResult> | null {
  return refundWorkerInstance;
}

/**
 * Cleanly drains and terminates the refund worker instance.
 */
export async function closeRefundWorker(): Promise<void> {
  if (refundWorkerInstance) {
    logger.info({ queue: QUEUE_NAMES.REFUND }, '🛑 Draining and stopping Refund Worker...');
    try {
      await refundWorkerInstance.close();
      logger.info({ queue: QUEUE_NAMES.REFUND }, '✅ Refund Worker stopped cleanly.');
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      logger.error({ queue: QUEUE_NAMES.REFUND, err: errorMsg }, 'Error stopping Refund Worker');
    } finally {
      refundWorkerInstance = null;
    }
  }
}

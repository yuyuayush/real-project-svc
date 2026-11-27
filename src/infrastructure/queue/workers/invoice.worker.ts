import { Worker } from 'bullmq';
import { QUEUE_NAMES, WORKER_CONFIG } from '../config/queue.config.js';
import { createBullRedisConnection } from '../redis/redis.connection.js';
import { processInvoiceJob } from '../processors/invoice.processor.js';
import { InvoiceJobPayload, InvoiceJobResult } from '../types/queue.types.js';
import { logger } from '../../../config/logger.js';
import { deadLetterService } from '../../../services/dead-letter.service.js';

let invoiceWorkerInstance: Worker<InvoiceJobPayload, InvoiceJobResult> | null = null;

/**
 * Initializes and starts the dedicated BullMQ Invoice Worker.
 */
export function startInvoiceWorker(): Worker<InvoiceJobPayload, InvoiceJobResult> {
  if (invoiceWorkerInstance) {
    return invoiceWorkerInstance;
  }

  // BullMQ Worker MUST have its own dedicated Redis connection
  const workerConnection = createBullRedisConnection('worker:invoice');

  invoiceWorkerInstance = new Worker<InvoiceJobPayload, InvoiceJobResult>(
    QUEUE_NAMES.INVOICE,
    processInvoiceJob,
    {
      connection: workerConnection,
      concurrency: WORKER_CONFIG.concurrency,
      lockDuration: WORKER_CONFIG.lockDuration,
      stalledInterval: WORKER_CONFIG.stalledInterval,
      maxStalledCount: WORKER_CONFIG.maxStalledCount,
    }
  );

  // Lifecycle Event Listeners
  invoiceWorkerInstance.on('ready', () => {
    logger.info(
      { queue: QUEUE_NAMES.INVOICE, concurrency: WORKER_CONFIG.concurrency },
      '👷 Invoice Worker ready and listening for jobs'
    );
  });

  invoiceWorkerInstance.on('completed', (job: { id?: string; returnvalue?: InvoiceJobResult }) => {
    logger.info(
      {
        jobId: job.id,
        invoiceId: job.returnvalue?.invoiceId,
        invoiceNumber: job.returnvalue?.invoiceNumber,
        jobType: job.returnvalue?.jobType,
      },
      '🎉 Invoice Worker completed job'
    );
  });

  invoiceWorkerInstance.on('failed', (job: { id?: string; attemptsMade?: number; opts?: { attempts?: number }; data?: any; name?: string } | undefined, err: Error) => {
    logger.error(
      {
        jobId: job?.id,
        attemptsMade: job?.attemptsMade,
        err: err.message,
      },
      '❌ Invoice Worker job failed'
    );

    if (job) {
      const attemptsMade = job.attemptsMade || 0;
      const maxAttempts = job.opts?.attempts || 3;
      const isTerminal = attemptsMade >= maxAttempts || err.name === 'UnrecoverableError';
      if (isTerminal) {
        deadLetterService.recordJobFailure({
          jobId: job.id || `inv_${Date.now()}`,
          queueName: QUEUE_NAMES.INVOICE,
          jobType: job.data?.jobType || 'invoice',
          jobName: job.name || 'invoice',
          orderId: job.data?.order?.id,
          orderNumber: job.data?.order?.orderNumber,
          customerEmail: job.data?.order?.customer?.email,
          rawPayload: job.data,
          error: err,
          attemptsMade,
          maxAttempts,
        }).catch((e) => {
          logger.warn({ err: e.message }, 'Failed to record invoice DLQ entry');
        });
      }
    }
  });

  invoiceWorkerInstance.on('stalled', (jobId: string) => {
    logger.warn({ jobId }, '⚠️ Invoice Worker detected stalled job');
  });

  invoiceWorkerInstance.on('error', (err: Error) => {
    logger.error({ err: err.message }, '💥 Invoice Worker fatal error');
  });

  return invoiceWorkerInstance;
}

/**
 * Get active invoice worker instance.
 */
export function getInvoiceWorker(): Worker<InvoiceJobPayload, InvoiceJobResult> | null {
  return invoiceWorkerInstance;
}

/**
 * Cleanly drains and terminates the invoice worker instance.
 */
export async function closeInvoiceWorker(): Promise<void> {
  if (invoiceWorkerInstance) {
    logger.info('Draining and stopping Invoice Worker...');
    try {
      await invoiceWorkerInstance.close();
      logger.info('Invoice Worker stopped cleanly.');
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      logger.error({ err: errorMsg }, 'Error stopping Invoice Worker');
    } finally {
      invoiceWorkerInstance = null;
    }
  }
}

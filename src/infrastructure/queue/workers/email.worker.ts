import { Worker } from 'bullmq';
import { QUEUE_NAMES, WORKER_CONFIG } from '../config/queue.config.js';
import { createBullRedisConnection } from '../redis/redis.connection.js';
import { processEmailJob } from '../processors/email.processor.js';
import { EmailJobPayload, EmailJobResult } from '../types/queue.types.js';
import { logger } from '../../../config/logger.js';
import { deadLetterService } from '../../../services/dead-letter.service.js';

let emailWorkerInstance: Worker<EmailJobPayload, EmailJobResult> | null = null;

/**
 * Initializes and starts the dedicated BullMQ Email Worker.
 */
export function startEmailWorker(): Worker<EmailJobPayload, EmailJobResult> {
  if (emailWorkerInstance) {
    return emailWorkerInstance;
  }

  // BullMQ Worker MUST have its own dedicated Redis connection
  const workerConnection = createBullRedisConnection('worker:email');

  emailWorkerInstance = new Worker<EmailJobPayload, EmailJobResult>(
    QUEUE_NAMES.EMAIL,
    processEmailJob,
    {
      connection: workerConnection,
      concurrency: WORKER_CONFIG.concurrency,
      lockDuration: WORKER_CONFIG.lockDuration,
      stalledInterval: WORKER_CONFIG.stalledInterval,
      maxStalledCount: WORKER_CONFIG.maxStalledCount,
    }
  );

  // Lifecycle Event Listeners
  emailWorkerInstance.on('ready', () => {
    logger.info(
      { queue: QUEUE_NAMES.EMAIL, concurrency: WORKER_CONFIG.concurrency },
      '👷 Email Worker ready and listening for jobs'
    );
  });

  emailWorkerInstance.on('completed', (job: { id?: string; returnvalue?: EmailJobResult }) => {
    logger.info(
      {
        jobId: job.id,
        recipient: job.returnvalue?.recipient,
        jobType: job.returnvalue?.jobType,
      },
      '🎉 Email Worker completed job'
    );
  });

  emailWorkerInstance.on('failed', (job: { id?: string; attemptsMade?: number; opts?: { attempts?: number } } | undefined, err: Error) => {
    const attemptsMade = job?.attemptsMade || 0;
    const maxAttempts = job?.opts?.attempts || 3;
    const hasRetriesRemaining = attemptsMade < maxAttempts && err.name !== 'UnrecoverableError';

    logger.warn(
      {
        jobId: job?.id,
        err: err.message,
        attemptsMade,
        maxAttempts,
        status: hasRetriesRemaining ? 'Scheduled for retry' : 'Moved to failed set',
      },
      '⚠️ Email Worker job failed'
    );

    if (job && !hasRetriesRemaining) {
      deadLetterService.recordJobFailure({
        jobId: job.id || `email_${Date.now()}`,
        queueName: QUEUE_NAMES.EMAIL,
        jobType: (job as any).data?.jobType || 'email',
        jobName: (job as any).name || 'email',
        orderId: (job as any).data?.order?.id,
        orderNumber: (job as any).data?.order?.orderNumber,
        customerEmail: (job as any).data?.order?.customer?.email || (job as any).data?.to,
        rawPayload: (job as any).data,
        error: err,
        attemptsMade,
        maxAttempts,
      }).catch((e) => {
        logger.warn({ err: e.message }, 'Failed to record email DLQ entry');
      });
    }
  });

  emailWorkerInstance.on('error', (err) => {
    logger.error({ queue: QUEUE_NAMES.EMAIL, err: err.message }, '❌ Email Worker error');
  });

  emailWorkerInstance.on('stalled', (jobId: string) => {
    logger.warn({ queue: QUEUE_NAMES.EMAIL, jobId }, '⏱️ Email Worker detected stalled job; re-queueing');
  });

  return emailWorkerInstance;
}

/**
 * Gracefully close the email worker.
 */
export async function closeEmailWorker(): Promise<void> {
  if (emailWorkerInstance) {
    logger.info({ queue: QUEUE_NAMES.EMAIL }, 'Closing Email Worker...');
    try {
      await emailWorkerInstance.close();
      logger.info({ queue: QUEUE_NAMES.EMAIL }, 'Closed Email Worker.');
    } finally {
      emailWorkerInstance = null;
    }
  }
}

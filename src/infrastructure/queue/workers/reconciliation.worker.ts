import { Worker, Job } from 'bullmq';
import { QUEUE_NAMES, WORKER_CONFIG } from '../config/queue.config.js';
import { createBullRedisConnection } from '../redis/redis.connection.js';
import { processReconciliationJob } from '../processors/reconciliation.processor.js';
import {
  ReconciliationJobData,
  ReconciliationJobResult,
} from '../types/queue.types.js';
import { logger } from '../../../config/logger.js';

let reconciliationWorkerInstance: Worker<ReconciliationJobData, ReconciliationJobResult> | null = null;

/**
 * Initializes and starts the dedicated BullMQ Reconciliation Worker.
 * Listens on the 'inventory-reconciliation' queue.
 *
 * Concurrency is locked to 1 to ensure that multiple reconciliation jobs
 * never run simultaneously across nodes, preventing race conditions.
 */
export function startReconciliationWorker(concurrency: number = 1): Worker<ReconciliationJobData, ReconciliationJobResult> {
  if (reconciliationWorkerInstance) {
    return reconciliationWorkerInstance;
  }

  // BullMQ Worker MUST have its own dedicated Redis connection
  const workerConnection = createBullRedisConnection('worker:inventory-reconciliation');

  reconciliationWorkerInstance = new Worker<ReconciliationJobData, ReconciliationJobResult>(
    QUEUE_NAMES.RECONCILIATION,
    processReconciliationJob,
    {
      connection: workerConnection,
      concurrency,
      lockDuration: 60000, // 60s lock for long reconciliation sweeps
      stalledInterval: 30000,
      maxStalledCount: 2,
    }
  );

  // Lifecycle Event Listeners
  reconciliationWorkerInstance.on('ready', () => {
    logger.info(
      {
        queue: QUEUE_NAMES.RECONCILIATION,
        concurrency,
      },
      '👷 Inventory Reconciliation Worker ready and listening for jobs'
    );
  });

  reconciliationWorkerInstance.on('completed', (job: Job<ReconciliationJobData, ReconciliationJobResult>) => {
    logger.info(
      {
        jobId: job.id,
        jobType: job.data.jobType,
        tracesCount: job.returnvalue?.tracesCount ?? 0,
        durationMs: job.returnvalue?.durationMs ?? 0,
      },
      '🎉 Reconciliation Worker: Job completed successfully'
    );
  });

  reconciliationWorkerInstance.on('failed', (job: Job<ReconciliationJobData, ReconciliationJobResult> | undefined, err: Error) => {
    logger.error(
      {
        jobId: job?.id,
        jobType: job?.data.jobType,
        attempt: job?.attemptsMade,
        err: err.message,
      },
      '💥 Reconciliation Worker: Job execution failed'
    );
  });

  reconciliationWorkerInstance.on('error', (err: Error) => {
    logger.error({ queue: QUEUE_NAMES.RECONCILIATION, err: err.message }, '❌ Reconciliation Worker connection error');
  });

  reconciliationWorkerInstance.on('stalled', (jobId: string) => {
    logger.warn({ queue: QUEUE_NAMES.RECONCILIATION, jobId }, '⚠️ Reconciliation Worker: Job stalled and re-queued');
  });

  return reconciliationWorkerInstance;
}

/**
 * Access the active Reconciliation Worker instance.
 */
export function getReconciliationWorker(): Worker<ReconciliationJobData, ReconciliationJobResult> | null {
  return reconciliationWorkerInstance;
}

/**
 * Gracefully terminates the Reconciliation Worker.
 */
export async function closeReconciliationWorker(): Promise<void> {
  if (reconciliationWorkerInstance) {
    logger.info({ queue: QUEUE_NAMES.RECONCILIATION }, '🛑 Draining and closing Reconciliation Worker...');
    try {
      await reconciliationWorkerInstance.close();
      logger.info({ queue: QUEUE_NAMES.RECONCILIATION }, '✅ Reconciliation Worker closed gracefully.');
    } finally {
      reconciliationWorkerInstance = null;
    }
  }
}

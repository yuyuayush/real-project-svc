import { Queue } from 'bullmq';
import { QUEUE_NAMES, DEFAULT_JOB_OPTIONS, RECONCILIATION_JOB_OPTIONS } from '../config/queue.config.js';
import { createBullRedisConnection } from '../redis/redis.connection.js';
import { ReconciliationJobData, ReconciliationJobResult } from '../types/queue.types.js';
import { logger } from '../../../config/logger.js';

let reconciliationQueueInstance: Queue<ReconciliationJobData, ReconciliationJobResult> | null = null;

/**
 * Get or initialize the Inventory & Payment Reconciliation BullMQ Queue singleton.
 * Queue Name: inventory-reconciliation
 */
export function getReconciliationQueue(): Queue<ReconciliationJobData, ReconciliationJobResult> {
  if (!reconciliationQueueInstance) {
    const queueConnection = createBullRedisConnection('queue:inventory-reconciliation');

    reconciliationQueueInstance = new Queue<ReconciliationJobData, ReconciliationJobResult>(
      QUEUE_NAMES.RECONCILIATION,
      {
        connection: queueConnection,
        defaultJobOptions: {
          ...DEFAULT_JOB_OPTIONS,
          ...RECONCILIATION_JOB_OPTIONS,
        },
      }
    );

    reconciliationQueueInstance.on('error', (err) => {
      logger.error({ queue: QUEUE_NAMES.RECONCILIATION, err: err.message }, '❌ Reconciliation Queue error');
    });

    logger.info({ queueName: QUEUE_NAMES.RECONCILIATION }, '🔄 BullMQ Reconciliation Queue initialized');
  }

  return reconciliationQueueInstance;
}

/**
 * Cleanly close the reconciliation queue instance.
 */
export async function closeReconciliationQueue(): Promise<void> {
  if (reconciliationQueueInstance) {
    try {
      await reconciliationQueueInstance.close();
      logger.info({ queueName: QUEUE_NAMES.RECONCILIATION }, 'Closed Reconciliation Queue.');
    } finally {
      reconciliationQueueInstance = null;
    }
  }
}

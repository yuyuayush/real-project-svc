import { Queue } from 'bullmq';
import { QUEUE_NAMES, REFUND_JOB_OPTIONS } from '../config/queue.config.js';
import { createBullRedisConnection } from '../redis/redis.connection.js';
import { RefundJobPayload, RefundJobResult } from '../types/queue.types.js';
import { logger } from '../../../config/logger.js';

let refundQueueInstance: Queue<RefundJobPayload, RefundJobResult> | null = null;

/**
 * Get or initialize the Refund BullMQ Queue singleton.
 * Dedicated queue for asynchronous, reliable payment refund operations.
 */
export function getRefundQueue(): Queue<RefundJobPayload, RefundJobResult> {
  if (!refundQueueInstance) {
    const queueConnection = createBullRedisConnection('queue:refund');

    const queue = new Queue<RefundJobPayload, RefundJobResult>(QUEUE_NAMES.REFUND, {
      connection: queueConnection,
      defaultJobOptions: REFUND_JOB_OPTIONS as any,
    });

    queue.on('error', (err) => {
      logger.error({ queue: QUEUE_NAMES.REFUND, err: err.message }, '❌ Refund Queue error');
    });

    refundQueueInstance = queue;
    logger.info({ queueName: QUEUE_NAMES.REFUND }, '💳 BullMQ Refund Queue initialized');
  }

  return refundQueueInstance!;
}

/**
 * Cleanly close the Refund queue instance.
 */
export async function closeRefundQueue(): Promise<void> {
  if (refundQueueInstance) {
    try {
      await refundQueueInstance.close();
      logger.info({ queueName: QUEUE_NAMES.REFUND }, 'Closed Refund Queue.');
    } finally {
      refundQueueInstance = null;
    }
  }
}

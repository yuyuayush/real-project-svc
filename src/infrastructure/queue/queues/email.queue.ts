import { Queue } from 'bullmq';
import { QUEUE_NAMES, DEFAULT_JOB_OPTIONS } from '../config/queue.config.js';
import { createBullRedisConnection } from '../redis/redis.connection.js';
import { EmailJobPayload, EmailJobResult } from '../types/queue.types.js';
import { logger } from '../../../config/logger.js';

let emailQueueInstance: Queue<EmailJobPayload, EmailJobResult> | null = null;

/**
 * Get or initialize the Email BullMQ Queue singleton.
 */
export function getEmailQueue(): Queue<EmailJobPayload, EmailJobResult> {

  if (!emailQueueInstance) {
    const queueConnection = createBullRedisConnection('queue:email');

    emailQueueInstance = new Queue<EmailJobPayload, EmailJobResult>(QUEUE_NAMES.EMAIL, {
      connection: queueConnection,
      defaultJobOptions: DEFAULT_JOB_OPTIONS,
    });

    emailQueueInstance.on('error', (err) => {
      logger.error({ queue: QUEUE_NAMES.EMAIL, err: err.message }, '❌ Email Queue error');
    });

    logger.info({ queueName: QUEUE_NAMES.EMAIL }, '📬 BullMQ Email Queue initialized');
  }

  return emailQueueInstance;
}

/**
 * Cleanly close the email queue instance.
 */
export async function closeEmailQueue(): Promise<void> {
  if (emailQueueInstance) {
    try {
      await emailQueueInstance.close();
      logger.info({ queueName: QUEUE_NAMES.EMAIL }, 'Closed Email Queue.');
    } finally {
      emailQueueInstance = null;
    }
  }
}

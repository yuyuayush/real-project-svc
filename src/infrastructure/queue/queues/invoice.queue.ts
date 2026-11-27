import { Queue } from 'bullmq';
import { QUEUE_NAMES, DEFAULT_JOB_OPTIONS } from '../config/queue.config.js';
import { createBullRedisConnection } from '../redis/redis.connection.js';
import { InvoiceJobPayload, InvoiceJobResult } from '../types/queue.types.js';
import { logger } from '../../../config/logger.js';

let invoiceQueueInstance: Queue<InvoiceJobPayload, InvoiceJobResult> | null = null;

/**
 * Get or initialize the Invoice BullMQ Queue singleton.
 */
export function getInvoiceQueue(): Queue<InvoiceJobPayload, InvoiceJobResult> {
  if (!invoiceQueueInstance) {
    const queueConnection = createBullRedisConnection('queue:invoice');

    invoiceQueueInstance = new Queue<InvoiceJobPayload, InvoiceJobResult>(QUEUE_NAMES.INVOICE, {
      connection: queueConnection,
      defaultJobOptions: DEFAULT_JOB_OPTIONS,
    });

    invoiceQueueInstance.on('error', (err) => {
      logger.error({ queue: QUEUE_NAMES.INVOICE, err: err.message }, '❌ Invoice Queue error');
    });

    logger.info({ queueName: QUEUE_NAMES.INVOICE }, '📄 BullMQ Invoice Queue initialized');
  }

  return invoiceQueueInstance;
}

/**
 * Cleanly close the invoice queue instance.
 */
export async function closeInvoiceQueue(): Promise<void> {
  if (invoiceQueueInstance) {
    try {
      await invoiceQueueInstance.close();
      logger.info({ queueName: QUEUE_NAMES.INVOICE }, 'Closed Invoice Queue.');
    } finally {
      invoiceQueueInstance = null;
    }
  }
}

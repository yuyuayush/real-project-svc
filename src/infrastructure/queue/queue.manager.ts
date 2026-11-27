import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { getEmailQueue, closeEmailQueue } from './queues/email.queue.js';
import { getInvoiceQueue, closeInvoiceQueue } from './queues/invoice.queue.js';
import {
  getReservationExpirationQueue,
  closeReservationExpirationQueue,
} from './queues/reservation-expiration.queue.js';
import {
  getReconciliationQueue,
  closeReconciliationQueue,
} from './queues/reconciliation.queue.js';
import { getRefundQueue, closeRefundQueue } from './queues/refund.queue.js';
import { startEmailWorker, closeEmailWorker } from './workers/email.worker.js';
import { startInvoiceWorker, closeInvoiceWorker } from './workers/invoice.worker.js';
import {
  startReservationExpirationWorker,
  closeReservationExpirationWorker,
} from './workers/reservation-expiration.worker.js';
import {
  startReconciliationWorker,
  closeReconciliationWorker,
} from './workers/reconciliation.worker.js';
import { startRefundWorker, closeRefundWorker } from './workers/refund.worker.js';
import { reservationExpirationProducer } from './producers/reservation-expiration.producer.js';
import { reconciliationProducer } from './producers/reconciliation.producer.js';
import { refundProducer } from './producers/refund.producer.js';
import { reservationExpirationSweeper } from '../../schedulers/reservation-expiration.sweeper.js';

import {
  initEmailQueueEvents,
  closeEmailQueueEvents,
  getEmailQueueHealth,
  initInvoiceQueueEvents,
  closeInvoiceQueueEvents,
  getInvoiceQueueHealth,
  initReservationExpirationQueueEvents,
  closeReservationExpirationQueueEvents,
  getReservationExpirationQueueHealth,
  initReconciliationQueueEvents,
  closeReconciliationQueueEvents,
  getReconciliationQueueHealth,
  initRefundQueueEvents,
  closeRefundQueueEvents,
  getRefundQueueHealth,
} from './events/queue.events.js';

import { closeAllBullConnections } from './redis/redis.connection.js';
import { QueueHealthStats } from './types/queue.types.js';

let isQueueSystemInitialized = false;

export interface StartQueueSystemOptions {
  runWorkers?: boolean;
}

/**
 * Initializes BullMQ infrastructure (Queues, Event Listeners, and Workers if enabled).
 */
export async function startQueueSystem(options: StartQueueSystemOptions = {}): Promise<void> {
  if (isQueueSystemInitialized) {
    logger.debug('Queue system already initialized.');
    return;
  }

  logger.info('🚀 Initializing BullMQ Background Job Architecture...');

  // 1. Ensure Queue instances are created
  getEmailQueue();
  getInvoiceQueue();
  getReservationExpirationQueue();
  getReconciliationQueue();
  getRefundQueue();

  // 2. Initialize cross-instance event monitors
  initEmailQueueEvents();
  initInvoiceQueueEvents();
  initReservationExpirationQueueEvents();
  initReconciliationQueueEvents();
  initRefundQueueEvents();

  // 3. Start workers if requested or configured for in-process execution
  const shouldRunWorkers =
    options.runWorkers ?? (env.RUN_WORKERS_IN_PROCESS && env.NODE_ENV !== 'test');

  if (shouldRunWorkers) {
    startEmailWorker();
    startInvoiceWorker();
    startReservationExpirationWorker();
    startReconciliationWorker();
    startRefundWorker();

    // Start reservation expiration background sweeper
    reservationExpirationSweeper.start(30000);

    // Register repeatable schedules
    await reservationExpirationProducer.setupRepeatableSweep().catch(() => {});
    await reconciliationProducer.setupRepeatableReconciliation().catch(() => {});
    await refundProducer.setupRepeatableRefundReconciliation().catch(() => {});

    // Catch-up on startup for any payments/expired reservations that occurred while backend was down
    reservationExpirationSweeper.runSweep().catch(() => {});
    await reconciliationProducer.triggerReconciliation(0, 'startup_catchup').catch(() => {});

    logger.info('🎉 In-process BullMQ Workers (Email, Invoice, Reservation Expiry, Reconciliation & Refund) and startup catchup active.');
  } else {
    logger.info('ℹ️ Running in API-only mode (workers delegated to standalone worker process).');
  }

  isQueueSystemInitialized = true;
}

/**
 * Gracefully shuts down workers, queues, and dedicated Redis connections.
 */
export async function stopQueueSystem(): Promise<void> {
  if (!isQueueSystemInitialized) {
    return;
  }

  logger.info('🛑 Initiating graceful BullMQ shutdown sequence...');

  // Stop background sweeper
  reservationExpirationSweeper.stop();

  // 1. Close workers first to stop picking up new jobs and allow active jobs to finish
  try {
    await closeEmailWorker();
    await closeInvoiceWorker();
    await closeReservationExpirationWorker();
    await closeReconciliationWorker();
    await closeRefundWorker();
  } catch (err: unknown) {
    logger.error({ err }, 'Error closing background workers');
  }

  // 2. Close event listeners
  try {
    await closeEmailQueueEvents();
    await closeInvoiceQueueEvents();
    await closeReservationExpirationQueueEvents();
    await closeReconciliationQueueEvents();
    await closeRefundQueueEvents();
  } catch (err: unknown) {
    logger.error({ err }, 'Error closing queue events');
  }

  // 3. Close queues
  try {
    await closeEmailQueue();
    await closeInvoiceQueue();
    await closeReservationExpirationQueue();
    await closeReconciliationQueue();
    await closeRefundQueue();
  } catch (err: unknown) {
    logger.error({ err }, 'Error closing queues');
  }

  // 4. Close any lingering dedicated BullMQ Redis connections
  try {
    await closeAllBullConnections();
  } catch (err: unknown) {
    logger.error({ err }, 'Error closing BullMQ connections');
  }

  isQueueSystemInitialized = false;
  logger.info('✅ BullMQ Queue system shutdown complete.');
}

/**
 * Get health metrics across all queues.
 */
export async function getQueueSystemHealth(): Promise<QueueHealthStats[]> {
  const stats: QueueHealthStats[] = [];
  try {
    const [emailStats, invoiceStats, reservationStats, reconciliationStats, refundStats] = await Promise.all([
      getEmailQueueHealth(),
      getInvoiceQueueHealth(),
      getReservationExpirationQueueHealth(),
      getReconciliationQueueHealth(),
      getRefundQueueHealth(),
    ]);
    stats.push(emailStats, invoiceStats, reservationStats, reconciliationStats, refundStats);
  } catch (err: unknown) {
    logger.warn({ err }, 'Failed to fetch queue health statistics');
  }
  return stats;
}

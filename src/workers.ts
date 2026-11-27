import os from 'os';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { connectDatabase, disconnectDatabase } from './config/database.js';
import { connectRedis, disconnectRedis } from './config/redis.js';
import { startEmailWorker, closeEmailWorker } from './infrastructure/queue/workers/email.worker.js';
import { startInvoiceWorker, closeInvoiceWorker } from './infrastructure/queue/workers/invoice.worker.js';
import {
  startReservationExpirationWorker,
  closeReservationExpirationWorker,
} from './infrastructure/queue/workers/reservation-expiration.worker.js';
import {
  startReconciliationWorker,
  closeReconciliationWorker,
} from './infrastructure/queue/workers/reconciliation.worker.js';
import { startRefundWorker, closeRefundWorker } from './infrastructure/queue/workers/refund.worker.js';
import { reconciliationProducer } from './infrastructure/queue/producers/reconciliation.producer.js';
import { reservationExpirationProducer } from './infrastructure/queue/producers/reservation-expiration.producer.js';
import { refundProducer } from './infrastructure/queue/producers/refund.producer.js';
import { reservationExpirationSweeper } from './schedulers/reservation-expiration.sweeper.js';
import { closeAllBullConnections } from './infrastructure/queue/redis/redis.connection.js';

let isShuttingDown = false;

async function startWorkerProcess() {
  logger.info('\n======================================================');
  logger.info(' [BULLMQ WORKER PROCESS STARTING]');
  logger.info(` Host: ${os.hostname()} (PID: ${process.pid})`);
  logger.info(` Environment: ${env.NODE_ENV}`);
  logger.info(` Concurrency: ${env.QUEUE_CONCURRENCY}`);
  logger.info('======================================================\n');

  // 1. Connect to MongoDB (needed for resolving orders/customers)
  await connectDatabase();

  // 2. Connect to Redis
  await connectRedis();

  // 3. Start BullMQ workers
  startEmailWorker();
  startInvoiceWorker();
  startReservationExpirationWorker();
  startReconciliationWorker();
  startRefundWorker();

  // 4. Register repeatable cron schedules with BullMQ
  await reservationExpirationProducer.setupRepeatableSweep().catch(() => {});
  await reconciliationProducer.setupRepeatableReconciliation().catch(() => {});
  await refundProducer.setupRepeatableRefundReconciliation().catch(() => {});

  // 5. Start reservation expiration sweeper (in-memory interval fallback)
  reservationExpirationSweeper.start(30000);

  // 6. Catch-up on startup for any events or payments missed while workers were down
  reservationExpirationSweeper.runSweep().catch(() => {});
  await reconciliationProducer.triggerReconciliation(0, 'worker_startup_catchup').catch(() => {});

  logger.info('🚀 BullMQ Worker Process is active and processing jobs (Email, Invoice, Reservation Expiry, Reconciliation).');
}

async function shutdownWorkerProcess(signal: string) {
  if (isShuttingDown) return;
  isShuttingDown = true;

  logger.info({ signal, pid: process.pid }, '🛑 Shutting down BullMQ Worker process...');

  const forceTimeout = setTimeout(() => {
    logger.error(' Force terminating worker process after timeout exceeded');
    process.exit(1);
  }, 15000);

  try {
    // 0. Stop background recovery sweeper
    reservationExpirationSweeper.stop();

    // 1. Close workers (finish active jobs)
    await Promise.allSettled([
      closeEmailWorker(),
      closeInvoiceWorker(),
      closeReservationExpirationWorker(),
      closeReconciliationWorker(),
      closeRefundWorker(),
    ]);

    // 2. Close BullMQ dedicated connections
    await closeAllBullConnections();

    // 3. Disconnect generic Redis client
    await disconnectRedis();

    // 4. Disconnect MongoDB
    await disconnectDatabase();

    clearTimeout(forceTimeout);
    logger.info('✅ BullMQ Worker process terminated cleanly.');
    process.exit(0);
  } catch (err: unknown) {
    logger.error({ err }, 'Error during worker process shutdown');
    process.exit(1);
  }
}

process.on('SIGTERM', () => shutdownWorkerProcess('SIGTERM'));
process.on('SIGINT', () => shutdownWorkerProcess('SIGINT'));

process.on('uncaughtException', (err) => {
  logger.fatal({ err: err.message, stack: err.stack }, 'Uncaught exception in worker process');
  shutdownWorkerProcess('uncaughtException');
});

process.on('unhandledRejection', (reason) => {
  logger.fatal({ reason }, 'Unhandled rejection in worker process');
  shutdownWorkerProcess('unhandledRejection');
});

startWorkerProcess().catch((err) => {
  logger.fatal({ err }, 'Failed to start BullMQ worker process');
  process.exit(1);
});

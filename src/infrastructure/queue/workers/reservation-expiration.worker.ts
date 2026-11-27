import { Worker, Job } from 'bullmq';
import { QUEUE_NAMES, WORKER_CONFIG } from '../config/queue.config.js';
import { createBullRedisConnection } from '../redis/redis.connection.js';
import { processReservationExpirationJob } from '../processors/reservation-expiration.processor.js';
import {
  ReservationExpirationJobData,
  ReservationJobResult,
} from '../types/queue.types.js';
import { logger } from '../../../config/logger.js';

let reservationWorkerInstance: Worker<ReservationExpirationJobData, ReservationJobResult> | null = null;

/**
 * Initializes and starts the dedicated BullMQ Reservation Expiration Worker.
 * Listens on the 'inventory-reservation-expiry' queue.
 */
export function startReservationExpirationWorker(): Worker<ReservationExpirationJobData, ReservationJobResult> {
  if (reservationWorkerInstance) {
    return reservationWorkerInstance;
  }

  // BullMQ Worker MUST have its own dedicated Redis connection
  const workerConnection = createBullRedisConnection('worker:inventory-reservation-expiry');

  reservationWorkerInstance = new Worker<ReservationExpirationJobData, ReservationJobResult>(
    QUEUE_NAMES.RESERVATION_EXPIRATION,
    processReservationExpirationJob,
    {
      connection: workerConnection,
      concurrency: WORKER_CONFIG.concurrency || 5,
      lockDuration: WORKER_CONFIG.lockDuration || 30000,
      stalledInterval: WORKER_CONFIG.stalledInterval || 30000,
      maxStalledCount: WORKER_CONFIG.maxStalledCount || 3,
    }
  );

  // Lifecycle Event Listeners
  reservationWorkerInstance.on('ready', () => {
    logger.info(
      {
        queue: QUEUE_NAMES.RESERVATION_EXPIRATION,
        concurrency: WORKER_CONFIG.concurrency || 5,
      },
      '👷 Reservation Expiration Worker ready and listening for jobs'
    );
  });

  reservationWorkerInstance.on('completed', (job: Job<ReservationExpirationJobData, ReservationJobResult>) => {
    logger.info(
      {
        jobId: job.id,
        jobType: job.data.jobType,
        reservationId: job.data.reservationId,
        orderId: job.data.orderId,
        processedCount: job.returnvalue?.processedCount,
      },
      '🎉 Reservation Expiration Worker completed job'
    );
  });

  reservationWorkerInstance.on(
    'failed',
    (job: Job<ReservationExpirationJobData, ReservationJobResult> | undefined, err: Error) => {
      const attemptsMade = job?.attemptsMade || 0;
      const maxAttempts = job?.opts?.attempts || 5;
      const hasRetriesRemaining = attemptsMade < maxAttempts;

      logger.warn(
        {
          jobId: job?.id,
          reservationId: job?.data.reservationId,
          orderId: job?.data.orderId,
          err: err.message,
          attemptsMade,
          maxAttempts,
          status: hasRetriesRemaining ? 'Scheduled for retry' : 'Moved to failed set',
        },
        '⚠️ Reservation Expiration Worker job failed'
      );
    }
  );

  reservationWorkerInstance.on('error', (err: Error) => {
    logger.error(
      { queue: QUEUE_NAMES.RESERVATION_EXPIRATION, err: err.message },
      '❌ Reservation Expiration Worker error'
    );
  });

  reservationWorkerInstance.on('stalled', (jobId: string) => {
    logger.warn(
      { queue: QUEUE_NAMES.RESERVATION_EXPIRATION, jobId },
      '⚠️ Reservation Expiration job stalled (worker may have crashed); re-queueing'
    );
  });

  return reservationWorkerInstance;
}

/**
 * Access currently active reservation worker instance.
 */
export function getReservationExpirationWorker(): Worker<ReservationExpirationJobData, ReservationJobResult> | null {
  return reservationWorkerInstance;
}

/**
 * Gracefully close the reservation expiration worker.
 */
export async function closeReservationExpirationWorker(): Promise<void> {
  if (reservationWorkerInstance) {
    try {
      logger.info(
        { queue: QUEUE_NAMES.RESERVATION_EXPIRATION },
        'Closing Reservation Expiration Worker...'
      );
      await reservationWorkerInstance.close();
      logger.info(
        { queue: QUEUE_NAMES.RESERVATION_EXPIRATION },
        'Reservation Expiration Worker closed cleanly.'
      );
    } finally {
      reservationWorkerInstance = null;
    }
  }
}

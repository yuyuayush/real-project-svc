import { Queue } from 'bullmq';
import { QUEUE_NAMES, DEFAULT_JOB_OPTIONS, RESERVATION_EXPIRY_JOB_OPTIONS } from '../config/queue.config.js';
import { createBullRedisConnection } from '../redis/redis.connection.js';
import { ReservationExpirationJobData, ReservationJobResult } from '../types/queue.types.js';
import { logger } from '../../../config/logger.js';

let reservationExpirationQueueInstance: Queue<ReservationExpirationJobData, ReservationJobResult> | null = null;

/**
 * Get or initialize the Reservation Expiration BullMQ Queue singleton.
 * Queue Name: inventory-reservation-expiry
 */
export function getReservationExpirationQueue(): Queue<ReservationExpirationJobData, ReservationJobResult> {
  if (!reservationExpirationQueueInstance) {
    const queueConnection = createBullRedisConnection('queue:inventory-reservation-expiry');

    reservationExpirationQueueInstance = new Queue<ReservationExpirationJobData, ReservationJobResult>(
      QUEUE_NAMES.RESERVATION_EXPIRATION,
      {
        connection: queueConnection,
        defaultJobOptions: {
          ...DEFAULT_JOB_OPTIONS,
          ...RESERVATION_EXPIRY_JOB_OPTIONS,
        },
      }
    );

    reservationExpirationQueueInstance.on('error', (err) => {
      logger.error({ queue: QUEUE_NAMES.RESERVATION_EXPIRATION, err: err.message }, '❌ Reservation Expiration Queue error');
    });

    logger.info({ queueName: QUEUE_NAMES.RESERVATION_EXPIRATION }, '⏰ BullMQ Reservation Expiration Queue initialized');
  }

  return reservationExpirationQueueInstance;
}

/**
 * Cleanly close the reservation expiration queue instance.
 */
export async function closeReservationExpirationQueue(): Promise<void> {
  if (reservationExpirationQueueInstance) {
    try {
      await reservationExpirationQueueInstance.close();
      logger.info({ queueName: QUEUE_NAMES.RESERVATION_EXPIRATION }, 'Closed Reservation Expiration Queue.');
    } finally {
      reservationExpirationQueueInstance = null;
    }
  }
}

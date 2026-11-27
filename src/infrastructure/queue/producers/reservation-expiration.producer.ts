import { JobsOptions } from 'bullmq';
import { getReservationExpirationQueue } from '../queues/reservation-expiration.queue.js';
import {
  ReservationExpirationJobData,
  ReservationJobResult,
  ReservationJobType,
  JobPriority,
} from '../types/queue.types.js';
import { RESERVATION_EXPIRY_JOB_OPTIONS } from '../config/queue.config.js';
import { logger } from '../../../config/logger.js';

/**
 * Enterprise BullMQ Producer for Inventory Reservation Expiration.
 *
 * Responsibilities:
 * 1. Schedules precise delayed expiration jobs when inventory is reserved.
 * 2. Provides deterministic job IDs (reservation-expiry-{reservationId}) to prevent duplicates.
 * 3. Enqueues immediate expiration jobs discovered during sweeps or reconciliation.
 * 4. Cancels delayed jobs if reservation is committed (paid) before timeout.
 * 5. Configures repeatable safety sweeps for background recovery.
 */
export class ReservationExpirationProducer {
  /**
   * Helper to add a reservation job to BullMQ queue.
   */
  private async addJob(
    jobName: string,
    payload: ReservationExpirationJobData,
    options?: JobsOptions
  ): Promise<string> {
    const queue = getReservationExpirationQueue();
    const jobOptions: JobsOptions = {
      ...RESERVATION_EXPIRY_JOB_OPTIONS,
      ...options,
    };

    const job = await queue.add(jobName, payload, jobOptions);
    logger.debug(
      { jobId: job.id, jobType: payload.jobType, reservationId: payload.reservationId },
      '📥 Enqueued reservation expiration job to BullMQ'
    );
    return job.id || jobName;
  }

  /**
   * Schedule precise delayed expiration job for a specific reservation using actual expiration timestamp.
   *
   * @param reservationId Unique reservation identifier
   * @param orderId Associated order ID
   * @param expiresAtOrDelayMs Date of expiration or delay in milliseconds
   */
  async scheduleExpiration(
    reservationId: string,
    orderId: string,
    expiresAtOrDelayMs: Date | number,
    options?: JobsOptions
  ): Promise<string | null> {
    try {
      const jobId = `reservation-expiry-${reservationId}`;

      const delayMs =
        typeof expiresAtOrDelayMs === 'number'
          ? Math.max(0, expiresAtOrDelayMs)
          : Math.max(0, new Date(expiresAtOrDelayMs).getTime() - Date.now());

      const payload: ReservationExpirationJobData = {
        jobType: ReservationJobType.EXPIRE_RESERVATION,
        reservationId,
        orderId,
        enqueuedAt: new Date(),
      };

      const enqueuedJobId = await this.addJob(ReservationJobType.EXPIRE_RESERVATION, payload, {
        jobId,
        delay: delayMs,
        priority: JobPriority.HIGH,
        ...options,
      });

      logger.info(
        {
          reservationId,
          orderId,
          jobId,
          delayMs,
          delaySeconds: Math.round(delayMs / 1000),
        },
        '⏰ Reservation expiry job scheduled in BullMQ delayed queue'
      );

      return enqueuedJobId;
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      logger.warn(
        { err: errorMsg, reservationId, orderId },
        'Non-blocking warning scheduling delayed reservation expiration job (background sweeper will handle expiration)'
      );
      return null;
    }
  }

  /**
   * Immediately enqueues an expired reservation discovered by the sweeper/recovery process.
   * Deterministic jobId prevents duplicate active/waiting jobs.
   */
  async enqueueExpiredReservation(reservationId: string, orderId?: string): Promise<boolean> {
    try {
      const jobId = `reservation-expiry-${reservationId}`;

      const payload: ReservationExpirationJobData = {
        jobType: ReservationJobType.EXPIRE_RESERVATION,
        reservationId,
        orderId,
        enqueuedAt: new Date(),
      };

      await this.addJob(ReservationJobType.EXPIRE_RESERVATION, payload, {
        jobId,
        delay: 0,
        priority: JobPriority.CRITICAL,
      });

      logger.info(
        { reservationId, orderId, jobId },
        '⚡ Enqueued immediate expired reservation job into BullMQ'
      );
      return true;
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      logger.warn(
        { err: errorMsg, reservationId },
        'Failed to enqueue expired reservation into BullMQ queue'
      );
      return false;
    }
  }

  /**
   * Cancels a scheduled expiration job if customer completes payment before timeout.
   * Prevents waking up the worker unnecessarily.
   */
  async cancelScheduledExpiration(reservationId: string): Promise<boolean> {
    try {
      const queue = getReservationExpirationQueue();
      const jobId = `reservation-expiry-${reservationId}`;
      const job = await queue.getJob(jobId);

      if (job) {
        const state = await job.getState();
        if (state === 'delayed' || state === 'waiting') {
          await job.remove();
          logger.info({ reservationId, jobId, state }, '🛑 Cancelled pending reservation expiration job (payment succeeded)');
          return true;
        }
      }
      return false;
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      logger.warn({ err: errorMsg, reservationId }, 'Could not remove reservation expiration job (may have already run)');
      return false;
    }
  }

  /**
   * Set up recurring safety sweep job to catch all expired ACTIVE reservations
   * even if individual delayed jobs were delayed or workers were restarting.
   */
  async setupRepeatableSweep(intervalMs: number = 30000): Promise<void> {
    try {
      const queue = getReservationExpirationQueue();
      const repeatableJobId = 'sweep-expired-reservations-repeatable';

      await queue.add(
        ReservationJobType.SWEEP_EXPIRED_RESERVATIONS,
        {
          jobType: ReservationJobType.SWEEP_EXPIRED_RESERVATIONS,
          enqueuedAt: new Date(),
        },
        {
          jobId: repeatableJobId,
          repeat: {
            every: intervalMs,
          },
          removeOnComplete: true,
          removeOnFail: false,
        } as any
      );

      logger.info({ intervalMs }, '🔄 BullMQ recurring safety sweep job scheduled');
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      logger.warn({ err: errorMsg }, 'Non-blocking warning scheduling repeatable reservation sweep');
    }
  }
}

export const reservationExpirationProducer = new ReservationExpirationProducer();

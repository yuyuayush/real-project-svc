import { Job } from 'bullmq';
import {
  ReservationExpirationJobData,
  ReservationJobResult,
  ReservationJobType,
} from '../types/queue.types.js';
import { InventoryReservationStatus } from '../../../types/inventory.types.js';
import { reservationService } from '../../../modules/reservations/reservation.service.js';
import { reservationExpirationSweeper } from '../../../schedulers/reservation-expiration.sweeper.js';
import { logger } from '../../../config/logger.js';

/**
 * BullMQ Job Processor for Inventory Reservation Expiration Queue (inventory-reservation-expiry).
 *
 * Implements strict 8-step safety verification:
 * 1. Extract target reservation ID or order ID from job payload.
 * 2. Load latest reservation record from MongoDB.
 * 3. Verify reservation document exists.
 * 4. Check current status: terminal states (COMMITTED, EXPIRED, RELEASED) are skipped safely.
 * 5. Verify actual expiration timestamp against current server time.
 * 6. Payment Race Condition Check: check if payment succeeded while job was waiting. If paid, commit reservation!
 * 7. Delegate state transition and inventory release to ReservationService.
 * 8. Return structured execution results for logging and telemetry.
 */
export async function processReservationExpirationJob(
  job: Job<ReservationExpirationJobData, ReservationJobResult>
): Promise<ReservationJobResult> {
  const startTime = Date.now();
  const { jobType, reservationId, orderId } = job.data;
  const operationId = `op_expire_${job.id || Date.now()}`;
  const targetId = reservationId || orderId;

  logger.info(
    { operationId, jobId: job.id, jobType, reservationId, orderId, attempt: job.attemptsMade + 1 },
    '👷 Processing reservation expiration job'
  );

  // ---------------------------------------------------------------------------
  // Subcase A: Sweep Expired Reservations (Safety sweeper job)
  // ---------------------------------------------------------------------------
  if (jobType === ReservationJobType.SWEEP_EXPIRED_RESERVATIONS) {
    try {
      const sweepResult = await reservationExpirationSweeper.runSweep(50);
      const durationMs = Date.now() - startTime;

      logger.info(
        { operationId, jobId: job.id, enqueuedCount: sweepResult.enqueuedCount, durationMs },
        '🧹 Reservation safety sweep job completed'
      );

      return {
        success: true,
        processedCount: sweepResult.enqueuedCount,
        expiredReservations: [],
        jobType,
        completedAt: new Date(),
      };
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);
      logger.error({ operationId, jobId: job.id, err: errorMsg }, '❌ Reservation sweep job encountered error');
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // Subcase B: Specific Reservation Expiration (Delayed job)
  // ---------------------------------------------------------------------------
  if (jobType === ReservationJobType.EXPIRE_RESERVATION) {
    if (!targetId) {
      logger.warn(
        { operationId, jobId: job.id, durationMs: Date.now() - startTime },
        '⚠️ Reservation expiration job missing targetId. Safely completing.'
      );
      return {
        success: true,
        processedCount: 0,
        expiredReservations: [],
        jobType,
        completedAt: new Date(),
      };
    }

    // 1. Load reservation from MongoDB
    const reservation =
      (await reservationService.findByReservationId(targetId)) ||
      (await reservationService.findByOrderId(targetId));

    // 2. Verify reservation exists
    if (!reservation) {
      logger.warn(
        { operationId, jobId: job.id, targetId, durationMs: Date.now() - startTime },
        '⚠️ Reservation not found for expiration job. Safely completing.'
      );
      return {
        success: true,
        processedCount: 0,
        expiredReservations: [],
        jobType,
        completedAt: new Date(),
        error: 'Reservation not found',
      };
    }

    // 3. Check current reservation status: already finalized
    if (reservation.status === InventoryReservationStatus.COMMITTED) {
      logger.info(
        {
          operationId,
          jobId: job.id,
          reservationId: reservation.id,
          orderId: reservation.orderId,
          status: reservation.status,
          durationMs: Date.now() - startTime,
        },
        'ℹ️ Reservation already committed (paid). No action required.'
      );
      return {
        success: true,
        processedCount: 0,
        expiredReservations: [],
        jobType,
        completedAt: new Date(),
      };
    }

    if (reservation.status === InventoryReservationStatus.EXPIRED) {
      logger.info(
        {
          operationId,
          jobId: job.id,
          reservationId: reservation.id,
          orderId: reservation.orderId,
          status: reservation.status,
          durationMs: Date.now() - startTime,
        },
        'ℹ️ Reservation already expired. No action required.'
      );
      return {
        success: true,
        processedCount: 0,
        expiredReservations: [],
        jobType,
        completedAt: new Date(),
      };
    }

    if (
      reservation.status === InventoryReservationStatus.RELEASED ||
      reservation.status === InventoryReservationStatus.CANCELLED
    ) {
      logger.info(
        {
          operationId,
          jobId: job.id,
          reservationId: reservation.id,
          orderId: reservation.orderId,
          status: reservation.status,
          durationMs: Date.now() - startTime,
        },
        'ℹ️ Reservation already released/cancelled. No action required.'
      );
      return {
        success: true,
        processedCount: 0,
        expiredReservations: [],
        jobType,
        completedAt: new Date(),
      };
    }

    // 4. Verify actual expiration timestamp
    const now = Date.now();
    const expiresAtMs = new Date(reservation.expiresAt).getTime();
    if (expiresAtMs > now) {
      const remainingSeconds = Math.round((expiresAtMs - now) / 1000);
      logger.warn(
        {
          operationId,
          jobId: job.id,
          reservationId: reservation.id,
          orderId: reservation.orderId,
          expiresAt: reservation.expiresAt,
          remainingSeconds,
          durationMs: Date.now() - startTime,
        },
        '⚠️ Reservation not yet expired. Safely ignoring.'
      );
      return {
        success: true,
        processedCount: 0,
        expiredReservations: [],
        jobType,
        completedAt: new Date(),
        error: 'Reservation not yet expired',
      };
    }

    // 5. Payment Race Condition Check: verify whether payment succeeded
    const isPaymentConfirmed = await reservationService.checkOrderPaymentConfirmed(
      reservation.orderId,
      reservation.paymentIntentId
    );

    if (isPaymentConfirmed) {
      logger.info(
        {
          operationId,
          jobId: job.id,
          reservationId: reservation.id,
          orderId: reservation.orderId,
          durationMs: Date.now() - startTime,
        },
        '💳 Payment confirmed for reservation during expiration check. Committing instead of expiring!'
      );
      const commitRes = await reservationService.commitReservation(reservation.orderId);
      return {
        success: commitRes.success,
        processedCount: commitRes.success ? 1 : 0,
        expiredReservations: [],
        jobType,
        completedAt: new Date(),
      };
    }

    // 6. Delegate expiration to Reservation Service
    const result = await reservationService.expireReservation(
      reservation.id || targetId,
      'EXPIRED_BY_BULLMQ_WORKER'
    );

    const durationMs = Date.now() - startTime;

    if (result.success) {
      logger.info(
        {
          operationId,
          jobId: job.id,
          reservationId: reservation.id,
          orderId: reservation.orderId,
          durationMs,
        },
        '✅ Successfully released reserved stock for expired reservation'
      );
    } else {
      logger.warn(
        {
          operationId,
          jobId: job.id,
          reservationId: reservation.id,
          reason: result.reason,
          durationMs,
        },
        '⚠️ Reservation expiration skipped or not applicable'
      );
    }

    return {
      success: result.success,
      processedCount: result.success ? 1 : 0,
      expiredReservations: result.success && reservation.id ? [reservation.id] : [],
      jobType,
      completedAt: new Date(),
      error: result.reason,
    };
  }

  throw new Error(`Unknown reservation jobType: ${jobType}`);
}


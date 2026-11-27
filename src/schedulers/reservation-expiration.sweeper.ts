/**
 * Reservation Expiration Sweeper (Recovery Mechanism)
 *
 * Periodically queries MongoDB for expired active reservations that were missed by delayed jobs
 * due to Redis restarts, worker crashes, deployments, or network interruptions.
 *
 * Enqueues discovered reservations into BullMQ with deterministic job IDs.
 * Does not implement expiration business logic itself.
 */

import { InventoryReservationModel } from '../models/inventory-reservation.schema.js';
import { reservationExpirationProducer } from '../jobs/reservation-expiration.job.js';
import { reservationService } from '../modules/reservations/reservation.service.js';
import { isDatabaseConnected } from '../config/database.js';
import { logger } from '../config/logger.js';

export class ReservationExpirationSweeper {
  private timer: NodeJS.Timeout | null = null;
  private isSweepRunning = false;
  private defaultIntervalMs = 30000; // 30 seconds

  /**
   * Executes a single sweep cycle with batching.
   */
  async runSweep(batchSize: number = 50): Promise<{
    discoveredCount: number;
    enqueuedCount: number;
    durationMs: number;
  }> {
    if (this.isSweepRunning) {
      logger.debug('Sweeper cycle already running, skipping overlapping tick.');
      return { discoveredCount: 0, enqueuedCount: 0, durationMs: 0 };
    }

    this.isSweepRunning = true;
    const startTime = Date.now();
    let discoveredCount = 0;
    let enqueuedCount = 0;

    logger.debug('🧹 Reservation expiration sweeper started scan...');

    try {
      if (!isDatabaseConnected()) {
        logger.debug('Database not connected. Sweeper skipped.');
        return { discoveredCount: 0, enqueuedCount: 0, durationMs: Date.now() - startTime };
      }

      const cutoff = new Date();

      // Indexed batch query using compound index: { status: 1, expiresAt: 1 }
      const expiredDocs = await InventoryReservationModel.find({
        status: { $in: ['ACTIVE', 'RESERVED'] },
        expiresAt: { $lte: cutoff },
      })
        .select('_id id reservationId orderId expiresAt')
        .sort({ expiresAt: 1 })
        .limit(batchSize)
        .lean();

      discoveredCount = expiredDocs.length;

      if (discoveredCount > 0) {
        logger.info(
          { discoveredCount, cutoff: cutoff.toISOString() },
          '🔍 Expired reservations discovered by sweeper'
        );

        for (const doc of expiredDocs) {
          const targetId = doc.id || doc.reservationId || (doc._id as any).toString();

          // 1. Attempt enqueuing into BullMQ with deterministic jobId
          const enqueued = await reservationExpirationProducer.enqueueExpiredReservation(
            targetId,
            doc.orderId
          );

          if (enqueued) {
            enqueuedCount++;
          } else {
            // 2. Fallback: If Redis is completely unreachable, execute direct service expiration
            // to ensure inventory is never held hostage during persistent Redis downtime
            logger.warn(
              { targetId, orderId: doc.orderId },
              '⚠️ Redis enqueue failed; performing direct service expiration recovery fallback'
            );
            await reservationService.expireReservation(targetId, 'SWEEPER_DIRECT_RECOVERY_FALLBACK');
            enqueuedCount++;
          }
        }
      }

      const durationMs = Date.now() - startTime;
      logger.info(
        {
          discoveredCount,
          enqueuedCount,
          durationMs,
        },
        '🧹 Reservation expiration sweeper completed cycle'
      );

      return { discoveredCount, enqueuedCount, durationMs };
    } catch (err: unknown) {
      const durationMs = Date.now() - startTime;
      logger.error(
        { err: (err as Error).message, durationMs },
        '❌ Error during reservation expiration sweeper cycle'
      );
      return { discoveredCount, enqueuedCount, durationMs };
    } finally {
      this.isSweepRunning = false;
    }
  }

  /**
   * Starts periodic background sweeper timer.
   */
  start(intervalMs: number = this.defaultIntervalMs): void {
    if (this.timer) {
      return;
    }

    logger.info({ intervalMs }, '⏰ Starting Reservation Expiration Sweeper timer');
    this.timer = setInterval(() => {
      this.runSweep().catch((err) => {
        logger.error({ err }, 'Unhandled error in sweeper interval');
      });
    }, intervalMs);

    // Run first sweep immediately on startup
    this.runSweep().catch(() => {});
  }

  /**
   * Stops background sweeper timer cleanly.
   */
  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
      logger.info('🛑 Reservation Expiration Sweeper stopped.');
    }
  }
}

export const reservationExpirationSweeper = new ReservationExpirationSweeper();

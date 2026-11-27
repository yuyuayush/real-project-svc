import { Job } from 'bullmq';
import { getReconciliationQueue } from '../queues/reconciliation.queue.js';
import {
  ReconciliationJobType,
  ReconciliationJobData,
  ReconciliationJobResult,
} from '../types/queue.types.js';
import { RECONCILIATION_JOB_OPTIONS, QUEUE_NAMES } from '../config/queue.config.js';
import { logger } from '../../../config/logger.js';
import { v4 as uuidv4 } from 'uuid';

export class ReconciliationProducer {
  /**
   * Enqueue an immediate inventory and payment reconciliation cycle.
   * Can be triggered manually, via admin API, or after suspected payment discrepancies.
   */
  async triggerReconciliation(
    cutoffMinutes: number = 30,
    initiatedBy: string = 'manual_or_api'
  ): Promise<Job<ReconciliationJobData, ReconciliationJobResult> | null> {
    const queue = getReconciliationQueue();
    const correlationId = `rec_${uuidv4().replace(/-/g, '').slice(0, 16)}`;

    try {
      const job = await queue.add(
        ReconciliationJobType.TRIGGER_IMMEDIATE,
        {
          jobType: ReconciliationJobType.TRIGGER_IMMEDIATE,
          cutoffMinutes,
          initiatedBy,
          correlationId,
          enqueuedAt: new Date().toISOString(),
        },
        {
          ...RECONCILIATION_JOB_OPTIONS,
          jobId: `reconciliation-immediate-${Date.now()}`,
        }
      );

      logger.info(
        { jobId: job.id, cutoffMinutes, initiatedBy, correlationId },
        '📤 Enqueued immediate inventory & payment reconciliation job'
      );
      return job;
    } catch (err: unknown) {
      logger.error(
        { err: (err as Error).message, correlationId },
        '❌ Failed to enqueue immediate reconciliation job to BullMQ'
      );
      return null;
    }
  }

  /**
   * Sets up a repeatable background reconciliation job.
   * Defaults to running every 15 minutes (15 * 60 * 1000 ms).
   */
  async setupRepeatableReconciliation(
    intervalMs: number = 15 * 60 * 1000,
    cutoffMinutes: number = 30
  ): Promise<void> {
    const queue = getReconciliationQueue();
    const repeatableJobId = 'reconciliation-cycle-repeatable';

    try {
      await queue.add(
        ReconciliationJobType.SCHEDULED_CYCLE,
        {
          jobType: ReconciliationJobType.SCHEDULED_CYCLE,
          cutoffMinutes,
          initiatedBy: 'bullmq_cron_scheduler',
          enqueuedAt: new Date().toISOString(),
        },
        {
          jobId: repeatableJobId,
          ...RECONCILIATION_JOB_OPTIONS,
          repeat: {
            every: intervalMs,
          },
        } as any
      );

      logger.info(
        { queue: QUEUE_NAMES.RECONCILIATION, intervalMs, cutoffMinutes },
        '⏰ Registered repeatable reconciliation schedule with BullMQ'
      );
    } catch (err: unknown) {
      logger.warn(
        { err: (err as Error).message },
        'Non-blocking warning scheduling repeatable reconciliation job (may be Redis connection issue)'
      );
    }
  }
}

export const reconciliationProducer = new ReconciliationProducer();

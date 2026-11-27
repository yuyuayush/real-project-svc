import { Job } from 'bullmq';
import { ReconciliationJobData, ReconciliationJobResult } from '../types/queue.types.js';
import { inventoryReconciliationService } from '../../../services/inventory-reconciliation.service.js';
import { logger } from '../../../config/logger.js';

/**
 * BullMQ Job Processor for Inventory and Payment Reconciliation.
 * Executes automated reconciliation across Scenarios A through E:
 * - Scenario A: Payment never completed -> Expire reservation & release stock
 * - Scenario B: Payment succeeded but backend crashed -> Commit reservation
 * - Scenario C: Reservation expired but late payment succeeded -> Recover stock or flag shortage & record audit trace
 * - Scenario D: Reservation is COMMITTED but order is not marked PAID -> Sync order state
 * - Scenario E: Negative or out-of-balance inventory counters -> Detect & alert
 *
 * Designed to be safely retryable via BullMQ exponential backoff.
 */
export async function processReconciliationJob(
  job: Job<ReconciliationJobData, ReconciliationJobResult>
): Promise<ReconciliationJobResult> {
  const startTime = Date.now();
  const { jobType, cutoffMinutes = 30, initiatedBy = 'system', correlationId } = job.data;

  logger.info(
    {
      jobId: job.id,
      jobType,
      cutoffMinutes,
      initiatedBy,
      correlationId,
      attempt: job.attemptsMade + 1,
    },
    '🔍 [RECONCILIATION WORKER] Starting inventory & payment reconciliation job'
  );

  try {
    const report = await inventoryReconciliationService.runInventoryReconciliation(cutoffMinutes);
    const durationMs = Date.now() - startTime;

    const result: ReconciliationJobResult = {
      success: true,
      timestamp: report.timestamp,
      scenarioA_expiredReleased: report.scenarioA_expiredReleased,
      scenarioB_crashedRecovered: report.scenarioB_crashedRecovered,
      scenarioC_latePaymentHandled: report.scenarioC_latePaymentHandled,
      scenarioD_orderStateSynced: report.scenarioD_orderStateSynced,
      scenarioE_discrepancies: report.scenarioE_discrepanciesDetected.length,
      tracesCount: report.scenarioC_expiredButPaidTraces.length,
      durationMs,
    };

    logger.info(
      {
        jobId: job.id,
        durationMs,
        scenarioA: result.scenarioA_expiredReleased,
        scenarioB: result.scenarioB_crashedRecovered,
        scenarioC: result.scenarioC_latePaymentHandled,
        scenarioC_traces: result.tracesCount,
        scenarioD: result.scenarioD_orderStateSynced,
        scenarioE_discrepancies: result.scenarioE_discrepancies,
      },
      '✅ [RECONCILIATION WORKER] Reconciliation job completed successfully'
    );

    return result;
  } catch (err: unknown) {
    const errorMsg = (err as Error).message || 'Unknown reconciliation processor error';
    logger.error(
      {
        jobId: job.id,
        attempt: job.attemptsMade + 1,
        err: errorMsg,
      },
      '❌ [RECONCILIATION WORKER] Reconciliation job failed - BullMQ will retry per backoff policy'
    );

    // Rethrow to trigger BullMQ retry policy
    throw err;
  }
}

import { v4 as uuidv4 } from 'uuid';
import { deadLetterJobRepository } from '../repositories/dead-letter-job.repository.js';
import {
  IDeadLetterJob,
  DeadLetterStatus,
  DLQQueryFilter,
  DLQStatsResponse,
  RecordFailureInput,
  DLQAdminUser,
  DLQRecoveryValidationResult,
  DLQRecoveryResult,
  DLQEntityType,
} from '../types/dlq.types.js';
import { orderRepository } from '../repositories/order.repository.js';
import { refundRepository } from '../repositories/refund.repository.js';
import { stripeService } from './stripe.service.js';
import { refundProducer } from '../infrastructure/queue/producers/refund.producer.js';
import { getInvoiceQueue } from '../infrastructure/queue/queues/invoice.queue.js';
import { getEmailQueue } from '../infrastructure/queue/queues/email.queue.js';
import { getReservationExpirationQueue } from '../infrastructure/queue/queues/reservation-expiration.queue.js';
import { getReconciliationQueue } from '../infrastructure/queue/queues/reconciliation.queue.js';
import { QUEUE_NAMES, DEFAULT_JOB_OPTIONS, REFUND_JOB_OPTIONS } from '../infrastructure/queue/config/queue.config.js';
import { OrderStatus, PaymentStatus } from '../constants/index.js';
import { RefundRecordStatus } from '../types/refund.types.js';
import { logger } from '../config/logger.js';

export class DeadLetterService {
  /**
   * Idempotently record a background job failure from any BullMQ queue.
   */
  async recordJobFailure(input: RecordFailureInput) {
    return deadLetterJobRepository.recordFailure(input);
  }

  /**
   * Retrieve aggregate telemetry for the admin dashboard cards.
   */
  async getDashboardStats(): Promise<DLQStatsResponse> {
    return deadLetterJobRepository.getStats();
  }

  /**
   * Paginated query of failed jobs for the admin data table.
   */
  async listFailedJobs(filter: DLQQueryFilter) {
    return deadLetterJobRepository.findJobs(filter);
  }

  /**
   * Comprehensive job detail including related order, refund, and Stripe status.
   */
  async getJobDetail(id: string) {
    const dlqJob = await deadLetterJobRepository.findById(id);
    if (!dlqJob) return null;

    let relatedOrder = null;
    let relatedRefund = null;
    let liveStripeStatus = null;

    if (dlqJob.orderId) {
      relatedOrder = await orderRepository.findById(dlqJob.orderId);
    }

    if (dlqJob.refundId) {
      relatedRefund = await refundRepository.findById(dlqJob.refundId);
    } else if (dlqJob.paymentIntentId) {
      relatedRefund = await refundRepository.findByIdempotencyKey(
        `refund_op_${dlqJob.orderId || ''}_${dlqJob.paymentIntentId}`
      );
    }

    if (dlqJob.paymentIntentId) {
      try {
        const stripeRefunds = await stripeService.listRefundsForPaymentIntent(dlqJob.paymentIntentId);
        if (stripeRefunds && stripeRefunds.length > 0) {
          liveStripeStatus = {
            hasStripeRefund: true,
            refunds: stripeRefunds.map((r: any) => ({
              id: r.id,
              amount: r.amount,
              currency: r.currency,
              status: r.status,
              created: r.created,
            })),
          };
        }
      } catch (err: unknown) {
        // Stripe query failure shouldn't crash detail view
        liveStripeStatus = { hasStripeRefund: false, error: (err as Error).message };
      }
    }

    return {
      dlqJob,
      relatedOrder,
      relatedRefund,
      liveStripeStatus,
    };
  }

  /**
   * Validates business entity state BEFORE re-executing any job.
   * Prevents duplicate refunds, double inventory allocations, and corrupted state.
   */
  async validateRecoverySafety(dlqJob: IDeadLetterJob): Promise<DLQRecoveryValidationResult> {
    // 1. REFUND QUEUE SAFETY VALIDATION
    if (dlqJob.queueName === QUEUE_NAMES.REFUND) {
      const order = dlqJob.orderId ? await orderRepository.findById(dlqJob.orderId) : null;
      const refund = dlqJob.refundId
        ? await refundRepository.findById(dlqJob.refundId)
        : dlqJob.paymentIntentId
        ? await refundRepository.findByIdempotencyKey(`refund_op_${dlqJob.orderId || ''}_${dlqJob.paymentIntentId}`)
        : null;

      // Check if already completed locally
      if (order?.status === OrderStatus.REFUNDED || refund?.status === RefundRecordStatus.SUCCEEDED) {
        return {
          isSafeToRetry: false,
          canReconcileInstead: true,
          reconciliationAction: 'ALREADY_COMPLETED_LOCAL',
          reason: 'Refund has already been completed in the local database. Safe to mark resolved.',
          businessContext: { orderStatus: order?.status, refundStatus: refund?.status },
        };
      }

      // Check live Stripe state for out-of-band or crash-succeeded refunds
      if (dlqJob.paymentIntentId) {
        try {
          const stripeRefunds = await stripeService.listRefundsForPaymentIntent(dlqJob.paymentIntentId);
          const succeededStripeRefund = stripeRefunds.find((r: any) => r.status === 'succeeded');
          if (succeededStripeRefund) {
            return {
              isSafeToRetry: false,
              canReconcileInstead: true,
              reconciliationAction: 'STRIPE_ALREADY_SUCCEEDED',
              reason: `Stripe confirms refund ${succeededStripeRefund.id} has already succeeded out-of-band. Reconcile database state instead of issuing a duplicate refund!`,
              businessContext: {
                stripeRefundId: succeededStripeRefund.id,
                amount: succeededStripeRefund.amount,
              },
            };
          }
        } catch (err: unknown) {
          logger.warn({ err: (err as Error).message }, 'Could not verify Stripe refund status during validation');
        }
      }

      // Financial safety validation: Amount must be valid
      const amount = dlqJob.safePayload?.amount || order?.total;
      if (!amount || amount <= 0) {
        return {
          isSafeToRetry: false,
          canReconcileInstead: false,
          reason: 'Invalid refund amount (amount <= 0). Cannot recover without manual correction.',
          businessContext: { amount },
        };
      }

      return {
        isSafeToRetry: true,
        canReconcileInstead: false,
        reason: 'Refund validated. Safe to re-enqueue with strictly stable idempotency key.',
      };
    }

    // 2. INVOICE QUEUE SAFETY VALIDATION
    if (dlqJob.queueName === QUEUE_NAMES.INVOICE) {
      if (dlqJob.orderId) {
        const order = await orderRepository.findById(dlqJob.orderId);
        if (!order) {
          return {
            isSafeToRetry: false,
            canReconcileInstead: false,
            reason: `Order ${dlqJob.orderId} does not exist.`,
          };
        }
      }
      return {
        isSafeToRetry: true,
        canReconcileInstead: false,
        reason: 'Invoice generation is safe to retry.',
      };
    }

    // 3. INVENTORY RESERVATION EXPIRATION SAFETY
    if (dlqJob.queueName === QUEUE_NAMES.RESERVATION_EXPIRATION) {
      if (dlqJob.orderId) {
        const order = await orderRepository.findById(dlqJob.orderId);
        if (order?.status === OrderStatus.CONFIRMED || order?.status === OrderStatus.DELIVERED) {
          return {
            isSafeToRetry: false,
            canReconcileInstead: true,
            reconciliationAction: 'ORDER_ALREADY_FULFILLED',
            reason: `Order ${dlqJob.orderId} was fulfilled. Expiring its reservation now would cause inventory inconsistency!`,
          };
        }
      }
      return {
        isSafeToRetry: true,
        canReconcileInstead: false,
        reason: 'Safe to release expired inventory reservation.',
      };
    }

    // Default safe to retry
    return {
      isSafeToRetry: true,
      canReconcileInstead: false,
      reason: 'Standard background job safe to retry.',
    };
  }

  /**
   * Safely recover a failed DLQ job:
   * 1. Acquires atomic lock.
   * 2. Validates business entity state.
   * 3. Reconciles without calling external APIs if already succeeded out-of-band.
   * 4. Re-enqueues into matching BullMQ queue with high priority if safe.
   */
  async recoverJob(
    id: string,
    admin: DLQAdminUser,
    options: { notes?: string } = {}
  ): Promise<DLQRecoveryResult> {
    const claimToken = `claim_${uuidv4().replace(/-/g, '').slice(0, 12)}`;

    // 1. Atomic claim lock
    const dlqJob = await deadLetterJobRepository.claimForRecovery(id, claimToken);
    if (!dlqJob) {
      throw new Error(
        'Job is currently being processed by another recovery request or is in a non-recoverable state.'
      );
    }

    const beforeStatus = dlqJob.status;

    try {
      // 2. Validate current business state
      const validation = await this.validateRecoverySafety(dlqJob);

      // 3. If reconciliation is recommended instead of re-calling external APIs
      if (validation.canReconcileInstead) {
        await this.executeReconciliation(dlqJob, validation);

        await deadLetterJobRepository.updateRecoveryResult(id, {
          success: true,
          message: validation.reason,
          action: 'reconciled',
          nextStatus: DeadLetterStatus.RESOLVED,
        });

        await deadLetterJobRepository.addAuditEntry(id, {
          action: 'reconcile',
          performedBy: admin,
          timestamp: new Date(),
          notes: options.notes || validation.reason,
          result: 'success',
          beforeStatus,
          afterStatus: DeadLetterStatus.RESOLVED,
          metadata: validation.businessContext,
        });

        logger.info(
          { dlqId: id, action: 'reconcile', reason: validation.reason },
          '✅ [DLQ RECOVERY] Successfully reconciled job from external truth'
        );

        return {
          success: true,
          jobId: dlqJob.jobId,
          dlqId: id,
          actionTaken: 'reconciled',
          message: validation.reason,
          entityState: validation.businessContext,
        };
      }

      // 4. If unsafe to retry and cannot reconcile
      if (!validation.isSafeToRetry) {
        await deadLetterJobRepository.releaseClaim(id, claimToken, DeadLetterStatus.MANUAL_REVIEW);

        await deadLetterJobRepository.addAuditEntry(id, {
          action: 'mark_review',
          performedBy: admin,
          timestamp: new Date(),
          notes: `Recovery blocked: ${validation.reason}`,
          result: 'blocked',
          beforeStatus,
          afterStatus: DeadLetterStatus.MANUAL_REVIEW,
          metadata: validation.businessContext,
        });

        return {
          success: false,
          jobId: dlqJob.jobId,
          dlqId: id,
          actionTaken: 'blocked',
          message: validation.reason,
          entityState: validation.businessContext,
        };
      }

      // 5. Safe to retry: Requeue into source BullMQ queue
      await this.requeueJobToSource(dlqJob);

      await deadLetterJobRepository.updateRecoveryResult(id, {
        success: true,
        message: 'Job re-enqueued into source queue with high priority',
        action: 'retry',
        nextStatus: DeadLetterStatus.RETRY_SCHEDULED,
      });

      await deadLetterJobRepository.addAuditEntry(id, {
        action: 'retry',
        performedBy: admin,
        timestamp: new Date(),
        notes: options.notes || 'Manually retried by admin after validation',
        result: 'success',
        beforeStatus,
        afterStatus: DeadLetterStatus.RETRY_SCHEDULED,
      });

      logger.info(
        { dlqId: id, queue: dlqJob.queueName, jobId: dlqJob.jobId },
        '🔁 [DLQ RECOVERY] Job re-enqueued for background execution'
      );

      return {
        success: true,
        jobId: dlqJob.jobId,
        dlqId: id,
        actionTaken: 'requeued',
        message: 'Job successfully re-enqueued for background execution',
      };
    } catch (err: unknown) {
      const errorMsg = err instanceof Error ? err.message : String(err);

      await deadLetterJobRepository.updateRecoveryResult(id, {
        success: false,
        message: `Recovery attempt failed: ${errorMsg}`,
        action: 'retry_failed',
        nextStatus: DeadLetterStatus.RECOVERY_FAILED,
      });

      await deadLetterJobRepository.addAuditEntry(id, {
        action: 'retry',
        performedBy: admin,
        timestamp: new Date(),
        notes: `Recovery execution error: ${errorMsg}`,
        result: 'failed',
        beforeStatus,
        afterStatus: DeadLetterStatus.RECOVERY_FAILED,
      });

      throw err;
    }
  }

  /**
   * Re-enqueues a job payload into its original source BullMQ queue.
   */
  private async requeueJobToSource(dlqJob: IDeadLetterJob): Promise<string> {
    const safePayload = dlqJob.safePayload || {};

    if (dlqJob.queueName === QUEUE_NAMES.REFUND) {
      const result = await refundProducer.enqueueReplayRefund({
        id: dlqJob.refundId || dlqJob.entityId,
        orderId: dlqJob.orderId || safePayload.orderId,
        orderNumber: dlqJob.orderNumber || safePayload.orderNumber,
        paymentIntentId: dlqJob.paymentIntentId || safePayload.paymentIntentId,
        amount: safePayload.amount,
        currency: safePayload.currency || 'USD',
        customerEmail: dlqJob.customerEmail || safePayload.customerEmail,
        reason: safePayload.reason || 'DLQ recovery retry',
        idempotencyKey: safePayload.idempotencyKey || `refund_op_${dlqJob.orderId}_${dlqJob.paymentIntentId}`,
        jobId: dlqJob.jobId,
      });
      return result.jobId;
    }

    if (dlqJob.queueName === QUEUE_NAMES.INVOICE) {
      const queue = getInvoiceQueue();
      const job = await queue.add(dlqJob.jobName, safePayload as any, {
        priority: 1, // HIGH
        attempts: 3,
      });
      return job.id || dlqJob.jobId;
    }

    if (dlqJob.queueName === QUEUE_NAMES.EMAIL) {
      const queue = getEmailQueue();
      const job = await queue.add(dlqJob.jobName, safePayload as any, {
        priority: 1,
        attempts: 3,
      });
      return job.id || dlqJob.jobId;
    }

    if (dlqJob.queueName === QUEUE_NAMES.RESERVATION_EXPIRATION) {
      const queue = getReservationExpirationQueue();
      const job = await queue.add(dlqJob.jobName, safePayload as any, {
        priority: 1,
        attempts: 3,
      });
      return job.id || dlqJob.jobId;
    }

    if (dlqJob.queueName === QUEUE_NAMES.RECONCILIATION) {
      const queue = getReconciliationQueue();
      const job = await queue.add(dlqJob.jobName, safePayload as any, {
        priority: 1,
        attempts: 3,
      });
      return job.id || dlqJob.jobId;
    }

    throw new Error(`Queue '${dlqJob.queueName}' does not support automated re-enqueueing.`);
  }

  /**
   * Internal reconciliation for jobs where the outcome was already achieved out-of-band.
   */
  private async executeReconciliation(
    dlqJob: IDeadLetterJob,
    validation: DLQRecoveryValidationResult
  ): Promise<void> {
    if (dlqJob.queueName === QUEUE_NAMES.REFUND && dlqJob.orderId) {
      const stripeRefundId = validation.businessContext?.stripeRefundId || 're_reconciled_ext';
      const amount = validation.businessContext?.amount || dlqJob.safePayload?.amount || 0;

      // Update Order to REFUNDED
      await orderRepository.updateStatus(dlqJob.orderId, OrderStatus.REFUNDED, {
        paymentStatus: PaymentStatus.REFUNDED,
        refundId: stripeRefundId,
        refundAmount: amount,
        refundedAt: new Date(),
        refundReason: 'Reconciled via DLQ audit',
      });

      // Update local Refund record if present
      if (dlqJob.refundId) {
        await refundRepository.markCompleted(dlqJob.refundId, stripeRefundId, {
          reconciledVia: 'dlq_recovery',
          reconciledAt: new Date().toISOString(),
        });
      }
    }
  }

  /**
   * Explicit admin action to reconcile a failed job against external systems.
   */
  async reconcileJob(id: string, admin: DLQAdminUser, options: { notes?: string } = {}) {
    return this.recoverJob(id, admin, options);
  }

  /**
   * Manually mark a failed DLQ job as resolved with mandatory notes.
   */
  async resolveJob(id: string, admin: DLQAdminUser, notes: string) {
    if (!notes || notes.trim().length < 5) {
      throw new Error('Resolution notes must be at least 5 characters long explaining how the issue was resolved.');
    }

    const dlqJob = await deadLetterJobRepository.findById(id);
    if (!dlqJob) throw new Error(`DLQ record ${id} not found.`);

    const beforeStatus = dlqJob.status;
    const resolved = await deadLetterJobRepository.markResolved(id, admin, notes.trim());

    await deadLetterJobRepository.addAuditEntry(id, {
      action: 'resolve',
      performedBy: admin,
      timestamp: new Date(),
      notes: notes.trim(),
      result: 'success',
      beforeStatus,
      afterStatus: DeadLetterStatus.RESOLVED,
    });

    return resolved;
  }

  /**
   * Manually discard a DLQ job with mandatory reason.
   */
  async discardJob(id: string, admin: DLQAdminUser, reason: string) {
    if (!reason || reason.trim().length < 5) {
      throw new Error('Discard reason must be at least 5 characters long.');
    }

    const dlqJob = await deadLetterJobRepository.findById(id);
    if (!dlqJob) throw new Error(`DLQ record ${id} not found.`);

    const beforeStatus = dlqJob.status;
    const discarded = await deadLetterJobRepository.markDiscarded(id, admin, reason.trim());

    await deadLetterJobRepository.addAuditEntry(id, {
      action: 'discard',
      performedBy: admin,
      timestamp: new Date(),
      notes: reason.trim(),
      result: 'success',
      beforeStatus,
      afterStatus: DeadLetterStatus.DISCARDED,
    });

    return discarded;
  }

  /**
   * Safe bulk recovery with per-job validation and strict batch limits.
   */
  async bulkRecoverJobs(ids: string[], admin: DLQAdminUser, options: { notes?: string } = {}) {
    const batch = ids.slice(0, 25); // Limit batch to 25 jobs per operation
    const results: DLQRecoveryResult[] = [];
    let succeeded = 0;
    let blocked = 0;
    let failed = 0;

    for (const id of batch) {
      try {
        const res = await this.recoverJob(id, admin, options);
        results.push(res);
        if (res.success) succeeded++;
        else blocked++;
      } catch (err: unknown) {
        failed++;
        results.push({
          success: false,
          jobId: id,
          dlqId: id,
          actionTaken: 'blocked',
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return {
      total: batch.length,
      succeeded,
      blocked,
      failed,
      results,
    };
  }

  /**
   * Bulk discard jobs with mandatory reason.
   */
  async bulkDiscardJobs(ids: string[], admin: DLQAdminUser, reason: string) {
    const batch = ids.slice(0, 50);
    let discardedCount = 0;

    for (const id of batch) {
      try {
        await this.discardJob(id, admin, reason);
        discardedCount++;
      } catch {
        // Continue batch
      }
    }

    return {
      totalRequested: batch.length,
      discardedCount,
    };
  }
}

export const deadLetterService = new DeadLetterService();

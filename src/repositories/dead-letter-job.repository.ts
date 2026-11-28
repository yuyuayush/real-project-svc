import { v4 as uuidv4 } from 'uuid';
import {
  DeadLetterJobModel,
  IDeadLetterJobDocument,
} from '../models/dead-letter-job.schema.js';
import {
  DeadLetterStatus,
  DLQEntityType,
  DLQQueryFilter,
  DLQStatsResponse,
  RecordFailureInput,
  DLQAdminUser,
  DLQAuditEntry,
} from '../types/dlq.types.js';
import {
  sanitizePayload,
  sanitizeErrorStack,
  classifyFailureCategory,
} from '../infrastructure/queue/errors/dlq-error-sanitizer.js';
import { logger } from '../config/logger.js';
import { isDatabaseConnected } from '../config/database.js';

export class DeadLetterJobRepository {
  private fallbackMap = new Map<string, any>();
  /**
   * Idempotently record or update a job failure in the Dead Letter Queue collection.
   */
  async recordFailure(input: RecordFailureInput): Promise<IDeadLetterJobDocument> {
    const errorObj = input.error as Record<string, any> | undefined;
    const failureReason = errorObj?.message || String(input.error || 'Unknown failure');
    const errorStack = sanitizeErrorStack(errorObj?.stack);
    const failureCategory = classifyFailureCategory(input.error);
    const safePayload = sanitizePayload(input.rawPayload || {});

    // Infer entity type if not explicitly provided
    let entityType = input.entityType || DLQEntityType.SYSTEM;
    let entityId = input.entityId || input.orderId || input.refundId || input.paymentIntentId || input.jobId;

    if (input.orderId) {
      entityType = DLQEntityType.ORDER;
      entityId = input.orderId;
    } else if (input.refundId) {
      entityType = DLQEntityType.REFUND;
      entityId = input.refundId;
    } else if (input.paymentIntentId) {
      entityType = DLQEntityType.PAYMENT;
      entityId = input.paymentIntentId;
    } else if (input.reservationId) {
      entityType = DLQEntityType.RESERVATION;
      entityId = input.reservationId;
    }

    const now = new Date();
    const attemptsMade = input.attemptsMade ?? 1;
    const maxAttempts = input.maxAttempts ?? 3;

    // Retry history item
    const retryItem = {
      attempt: attemptsMade,
      failedAt: now,
      error: failureReason,
      category: failureCategory,
    };

    if (!isDatabaseConnected()) {
      let existing: any = null;
      for (const d of this.fallbackMap.values()) {
        if (d.queueName === input.queueName && d.jobId === input.jobId) {
          existing = d;
          break;
        }
      }

      if (existing) {
        existing.failureReason = failureReason;
        existing.failureCategory = failureCategory;
        existing.lastFailedAt = now;
        existing.attemptsMade = attemptsMade;
        existing.status = DeadLetterStatus.PENDING;
        existing.retryHistory = [...(existing.retryHistory || []), retryItem];
        existing.updatedAt = now;
        this.fallbackMap.set(existing.id, existing);
        return existing as IDeadLetterJobDocument;
      }

      const id = `dlq_${uuidv4().replace(/-/g, '').slice(0, 16)}`;
      const doc: any = {
        id,
        jobId: input.jobId,
        queueName: input.queueName,
        jobType: input.jobType || 'UNKNOWN',
        failureReason,
        failureCategory,
        entityType,
        entityId,
        attemptsMade,
        maxAttempts,
        status: DeadLetterStatus.PENDING,
        claimToken: null,
        claimedAt: null,
        recoveryAttempts: 0,
        retryHistory: [retryItem],
        metadata: {},
        auditTrail: [],
        createdAt: now,
        updatedAt: now,
      };
      this.fallbackMap.set(id, doc);
      return doc as IDeadLetterJobDocument;
    }

    const existing = await DeadLetterJobModel.findOne({
      queueName: input.queueName,
      jobId: input.jobId,
    });

    if (existing) {
      // If already resolved or discarded, preserve status unless explicitly retrying
      const nextStatus =
        existing.status === DeadLetterStatus.RESOLVED || existing.status === DeadLetterStatus.DISCARDED
          ? existing.status
          : DeadLetterStatus.PENDING;

      existing.lastFailedAt = now;
      existing.failureReason = failureReason;
      existing.errorStack = errorStack;
      existing.failureCategory = failureCategory;
      existing.attemptsMade = attemptsMade;
      existing.maxAttempts = maxAttempts;
      existing.status = nextStatus;
      existing.claimToken = null;
      existing.retryHistory.push(retryItem);

      if (safePayload && Object.keys(safePayload).length > 0) {
        existing.safePayload = safePayload;
      }

      await existing.save();
      logger.info(
        { dlqId: existing.id, queue: input.queueName, jobId: input.jobId },
        '📝 Updated existing Dead Letter Queue record'
      );
      return existing;
    }

    const newDoc = new DeadLetterJobModel({
      id: `dlq_${uuidv4().replace(/-/g, '').slice(0, 16)}`,
      jobId: input.jobId,
      queueName: input.queueName,
      jobName: input.jobName || input.jobType || input.queueName,
      jobType: input.jobType || input.queueName,
      entityType,
      entityId,
      orderId: input.orderId,
      orderNumber: input.orderNumber,
      paymentIntentId: input.paymentIntentId,
      refundId: input.refundId,
      reservationId: input.reservationId,
      customerEmail: input.customerEmail,
      safePayload,
      failureCategory,
      failureReason,
      errorStack,
      attemptsMade,
      maxAttempts,
      status: DeadLetterStatus.PENDING,
      recoveryCount: 0,
      retryHistory: [retryItem],
      auditHistory: [],
      firstFailedAt: now,
      lastFailedAt: now,
      jobCreatedAt: input.jobCreatedAt || now,
    });

    await newDoc.save();
    logger.info(
      { dlqId: newDoc.id, queue: input.queueName, jobId: input.jobId, category: failureCategory },
      '🚨 Persisted new failed job to Dead Letter Queue'
    );
    return newDoc;
  }

  /**
   * Paginated search and filtering for admin dashboard.
   */
  async findJobs(filter: DLQQueryFilter = {}): Promise<{
    items: IDeadLetterJobDocument[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    const page = Math.max(1, filter.page || 1);
    const limit = Math.max(1, Math.min(100, filter.limit || 20));
    const skip = (page - 1) * limit;

    const query: Record<string, any> = {};

    if (filter.status) {
      query.status = filter.status;
    }

    if (filter.queueName) {
      query.queueName = filter.queueName;
    }

    if (filter.jobType) {
      query.jobType = filter.jobType;
    }

    if (filter.failureCategory) {
      query.failureCategory = filter.failureCategory;
    }

    if (filter.entityType) {
      query.entityType = filter.entityType;
    }

    if (filter.startDate || filter.endDate) {
      query.lastFailedAt = {};
      if (filter.startDate) query.lastFailedAt.$gte = new Date(filter.startDate);
      if (filter.endDate) query.lastFailedAt.$lte = new Date(filter.endDate);
    }

    if (filter.search) {
      const regex = new RegExp(filter.search.trim(), 'i');
      query.$or = [
        { jobId: regex },
        { orderId: regex },
        { orderNumber: regex },
        { paymentIntentId: regex },
        { refundId: regex },
        { reservationId: regex },
        { customerEmail: regex },
        { failureReason: regex },
      ];
    }

    const sortField = filter.sortBy || 'lastFailedAt';
    const sortOrder = filter.sortOrder === 'asc' ? 1 : -1;

    const [items, total] = await Promise.all([
      DeadLetterJobModel.find(query)
        .sort({ [sortField]: sortOrder })
        .skip(skip)
        .limit(limit)
        .exec(),
      DeadLetterJobModel.countDocuments(query).exec(),
    ]);

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    };
  }

  async findById(id: string): Promise<IDeadLetterJobDocument | null> {
    if (!isDatabaseConnected()) {
      return this.fallbackMap.get(id) || null;
    }
    return DeadLetterJobModel.findOne({ id }).exec();
  }

  async findByJobId(queueName: string, jobId: string): Promise<IDeadLetterJobDocument | null> {
    if (!isDatabaseConnected()) {
      for (const d of this.fallbackMap.values()) {
        if (d.queueName === queueName && d.jobId === jobId) return d;
      }
      return null;
    }
    return DeadLetterJobModel.findOne({ queueName, jobId }).exec();
  }

  /**
   * Concurrency-safe atomic lease acquisition to prevent two admins or concurrent workers from processing simultaneously.
   * Employs state-based CAS: status must be PENDING, MANUAL_REVIEW, or RECOVERY_FAILED, OR expired lease.
   */
  async claimForRecovery(id: string, claimToken?: string): Promise<IDeadLetterJobDocument | null> {
    const claimExpiry = new Date(Date.now() - 5 * 60 * 1000); // 5 min lease expiry for crashed processes

    if (!isDatabaseConnected()) {
      const doc = this.fallbackMap.get(id);
      if (!doc) return null;
      const now = new Date();
      const isEligible =
        [
          DeadLetterStatus.PENDING,
          DeadLetterStatus.MANUAL_REVIEW,
          DeadLetterStatus.RECOVERY_FAILED,
        ].includes(doc.status) ||
        (doc.status === DeadLetterStatus.RETRYING && doc.claimedAt && doc.claimedAt < claimExpiry);
      if (!isEligible) return null;
      doc.status = DeadLetterStatus.RETRYING;
      doc.claimToken = claimToken || null;
      doc.claimedAt = now;
      this.fallbackMap.set(id, doc);
      return doc as IDeadLetterJobDocument;
    }

    return DeadLetterJobModel.findOneAndUpdate(
      {
        id,
        $or: [
          {
            status: {
              $in: [
                DeadLetterStatus.PENDING,
                DeadLetterStatus.MANUAL_REVIEW,
                DeadLetterStatus.RECOVERY_FAILED,
              ],
            },
          },
          {
            status: DeadLetterStatus.RETRYING,
            claimedAt: { $lt: claimExpiry },
          },
        ],
      },
      {
        $set: {
          status: DeadLetterStatus.RETRYING,
          claimToken: claimToken || null,
          claimedAt: new Date(),
        },
      },
      { new: true }
    ).exec();
  }

  async releaseClaim(id: string, claimToken?: string, status?: DeadLetterStatus): Promise<void> {
    if (!isDatabaseConnected()) {
      const doc = this.fallbackMap.get(id);
      if (!doc) return;
      doc.claimToken = null;
      doc.claimedAt = null;
      if (status) doc.status = status;
      this.fallbackMap.set(id, doc);
      return;
    }

    const filter: Record<string, unknown> = { id };
    if (claimToken) {
      filter.$or = [{ claimToken }, { claimToken: null }];
    }
    await DeadLetterJobModel.updateOne(
      filter,
      {
        $set: {
          claimToken: null,
          claimedAt: null,
          ...(status ? { status } : {}),
        },
      }
    ).exec();
  }

  /**
   * Updates the recovery outcome after retry scheduling or execution.
   */
  async updateRecoveryResult(
    id: string,
    update: {
      success: boolean;
      message: string;
      action: string;
      nextStatus: DeadLetterStatus;
    }
  ): Promise<IDeadLetterJobDocument | null> {
    const now = new Date();

    if (!isDatabaseConnected()) {
      const doc = this.fallbackMap.get(id);
      if (!doc) return null;
      doc.status = update.nextStatus;
      doc.lastRecoveryAt = now;
      doc.claimToken = null;
      doc.lastRecoveryResult = {
        success: update.success,
        message: update.message,
        recoveredAt: now,
        action: update.action,
      };
      doc.recoveryCount = (doc.recoveryCount || 0) + 1;
      this.fallbackMap.set(id, doc);
      return doc as IDeadLetterJobDocument;
    }

    return DeadLetterJobModel.findOneAndUpdate(
      { id },
      {
        $set: {
          status: update.nextStatus,
          lastRecoveryAt: now,
          claimToken: null,
          lastRecoveryResult: {
            success: update.success,
            message: update.message,
            recoveredAt: now,
            action: update.action,
          },
        },
        $inc: { recoveryCount: 1 },
      },
      { new: true }
    ).exec();
  }

  async markResolved(
    id: string,
    admin: DLQAdminUser,
    notes: string
  ): Promise<IDeadLetterJobDocument | null> {
    const now = new Date();
    return DeadLetterJobModel.findOneAndUpdate(
      { id },
      {
        $set: {
          status: DeadLetterStatus.RESOLVED,
          resolvedAt: now,
          resolvedBy: admin,
          resolutionNotes: notes,
          claimToken: null,
        },
      },
      { new: true }
    ).exec();
  }

  async markDiscarded(
    id: string,
    admin: DLQAdminUser,
    reason: string
  ): Promise<IDeadLetterJobDocument | null> {
    const now = new Date();
    return DeadLetterJobModel.findOneAndUpdate(
      { id },
      {
        $set: {
          status: DeadLetterStatus.DISCARDED,
          discardedAt: now,
          discardedBy: admin,
          discardReason: reason,
          claimToken: null,
        },
      },
      { new: true }
    ).exec();
  }

  async markManualReview(
    id: string,
    admin: DLQAdminUser,
    notes?: string
  ): Promise<IDeadLetterJobDocument | null> {
    return DeadLetterJobModel.findOneAndUpdate(
      { id },
      {
        $set: {
          status: DeadLetterStatus.MANUAL_REVIEW,
          resolutionNotes: notes,
          claimToken: null,
        },
      },
      { new: true }
    ).exec();
  }

  async addAuditEntry(id: string, entry: Omit<DLQAuditEntry, 'id'>): Promise<void> {
    const audit: DLQAuditEntry = {
      ...entry,
      id: `aud_${uuidv4().replace(/-/g, '').slice(0, 12)}`,
      timestamp: entry.timestamp || new Date(),
    };

    await DeadLetterJobModel.updateOne(
      { id },
      { $push: { auditHistory: { $each: [audit], $position: 0 } } } // latest first
    ).exec();
  }

  /**
   * Aggregated dashboard telemetry counters.
   */
  async getStats(): Promise<DLQStatsResponse> {
    const startOfToday = new Date();
    startOfToday.setHours(0, 0, 0, 0);

    const [
      totalRecords,
      totalUnresolved,
      failedToday,
      pendingReview,
      retrying,
      recovered,
      recoveryFailed,
      discarded,
      queueAgg,
      categoryAgg,
    ] = await Promise.all([
      DeadLetterJobModel.countDocuments({}).exec(),
      DeadLetterJobModel.countDocuments({
        status: {
          $in: [
            DeadLetterStatus.PENDING,
            DeadLetterStatus.MANUAL_REVIEW,
            DeadLetterStatus.RECOVERY_FAILED,
          ],
        },
      }).exec(),
      DeadLetterJobModel.countDocuments({ lastFailedAt: { $gte: startOfToday } }).exec(),
      DeadLetterJobModel.countDocuments({ status: DeadLetterStatus.MANUAL_REVIEW }).exec(),
      DeadLetterJobModel.countDocuments({
        status: { $in: [DeadLetterStatus.RETRYING, DeadLetterStatus.RETRY_SCHEDULED] },
      }).exec(),
      DeadLetterJobModel.countDocuments({ status: DeadLetterStatus.RESOLVED }).exec(),
      DeadLetterJobModel.countDocuments({ status: DeadLetterStatus.RECOVERY_FAILED }).exec(),
      DeadLetterJobModel.countDocuments({ status: DeadLetterStatus.DISCARDED }).exec(),
      DeadLetterJobModel.aggregate([
        { $group: { _id: '$queueName', count: { $sum: 1 } } },
      ]).exec(),
      DeadLetterJobModel.aggregate([
        { $group: { _id: '$failureCategory', count: { $sum: 1 } } },
      ]).exec(),
    ]);

    const byQueue: Record<string, number> = {};
    for (const item of queueAgg) {
      byQueue[item._id || 'unknown'] = item.count;
    }

    const byCategory: Record<string, number> = {};
    for (const item of categoryAgg) {
      byCategory[item._id || 'UNKNOWN'] = item.count;
    }

    return {
      totalUnresolved,
      failedToday,
      pendingReview,
      retrying,
      recovered,
      recoveryFailed,
      discarded,
      totalRecords,
      byQueue,
      byCategory,
    };
  }
}

export const deadLetterJobRepository = new DeadLetterJobRepository();

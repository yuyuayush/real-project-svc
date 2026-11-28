import { v4 as uuidv4 } from 'uuid';
import { RefundModel, IRefundDocument } from '../models/refund.schema.js';
import {
  IRefund,
  CreateRefundRecordInput,
  RefundRecordStatus,
  DeadLetterRefundQuery,
  DeadLetterStats,
  ManualResolveRefundInput,
  ListRefundsQuery,
} from '../types/refund.types.js';
import { logger } from '../config/logger.js';
import { isDatabaseConnected } from '../config/database.js';

export class RefundRepository {
  private fallbackMap = new Map<string, any>();

  async findById(id: string): Promise<IRefundDocument | null> {
    if (!isDatabaseConnected()) {
      return this.fallbackMap.get(id) || null;
    }
    return RefundModel.findOne({ id }).exec();
  }

  async findByRefundNumber(refundNumber: string): Promise<IRefundDocument | null> {
    return RefundModel.findOne({ refundNumber }).exec();
  }

  async findByIdOrNumber(identifier: string): Promise<IRefundDocument | null> {
    return RefundModel.findOne({
      $or: [{ id: identifier }, { refundNumber: identifier }],
    }).exec();
  }

  async findByOrderId(orderId: string): Promise<IRefundDocument[]> {
    return RefundModel.find({ orderId }).sort({ createdAt: -1 }).exec();
  }

  /**
   * Paginated query for all refund records with status, orderId, search, and date filtering.
   */
  async findRefunds(query: ListRefundsQuery = {}): Promise<{
    items: IRefundDocument[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    const page = Math.max(1, query.page || 1);
    const limit = Math.max(1, Math.min(100, query.limit || 20));
    const skip = (page - 1) * limit;

    const filter: Record<string, any> = {};

    if (query.status) {
      filter.status = query.status;
    }

    if (query.orderId) {
      filter.orderId = query.orderId;
    }

    if (query.search) {
      const regex = new RegExp(query.search.trim(), 'i');
      filter.$or = [
        { id: regex },
        { refundNumber: regex },
        { orderId: regex },
        { orderNumber: regex },
        { paymentIntentId: regex },
        { stripeRefundId: regex },
        { customerEmail: regex },
        { reason: regex },
      ];
    }

    const sortField = query.sortBy || 'createdAt';
    const sortOrder = query.sortOrder === 'asc' ? 1 : -1;

    const [items, total] = await Promise.all([
      RefundModel.find(filter)
        .sort({ [sortField]: sortOrder })
        .skip(skip)
        .limit(limit)
        .exec(),
      RefundModel.countDocuments(filter).exec(),
    ]);

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    };
  }

  async findByIdempotencyKey(idempotencyKey: string): Promise<IRefundDocument | null> {
    if (!isDatabaseConnected()) {
      for (const doc of this.fallbackMap.values()) {
        if (doc.idempotencyKey === idempotencyKey) return doc;
      }
      return null;
    }
    return RefundModel.findOne({ idempotencyKey }).exec();
  }

  async findByStripeRefundId(stripeRefundId: string): Promise<IRefundDocument | null> {
    if (!isDatabaseConnected()) {
      for (const doc of this.fallbackMap.values()) {
        if (doc.stripeRefundId === stripeRefundId) return doc;
      }
      return null;
    }
    return RefundModel.findOne({ stripeRefundId }).exec();
  }

  /**
   * Idempotently get or create a durable refund record.
   * If a record with this idempotencyKey already exists, returns the existing record.
   */
  async getOrCreateRefund(input: CreateRefundRecordInput): Promise<{ refund: IRefundDocument; created: boolean }> {
    const existing = await this.findByIdempotencyKey(input.idempotencyKey);
    if (existing) {
      return { refund: existing, created: false };
    }

    const refundId = input.id || `ref_${uuidv4().replace(/-/g, '').slice(0, 16)}`;
    const refundNumber = input.refundNumber || `RFD-${new Date().getFullYear()}-${Date.now().toString().slice(-6)}`;

    if (!isDatabaseConnected()) {
      const doc: any = {
        id: refundId,
        refundId,
        refundNumber,
        orderId: input.orderId,
        orderNumber: input.orderNumber,
        userId: input.userId,
        customerEmail: input.customerEmail,
        paymentIntentId: input.paymentIntentId,
        stripeChargeId: input.stripeChargeId,
        amount: input.amount,
        currency: (input.currency || 'USD').toUpperCase(),
        reason: input.reason,
        status: RefundRecordStatus.PENDING,
        idempotencyKey: input.idempotencyKey,
        jobId: input.jobId,
        attemptCount: 0,
        metadata: input.metadata || {},
        leaseExpiresAt: null,
        claimedAt: null,
        processedAt: null,
        requestedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
      };
      this.fallbackMap.set(refundId, doc);
      return { refund: doc, created: true };
    }

    try {
      const created = await RefundModel.create({
        id: refundId,
        refundNumber,
        orderId: input.orderId,
        orderNumber: input.orderNumber,
        userId: input.userId,
        customerEmail: input.customerEmail,
        paymentIntentId: input.paymentIntentId,
        stripeChargeId: input.stripeChargeId,
        amount: input.amount,
        currency: (input.currency || 'USD').toUpperCase(),
        reason: input.reason,
        status: RefundRecordStatus.PENDING,
        idempotencyKey: input.idempotencyKey,
        jobId: input.jobId,
        attemptCount: 0,
        metadata: input.metadata || {},
        requestedAt: new Date(),
      });
      return { refund: created, created: true };
    } catch (err: any) {
      // Handle race condition on unique idempotencyKey index (E11000)
      if (err.code === 11000) {
        const found = await this.findByIdempotencyKey(input.idempotencyKey);
        if (found) {
          return { refund: found, created: false };
        }
      }
      throw err;
    }
  }

  /**
   * Atomically acquires a processing lease using a conditional CAS transition.
   * A document can be leased if:
   * 1. It is in PENDING or FAILED status, OR
   * 2. It is in PROCESSING status, BUT its previous lease has expired (stalled/crashed worker).
   *
   * If acquired, atomically advances the lease and sets status to PROCESSING.
   */
  async acquireProcessingLease(
    id: string,
    leaseDurationMs: number = 2 * 60 * 1000 // 2 minutes default
  ): Promise<IRefundDocument | null> {
    const now = new Date();
    const leaseExpiresAt = new Date(now.getTime() + leaseDurationMs);
    const staleCutoff = new Date(now.getTime() - leaseDurationMs);

    if (!isDatabaseConnected()) {
      const doc = this.fallbackMap.get(id);
      if (!doc) return null;
      const isEligible =
        doc.status === RefundRecordStatus.PENDING ||
        doc.status === RefundRecordStatus.FAILED ||
        (doc.status === RefundRecordStatus.PROCESSING &&
          ((doc.leaseExpiresAt && doc.leaseExpiresAt < now) ||
            (doc.processedAt && doc.processedAt < staleCutoff) ||
            (doc.claimedAt && doc.claimedAt < staleCutoff)));
      if (!isEligible) return null;
      doc.status = RefundRecordStatus.PROCESSING;
      doc.processedAt = now;
      doc.claimedAt = now;
      doc.leaseExpiresAt = leaseExpiresAt;
      doc.attemptCount = (doc.attemptCount || 0) + 1;
      doc.updatedAt = now;
      this.fallbackMap.set(id, doc);
      return doc;
    }

    return RefundModel.findOneAndUpdate(
      {
        id,
        $or: [
          // Normal eligible states: PENDING or FAILED
          { status: { $in: [RefundRecordStatus.PENDING, RefundRecordStatus.FAILED] } },
          // Expired lease recovery: Previous worker crashed mid-flight while in PROCESSING state
          {
            status: RefundRecordStatus.PROCESSING,
            $or: [
              { leaseExpiresAt: { $lt: now } },
              { processedAt: { $lt: staleCutoff } },
              { claimedAt: { $lt: staleCutoff } },
            ],
          },
        ],
      },
      {
        $set: {
          status: RefundRecordStatus.PROCESSING,
          processedAt: now,
          claimedAt: now,
          leaseExpiresAt,
        },
        $inc: { attemptCount: 1 },
      },
      { new: true }
    ).exec();
  }

  /**
   * Compare-and-swap atomic state transition:
   * Transitions refund document to `newStatus` if and only if the current status
   * matches `expectedStatuses`. This guarantees lock-free concurrency safety.
   */
  async transitionStatus(
    id: string,
    expectedStatuses: RefundRecordStatus | RefundRecordStatus[],
    newStatus: RefundRecordStatus,
    additionalUpdates?: Record<string, any>
  ): Promise<IRefundDocument | null> {
    const expected = Array.isArray(expectedStatuses) ? expectedStatuses : [expectedStatuses];
    const { $inc, ...setFields } = additionalUpdates || {};

    if (!isDatabaseConnected()) {
      const doc = this.fallbackMap.get(id);
      if (!doc) return null;
      if (!expected.includes(doc.status)) return null;
      doc.status = newStatus;
      doc.updatedAt = new Date();
      if (additionalUpdates) {
        Object.assign(doc, setFields);
        if ($inc) {
          for (const [k, v] of Object.entries($inc)) {
            doc[k] = (doc[k] || 0) + (v as number);
          }
        }
      }
      this.fallbackMap.set(id, doc);
      return doc;
    }

    const updateDoc: Record<string, any> = {
      $set: {
        status: newStatus,
        ...setFields,
      },
    };

    if ($inc) {
      updateDoc.$inc = $inc;
    }

    return RefundModel.findOneAndUpdate(
      {
        id,
        status: { $in: expected },
      },
      updateDoc,
      { new: true }
    ).exec();
  }

  /**
   * @deprecated Use atomic `transitionStatus` instead. Kept for backwards compatibility.
   */
  async claimRefund(id: string, _claimToken?: string): Promise<IRefundDocument | null> {
    return this.transitionStatus(
      id,
      [RefundRecordStatus.PENDING, RefundRecordStatus.FAILED],
      RefundRecordStatus.PROCESSING,
      { processedAt: new Date(), $inc: { attemptCount: 1 } }
    );
  }

  /**
   * @deprecated Use atomic `transitionStatus` or `markFailed` instead. Kept for backwards compatibility.
   */
  async releaseClaim(id: string, _claimToken?: string): Promise<IRefundDocument | null> {
    if (!isDatabaseConnected()) {
      const doc = this.fallbackMap.get(id);
      if (!doc) return null;
      doc.status = RefundRecordStatus.PENDING;
      doc.leaseExpiresAt = null;
      doc.claimedAt = null;
      doc.updatedAt = new Date();
      this.fallbackMap.set(id, doc);
      return doc;
    }
    return this.transitionStatus(
      id,
      RefundRecordStatus.PROCESSING,
      RefundRecordStatus.PENDING
    );
  }

  /**
   * Mark refund completed after confirmed Stripe success using atomic status condition.
   */
  async markCompleted(
    id: string,
    stripeRefundId: string,
    metadata?: Record<string, any>
  ): Promise<IRefundDocument | null> {
    return RefundModel.findOneAndUpdate(
      { id, status: { $ne: RefundRecordStatus.SUCCEEDED } },
      {
        $set: {
          status: RefundRecordStatus.SUCCEEDED,
          stripeRefundId,
          completedAt: new Date(),
          leaseExpiresAt: null,
          failureCode: null,
          failureReason: null,
          failureMessage: null,
          ...(metadata ? { metadata } : {}),
        },
      },
      { new: true }
    ).exec();
  }

  /**
   * Mark refund as pending settlement when Stripe returns status 'pending'.
   */
  async markPendingSettlement(
    id: string,
    stripeRefundId: string,
    metadata?: Record<string, any>
  ): Promise<IRefundDocument | null> {
    return RefundModel.findOneAndUpdate(
      { id, status: { $ne: RefundRecordStatus.SUCCEEDED } },
      {
        $set: {
          status: RefundRecordStatus.PENDING_SETTLEMENT,
          stripeRefundId,
          ...(metadata ? { metadata } : {}),
        },
      },
      { new: true }
    ).exec();
  }

  /**
   * Mark refund as failed, capturing failure codes with atomic condition.
   */
  async markFailed(
    id: string,
    error: {
      code?: string;
      reason?: string;
      message?: string;
      isPermanent?: boolean;
    }
  ): Promise<IRefundDocument | null> {
    return RefundModel.findOneAndUpdate(
      { id, status: { $ne: RefundRecordStatus.SUCCEEDED } },
      {
        $set: {
          status: RefundRecordStatus.FAILED,
          failureCode: error.code || 'UNKNOWN_ERROR',
          failureReason: error.reason || 'Processing failure',
          failureMessage: error.message || '',
          isPermanentFailure: !!error.isPermanent,
          leaseExpiresAt: null,
        },
      },
      { new: true }
    ).exec();
  }

  /**
   * Mark refund as requiring manual review after retry exhaustion.
   */
  async markExhausted(
    id: string,
    error: {
      code?: string;
      reason?: string;
      message?: string;
    }
  ): Promise<IRefundDocument | null> {
    return RefundModel.findOneAndUpdate(
      { id, status: { $ne: RefundRecordStatus.SUCCEEDED } },
      {
        $set: {
          status: RefundRecordStatus.MANUAL_REVIEW_REQUIRED,
          requiresManualReview: true,
          failureCode: error.code || 'MAX_RETRIES_EXHAUSTED',
          failureReason: error.reason || 'Maximum attempts exhausted',
          failureMessage: error.message || 'Refund job exceeded retry threshold',
        },
      },
      { new: true }
    ).exec();
  }

  /**
   * Query pending or in-flight refunds that require reconciliation.
   */
  async findRefundsRequiringReconciliation(cutoffMinutes: number = 5, limit: number = 50): Promise<IRefundDocument[]> {
    const cutoffDate = new Date(Date.now() - cutoffMinutes * 60 * 1000);
    return RefundModel.find({
      $or: [
        { status: RefundRecordStatus.PENDING, requestedAt: { $lt: cutoffDate } },
        { status: RefundRecordStatus.PROCESSING, $or: [{ claimedAt: { $lt: cutoffDate } }, { leaseExpiresAt: { $lt: new Date() } }] },
        { status: RefundRecordStatus.FAILED, isPermanentFailure: false },
        { status: RefundRecordStatus.PENDING_SETTLEMENT },
        { status: RefundRecordStatus.MANUAL_REVIEW_REQUIRED },
        { status: { $ne: RefundRecordStatus.SUCCEEDED }, stripeRefundId: { $exists: true, $ne: null } },
      ],
    })
      .sort({ requestedAt: 1 })
      .limit(limit)
      .exec();
  }

  /**
   * Query records in Dead Letter Queue (FAILED or MANUAL_REVIEW_REQUIRED).
   */
  async findDeadLetterJobs(query: DeadLetterRefundQuery = {}): Promise<{
    items: IRefundDocument[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    const page = Math.max(1, query.page || 1);
    const limit = Math.max(1, Math.min(100, query.limit || 20));
    const skip = (page - 1) * limit;

    const filter: Record<string, any> = {
      $or: [
        { requiresManualReview: true },
        { status: RefundRecordStatus.MANUAL_REVIEW_REQUIRED },
        { status: RefundRecordStatus.FAILED },
      ],
    };

    if (query.status) {
      filter.status = query.status;
    }

    if (query.search) {
      const regex = new RegExp(query.search.trim(), 'i');
      filter.$and = [
        {
          $or: [
            { orderId: regex },
            { orderNumber: regex },
            { paymentIntentId: regex },
            { refundNumber: regex },
            { customerEmail: regex },
            { failureReason: regex },
          ],
        },
      ];
    }

    const sortField = query.sortBy || 'updatedAt';
    const sortOrder = query.sortOrder === 'asc' ? 1 : -1;

    const [items, total] = await Promise.all([
      RefundModel.find(filter)
        .sort({ [sortField]: sortOrder })
        .skip(skip)
        .limit(limit)
        .exec(),
      RefundModel.countDocuments(filter).exec(),
    ]);

    return {
      items,
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit) || 1,
    };
  }

  /**
   * Summary telemetry for DLQ items.
   */
  async getDeadLetterStats(): Promise<DeadLetterStats> {
    const [reviewCount, failedCount, amountAgg, categoryAgg] = await Promise.all([
      RefundModel.countDocuments({ requiresManualReview: true }).exec(),
      RefundModel.countDocuments({ status: RefundRecordStatus.FAILED }).exec(),
      RefundModel.aggregate([
        {
          $match: {
            $or: [
              { requiresManualReview: true },
              { status: RefundRecordStatus.MANUAL_REVIEW_REQUIRED },
              { status: RefundRecordStatus.FAILED },
            ],
          },
        },
        {
          $group: {
            _id: null,
            totalAmount: { $sum: '$amount' },
          },
        },
      ]).exec(),
      RefundModel.aggregate([
        {
          $match: {
            $or: [
              { requiresManualReview: true },
              { status: RefundRecordStatus.MANUAL_REVIEW_REQUIRED },
              { status: RefundRecordStatus.FAILED },
            ],
          },
        },
        {
          $group: {
            _id: '$failureCode',
            count: { $sum: 1 },
          },
        },
      ]).exec(),
    ]);

    const byErrorCategory: Record<string, number> = {};
    for (const item of categoryAgg) {
      byErrorCategory[item._id || 'UNKNOWN'] = item.count;
    }

    return {
      totalRequiringReview: reviewCount,
      totalFailed: failedCount,
      totalAmountStuckInCents: amountAgg[0]?.totalAmount || 0,
      byErrorCategory,
    };
  }

  /**
   * Reset a DLQ record for retry replay back into the queue.
   */
  async resetForReplay(id: string, notes?: string): Promise<IRefundDocument | null> {
    return RefundModel.findOneAndUpdate(
      {
        id,
        status: {
          $in: [
            RefundRecordStatus.FAILED,
            RefundRecordStatus.MANUAL_REVIEW_REQUIRED,
            RefundRecordStatus.PENDING_SETTLEMENT,
          ],
        },
      },
      {
        $set: {
          status: RefundRecordStatus.PENDING,
          requiresManualReview: false,
          lastReplayedAt: new Date(),
          ...(notes ? { manualReviewNotes: `[REPLAY] ${notes}` } : {}),
        },
        $inc: { replayCount: 1 },
      },
      { new: true }
    ).exec();
  }

  /**
   * Manually resolve a DLQ item out-of-band (e.g., Stripe dashboard refund or customer settlement).
   */
  async resolveManually(
    id: string,
    input: ManualResolveRefundInput
  ): Promise<IRefundDocument | null> {
    return RefundModel.findOneAndUpdate(
      { id },
      {
        $set: {
          status: RefundRecordStatus.RESOLVED_MANUALLY,
          requiresManualReview: false,
          resolvedBy: input.resolvedBy,
          resolvedAt: new Date(),
          manualReviewNotes: input.notes,
          stripeRefundId: input.stripeRefundId,
        },
      },
      { new: true }
    ).exec();
  }
}

export const refundRepository = new RefundRepository();

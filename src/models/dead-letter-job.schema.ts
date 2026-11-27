import mongoose, { Schema, Document } from 'mongoose';
import {
  IDeadLetterJob,
  DeadLetterStatus,
  DLQFailureCategory,
  DLQEntityType,
} from '../types/dlq.types.js';

export interface IDeadLetterJobDocument extends Omit<IDeadLetterJob, 'id'>, Document {
  id: string;
}

const RetryHistorySchema = new Schema(
  {
    attempt: { type: Number, required: true },
    failedAt: { type: Date, default: Date.now },
    error: { type: String, required: true },
    category: { type: String, enum: Object.values(DLQFailureCategory) },
  },
  { _id: false }
);

const AuditEntrySchema = new Schema(
  {
    id: { type: String, required: true },
    action: {
      type: String,
      required: true,
      enum: ['retry', 'reconcile', 'resolve', 'discard', 'mark_review'],
    },
    performedBy: {
      id: { type: String, required: true },
      email: { type: String, required: true },
      name: { type: String, required: true },
      role: { type: String },
    },
    timestamp: { type: Date, default: Date.now },
    notes: { type: String },
    result: { type: String, required: true, enum: ['success', 'failed', 'blocked'] },
    beforeStatus: { type: String, required: true, enum: Object.values(DeadLetterStatus) },
    afterStatus: { type: String, required: true, enum: Object.values(DeadLetterStatus) },
    metadata: { type: Schema.Types.Mixed },
  },
  { _id: false }
);

export const DeadLetterJobSchema = new Schema<IDeadLetterJobDocument>(
  {
    id: { type: String, required: true, unique: true, index: true },
    jobId: { type: String, required: true, index: true },
    queueName: { type: String, required: true, index: true },
    jobName: { type: String, required: true },
    jobType: { type: String, required: true, index: true },
    entityType: {
      type: String,
      required: true,
      enum: Object.values(DLQEntityType),
      default: DLQEntityType.SYSTEM,
      index: true,
    },
    entityId: { type: String, required: true, index: true },
    orderId: { type: String, index: true, sparse: true },
    orderNumber: { type: String, index: true, sparse: true },
    paymentIntentId: { type: String, index: true, sparse: true },
    refundId: { type: String, index: true, sparse: true },
    reservationId: { type: String, index: true, sparse: true },
    customerId: { type: String, index: true, sparse: true },
    customerEmail: { type: String, index: true, sparse: true, lowercase: true },
    safePayload: { type: Schema.Types.Mixed, default: {} },
    failureCategory: {
      type: String,
      required: true,
      enum: Object.values(DLQFailureCategory),
      default: DLQFailureCategory.UNKNOWN,
      index: true,
    },
    failureReason: { type: String, required: true },
    errorStack: { type: String },
    attemptsMade: { type: Number, default: 0 },
    maxAttempts: { type: Number, default: 3 },
    status: {
      type: String,
      required: true,
      enum: Object.values(DeadLetterStatus),
      default: DeadLetterStatus.PENDING,
      index: true,
    },
    recoveryCount: { type: Number, default: 0 },
    lastRecoveryAt: { type: Date },
    lastRecoveryResult: {
      success: { type: Boolean },
      message: { type: String },
      recoveredAt: { type: Date },
      action: { type: String },
    },
    resolvedAt: { type: Date },
    resolvedBy: {
      id: { type: String },
      email: { type: String },
      name: { type: String },
      role: { type: String },
    },
    resolutionNotes: { type: String },
    discardedAt: { type: Date },
    discardedBy: {
      id: { type: String },
      email: { type: String },
      name: { type: String },
      role: { type: String },
    },
    discardReason: { type: String },
    claimToken: { type: String, sparse: true },
    claimedAt: { type: Date },
    retryHistory: { type: [RetryHistorySchema], default: [] },
    auditHistory: { type: [AuditEntrySchema], default: [] },
    firstFailedAt: { type: Date, default: Date.now, index: true },
    lastFailedAt: { type: Date, default: Date.now, index: true },
    jobCreatedAt: { type: Date },
  },
  {
    timestamps: true,
    collection: 'dead_letter_jobs',
    toJSON: {
      virtuals: true,
      transform: (_doc, ret) => {
        delete (ret as Record<string, unknown>)._id;
        delete (ret as Record<string, unknown>).__v;
        return ret;
      },
    },
  }
);

// Compound Unique Index: prevents duplicate DLQ records for the same logical job in the same queue
DeadLetterJobSchema.index({ queueName: 1, jobId: 1 }, { unique: true });

// Performance compound indexes for admin dashboard filters and queries
DeadLetterJobSchema.index({ status: 1, lastFailedAt: -1 });
DeadLetterJobSchema.index({ queueName: 1, status: 1 });
DeadLetterJobSchema.index({ failureCategory: 1, status: 1 });
DeadLetterJobSchema.index({ entityType: 1, entityId: 1 });
DeadLetterJobSchema.index({ orderId: 1, status: 1 });

export const DeadLetterJobModel = mongoose.model<IDeadLetterJobDocument>(
  'DeadLetterJob',
  DeadLetterJobSchema
);

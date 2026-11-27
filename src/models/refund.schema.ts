import mongoose, { Schema, Document } from 'mongoose';
import { IRefund, RefundRecordStatus } from '../types/refund.types.js';

export interface IRefundDocument extends Omit<IRefund, 'id'>, Document {
  id: string;
}

export const RefundSchema = new Schema<IRefundDocument>(
  {
    id: { type: String, required: true, unique: true, index: true },
    refundNumber: { type: String, required: true, unique: true, index: true },
    orderId: { type: String, required: true, index: true },
    orderNumber: { type: String, index: true },
    userId: { type: String, index: true, sparse: true },
    customerEmail: { type: String, index: true, lowercase: true, trim: true },
    paymentIntentId: { type: String, required: true, index: true },
    stripeChargeId: { type: String, sparse: true },
    stripeRefundId: { type: String, index: true, sparse: true },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, required: true, uppercase: true, default: 'USD' },
    reason: { type: String, required: true, trim: true },
    status: {
      type: String,
      required: true,
      enum: Object.values(RefundRecordStatus),
      default: RefundRecordStatus.PENDING,
      index: true,
    },
    idempotencyKey: { type: String, required: true, unique: true, index: true },
    jobId: { type: String, index: true, sparse: true },
    attemptCount: { type: Number, default: 0, min: 0 },
    claimToken: { type: String, sparse: true },
    claimedAt: { type: Date },
    leaseExpiresAt: { type: Date, index: true },
    failureCode: { type: String },
    failureReason: { type: String },
    failureMessage: { type: String },
    isPermanentFailure: { type: Boolean, default: false },
    requiresManualReview: { type: Boolean, default: false, index: true },
    manualReviewNotes: { type: String },
    resolvedBy: { type: String },
    resolvedAt: { type: Date },
    replayCount: { type: Number, default: 0 },
    lastReplayedAt: { type: Date },
    metadata: { type: Schema.Types.Mixed },
    requestedAt: { type: Date, default: Date.now, index: true },
    processedAt: { type: Date },
    completedAt: { type: Date, index: true },
  },
  {
    timestamps: true,
    collection: 'refunds',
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

// High-performance compound indexes for safe idempotency & reconciliation sweeps
RefundSchema.index({ orderId: 1, paymentIntentId: 1 });
RefundSchema.index({ status: 1, requestedAt: 1 });
RefundSchema.index({ status: 1, leaseExpiresAt: 1 });
RefundSchema.index({ status: 1, stripeRefundId: 1 });
RefundSchema.index({ requiresManualReview: 1, status: 1 });

export const RefundModel = mongoose.model<IRefundDocument>('Refund', RefundSchema);

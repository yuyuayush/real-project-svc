import mongoose, { Schema, Document } from 'mongoose';
import { IPaymentAttempt } from '../types/payment-attempt.types.js';

export interface IPaymentAttemptDocument extends Omit<IPaymentAttempt, 'id'>, Document {
  id: string;
}

export const PaymentAttemptSchema = new Schema<IPaymentAttemptDocument>(
  {
    id: { type: String, required: true, unique: true, index: true },
    attemptId: { type: String, required: true, unique: true, index: true },
    orderId: { type: String, required: true, index: true },
    userId: { type: String, index: true, sparse: true },
    attemptNumber: { type: Number, required: true, min: 1 },
    status: {
      type: String,
      required: true,
      enum: ['FAILED', 'SUCCEEDED', 'INITIATED', 'PROCESSING', 'PAID'],
      default: 'INITIATED',
      index: true,
    },
    sessionId: { type: String, index: true, sparse: true },
    transactionId: { type: String, index: true, sparse: true },
    balanceTransactionId: { type: String, sparse: true },
    paymentIntentId: { type: String, index: true, sparse: true },
    chargeId: { type: String, index: true, sparse: true },
    reason: { type: String, required: true },
    failureCode: { type: String },
    errorCode: { type: String },
    declineCode: { type: String },
    failureMessage: { type: String },
    failureReason: { type: String },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, required: true, uppercase: true, default: 'USD' },
    paymentMethodType: { type: String, default: 'card' },
    metadata: { type: Schema.Types.Mixed },
    timestamp: { type: Date, default: Date.now, index: true },
  },
  {
    timestamps: true,
    collection: 'payment_attempts',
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

// Compound indexes for fast attempt lookup and idempotent duplicate detection
PaymentAttemptSchema.index({ orderId: 1, attemptNumber: 1 }, { unique: true });
PaymentAttemptSchema.index({ orderId: 1, timestamp: -1 });
PaymentAttemptSchema.index({ paymentIntentId: 1, status: 1 });

export const PaymentAttemptModel = mongoose.model<IPaymentAttemptDocument>(
  'PaymentAttempt',
  PaymentAttemptSchema
);

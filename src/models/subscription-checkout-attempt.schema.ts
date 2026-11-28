import mongoose, { Schema, Document } from 'mongoose';

export interface ISubscriptionCheckoutAttempt {
  id: string;
  attemptId: string;
  attemptNumber: number;
  userId?: string;
  customerEmail?: string;
  planId: string;
  planCode: string;
  priceId: string;
  stripePriceId: string;
  stripeSessionId?: string;
  stripeCustomerId?: string;
  amount: number;
  currency: string;
  status: 'INITIATED' | 'COMPLETED' | 'EXPIRED' | 'FAILED';
  metadata?: Record<string, unknown>;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface ISubscriptionCheckoutAttemptDocument
  extends Omit<ISubscriptionCheckoutAttempt, 'id'>,
    Document {
  id: string;
}

export const SubscriptionCheckoutAttemptSchema =
  new Schema<ISubscriptionCheckoutAttemptDocument>(
    {
      id: { type: String, required: true, unique: true, index: true },
      attemptId: { type: String, required: true, unique: true, index: true },
      attemptNumber: { type: Number, required: true, min: 1, default: 1 },
      userId: { type: String, index: true, sparse: true },
      customerEmail: { type: String, index: true, sparse: true },
      planId: { type: String, required: true, index: true },
      planCode: { type: String, required: true, index: true },
      priceId: { type: String, required: true, index: true },
      stripePriceId: { type: String, required: true, index: true },
      stripeSessionId: { type: String, index: true, sparse: true },
      stripeCustomerId: { type: String, index: true, sparse: true },
      amount: { type: Number, required: true, min: 0 },
      currency: { type: String, required: true, uppercase: true, default: 'USD' },
      status: {
        type: String,
        required: true,
        enum: ['INITIATED', 'COMPLETED', 'EXPIRED', 'FAILED'],
        default: 'INITIATED',
        index: true,
      },
      metadata: { type: Schema.Types.Mixed, default: {} },
    },
    {
      timestamps: true,
      collection: 'subscription_checkout_attempts',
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

SubscriptionCheckoutAttemptSchema.index({ customerEmail: 1, planCode: 1, createdAt: -1 });
SubscriptionCheckoutAttemptSchema.index({ userId: 1, planCode: 1, createdAt: -1 });
SubscriptionCheckoutAttemptSchema.index({ stripeSessionId: 1, status: 1 });

export const SubscriptionCheckoutAttemptModel =
  mongoose.model<ISubscriptionCheckoutAttemptDocument>(
    'SubscriptionCheckoutAttempt',
    SubscriptionCheckoutAttemptSchema
  );

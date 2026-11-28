import mongoose, { Schema, Document } from 'mongoose';
import { ISubscription } from '../types/subscription.types.js';
import { SubscriptionStatus, BillingInterval } from '../constants/subscription-enums.js';

export interface ISubscriptionDocument extends Omit<ISubscription, 'id'>, Document {
  id: string;
}

export const SubscriptionSchema = new Schema<ISubscriptionDocument>(
  {
    id: { type: String, required: true, unique: true, index: true },
    userId: { type: String, required: true, index: true },
    billingCustomerId: { type: String, required: true, index: true },
    stripeCustomerId: { type: String, required: true, index: true },
    stripeSubscriptionId: { type: String, required: true, unique: true, index: true },
    stripeProductId: { type: String, index: true },
    stripePriceId: { type: String, required: true, index: true },
    planId: { type: String, required: true, index: true },
    priceId: { type: String, required: true, index: true },

    // Subscription Status
    status: {
      type: String,
      required: true,
      enum: Object.values(SubscriptionStatus),
      default: SubscriptionStatus.INCOMPLETE,
      index: true,
    },
    quantity: { type: Number, required: true, default: 1, min: 1 },
    currency: { type: String, required: true, uppercase: true, trim: true },
    unitAmount: { type: Number, required: true, min: 0 },
    billingInterval: {
      type: String,
      required: true,
      enum: Object.values(BillingInterval),
      index: true,
    },
    intervalCount: { type: Number, required: true, default: 1, min: 1 },

    // Billing Period
    currentPeriodStart: { type: Date, required: true, index: true },
    currentPeriodEnd: { type: Date, required: true, index: true },
    trialStart: { type: Date },
    trialEnd: { type: Date, index: true },

    // Cancellation & Lifecycle
    cancelAtPeriodEnd: { type: Boolean, required: true, default: false, index: true },
    cancelAt: { type: Date, index: true },
    canceledAt: { type: Date },
    endedAt: { type: Date, index: true },
    cancellationReason: { type: String, trim: true },
    pausedAt: { type: Date },
    resumesAt: { type: Date },

    // Payment Tracking
    latestInvoiceId: { type: String, index: true },
    latestPaymentIntentId: { type: String, index: true },
    defaultPaymentMethodId: { type: String, index: true },

    metadata: { type: Schema.Types.Mixed, default: {} },
    syncedAt: { type: Date, required: true, default: Date.now, index: true },
  },
  {
    timestamps: true,
    collection: 'subscriptions',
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

// High-performance compound indexes for subscription management, renewals & workers
SubscriptionSchema.index({ userId: 1, status: 1 });
SubscriptionSchema.index({ stripeCustomerId: 1, status: 1 });
SubscriptionSchema.index({ planId: 1, status: 1 });
SubscriptionSchema.index({ status: 1, currentPeriodEnd: 1 }); // For expiration/renewal worker monitors
SubscriptionSchema.index({ status: 1, cancelAtPeriodEnd: 1 }); // For scheduled period-end cancellation sweeps
SubscriptionSchema.index({ status: 1, trialEnd: 1 }); // For trial conversion monitors

export const SubscriptionModel = mongoose.model<ISubscriptionDocument>(
  'Subscription',
  SubscriptionSchema
);

import mongoose, { Schema, Document } from 'mongoose';
import { ISubscriptionPrice } from '../types/subscription.types.js';
import { BillingInterval } from '../constants/subscription-enums.js';

export interface ISubscriptionPriceDocument extends Omit<ISubscriptionPrice, 'id'>, Document {
  id: string;
}

export const SubscriptionPriceSchema = new Schema<ISubscriptionPriceDocument>(
  {
    id: { type: String, required: true, unique: true, index: true },
    planId: { type: String, required: true, index: true },
    stripeProductId: { type: String, required: true, index: true },
    stripePriceId: { type: String, required: true, unique: true, index: true },
    currency: {
      type: String,
      required: true,
      uppercase: true,
      trim: true,
      default: 'USD',
      index: true,
    },
    unitAmount: { type: Number, required: true, min: 0 }, // Smallest currency unit (cents)
    billingInterval: {
      type: String,
      required: true,
      enum: Object.values(BillingInterval),
      index: true,
    },
    intervalCount: { type: Number, required: true, default: 1, min: 1 },
    trialDays: { type: Number, default: 0, min: 0 },
    active: { type: Boolean, required: true, default: true, index: true },
    isDefault: { type: Boolean, required: true, default: false },
    nickname: { type: String, trim: true },
    effectiveFrom: { type: Date, default: Date.now },
    effectiveUntil: { type: Date, sparse: true, index: true },
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  {
    timestamps: true,
    collection: 'subscription_prices',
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

// High-performance compound indexes for pricing catalog queries & plan resolution
SubscriptionPriceSchema.index({ planId: 1, active: 1, currency: 1 });
SubscriptionPriceSchema.index({ planId: 1, billingInterval: 1, intervalCount: 1, currency: 1, active: 1 });
SubscriptionPriceSchema.index({ stripeProductId: 1, active: 1 });

export const SubscriptionPriceModel = mongoose.model<ISubscriptionPriceDocument>(
  'SubscriptionPrice',
  SubscriptionPriceSchema
);

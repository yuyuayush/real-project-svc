import mongoose, { Schema, Document } from 'mongoose';
import { ISubscriptionChange } from '../types/subscription.types.js';
import {
  SubscriptionChangeType,
  SubscriptionChangeStatus,
  ProrationBehavior,
} from '../constants/subscription-enums.js';

export interface ISubscriptionChangeDocument extends Omit<ISubscriptionChange, 'id'>, Document {
  id: string;
}

export const SubscriptionChangeSchema = new Schema<ISubscriptionChangeDocument>(
  {
    id: { type: String, required: true, unique: true, index: true },
    userId: { type: String, required: true, index: true },
    subscriptionId: { type: String, required: true, index: true },
    previousPlanId: { type: String, index: true },
    newPlanId: { type: String, index: true },
    previousPriceId: { type: String, index: true },
    newPriceId: { type: String, index: true },
    changeType: {
      type: String,
      required: true,
      enum: Object.values(SubscriptionChangeType),
      index: true,
    },
    status: {
      type: String,
      required: true,
      enum: Object.values(SubscriptionChangeStatus),
      default: SubscriptionChangeStatus.PENDING,
      index: true,
    },
    prorationBehavior: {
      type: String,
      enum: Object.values(ProrationBehavior),
      default: ProrationBehavior.CREATE_PRORATIONS,
    },
    effectiveAt: { type: Date, required: true, index: true },
    requestedAt: { type: Date, required: true, default: Date.now, index: true },
    completedAt: { type: Date, index: true },
    failureReason: { type: String },
    stripeOperationId: { type: String, index: true },
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  {
    timestamps: true,
    collection: 'subscription_changes',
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

// High-performance compound indexes for lifecycle audit queries & scheduled job workers
SubscriptionChangeSchema.index({ subscriptionId: 1, createdAt: -1 });
SubscriptionChangeSchema.index({ userId: 1, createdAt: -1 });
SubscriptionChangeSchema.index({ status: 1, effectiveAt: 1 }); // For scheduled changes queue worker

export const SubscriptionChangeModel = mongoose.model<ISubscriptionChangeDocument>(
  'SubscriptionChange',
  SubscriptionChangeSchema
);

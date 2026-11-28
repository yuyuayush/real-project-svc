import mongoose, { Schema, Document } from 'mongoose';
import { ISubscriptionPlan, IPlanLimits, IPlanFeature } from '../types/subscription.types.js';

export interface ISubscriptionPlanDocument extends Omit<ISubscriptionPlan, 'id'>, Document {
  id: string;
}

const PlanLimitsSchema = new Schema<IPlanLimits>(
  {
    maxUsers: { type: Number, min: 1 },
    maxStorageBytes: { type: Number, min: 0 },
    apiCallsPerMonth: { type: Number, min: 0 },
    customDomains: { type: Number, min: 0 },
    teamWorkspaces: { type: Number, min: 0 },
    features: { type: Schema.Types.Mixed, default: {} },
  },
  { _id: false }
);

export const SubscriptionPlanSchema = new Schema<ISubscriptionPlanDocument>(
  {
    id: { type: String, required: true, unique: true, index: true },
    name: { type: String, required: true, trim: true },
    code: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      index: true,
    },
    description: { type: String, trim: true },
    features: {
      type: Schema.Types.Mixed,
      required: true,
      default: [],
    },
    limits: {
      type: PlanLimitsSchema,
      required: true,
      default: () => ({}),
    },
    active: { type: Boolean, required: true, default: true, index: true },
    isPublic: { type: Boolean, required: true, default: true, index: true },
    displayOrder: { type: Number, required: true, default: 0, index: true },
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  {
    timestamps: true,
    collection: 'subscription_plans',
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

// High-performance compound indexes
SubscriptionPlanSchema.index({ active: 1, isPublic: 1, displayOrder: 1 });
SubscriptionPlanSchema.index({ code: 1, active: 1 });

export const SubscriptionPlanModel = mongoose.model<ISubscriptionPlanDocument>(
  'SubscriptionPlan',
  SubscriptionPlanSchema
);

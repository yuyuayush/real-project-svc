import mongoose, { Schema, Document } from 'mongoose';
import { IBillingWebhookEvent } from '../types/subscription.types.js';
import { BillingWebhookStatus } from '../constants/subscription-enums.js';

export interface IBillingWebhookEventDocument extends Omit<IBillingWebhookEvent, 'id'>, Document {
  id: string;
}

export const BillingWebhookEventSchema = new Schema<IBillingWebhookEventDocument>(
  {
    id: { type: String, required: true, unique: true, index: true },
    stripeEventId: { type: String, required: true, unique: true, index: true },
    eventType: { type: String, required: true, index: true },
    objectId: { type: String, index: true },
    processingStatus: {
      type: String,
      required: true,
      enum: Object.values(BillingWebhookStatus),
      default: BillingWebhookStatus.RECEIVED,
      index: true,
    },
    attempts: { type: Number, required: true, default: 0 },
    lastAttemptAt: { type: Date },
    processedAt: { type: Date, index: true },
    errorMessage: { type: String },
    payload: { type: Schema.Types.Mixed }, // Store sanitized event payload
  },
  {
    timestamps: true,
    collection: 'billing_webhook_events',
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

// High-performance compound indexes for concurrency deduplication & BullMQ reconciliation
BillingWebhookEventSchema.index({ processingStatus: 1, createdAt: 1 });
BillingWebhookEventSchema.index({ eventType: 1, objectId: 1 });
// 30-day automatic data retention TTL policy
BillingWebhookEventSchema.index({ createdAt: 1 }, { expireAfterSeconds: 30 * 24 * 60 * 60 });

export const BillingWebhookEventModel = mongoose.model<IBillingWebhookEventDocument>(
  'BillingWebhookEvent',
  BillingWebhookEventSchema
);

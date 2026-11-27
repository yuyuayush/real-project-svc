import mongoose, { Schema, Document } from 'mongoose';

export interface IWebhookEvent {
  eventId: string;
  eventType: string;
  createdAt: Date;
}

export interface IWebhookEventDocument extends IWebhookEvent, Document {}

const WebhookEventSchema = new Schema<IWebhookEventDocument>(
  {
    eventId: { type: String, required: true, unique: true, index: true },
    eventType: { type: String, required: true },
    createdAt: {
      type: Date,
      default: Date.now,
      expires: 60 * 60 * 48, // Automatically expire & clean up after 48 hours (TTL index)
    },
  },
  {
    timestamps: true,
    collection: 'processed_webhook_events',
    toJSON: {
      transform(_doc, ret) {
        delete (ret as Record<string, unknown>)._id;
        delete (ret as Record<string, unknown>).__v;
        return ret;
      },
    },
  }
);

export const WebhookEventModel = mongoose.model<IWebhookEventDocument>(
  'ProcessedWebhookEvent',
  WebhookEventSchema
);

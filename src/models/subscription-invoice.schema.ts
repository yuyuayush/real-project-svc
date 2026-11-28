import mongoose, { Schema, Document } from 'mongoose';
import { ISubscriptionInvoice, ISubscriptionInvoiceLineItem } from '../types/subscription.types.js';
import { SubscriptionInvoiceStatus } from '../constants/subscription-enums.js';

export interface ISubscriptionInvoiceDocument extends Omit<ISubscriptionInvoice, 'id'>, Document {
  id: string;
}

const InvoiceLineItemSchema = new Schema<ISubscriptionInvoiceLineItem>(
  {
    id: { type: String },
    stripeLineItemId: { type: String },
    description: { type: String, required: true },
    amount: { type: Number, required: true },
    currency: { type: String, required: true, uppercase: true },
    quantity: { type: Number, required: true, default: 1 },
    unitAmount: { type: Number, required: true },
    stripePriceId: { type: String },
    proration: { type: Boolean, default: false },
    periodStart: { type: Date },
    periodEnd: { type: Date },
  },
  { _id: false }
);

export const SubscriptionInvoiceSchema = new Schema<ISubscriptionInvoiceDocument>(
  {
    id: { type: String, required: true, unique: true, index: true },
    userId: { type: String, required: true, index: true },
    billingCustomerId: { type: String, index: true },
    subscriptionId: { type: String, index: true },
    stripeInvoiceId: { type: String, required: true, unique: true, index: true },
    stripeCustomerId: { type: String, required: true, index: true },
    stripeSubscriptionId: { type: String, index: true },
    invoiceNumber: { type: String, index: true },
    status: {
      type: String,
      required: true,
      enum: Object.values(SubscriptionInvoiceStatus),
      default: SubscriptionInvoiceStatus.DRAFT,
      index: true,
    },
    currency: { type: String, required: true, uppercase: true, trim: true },
    subtotal: { type: Number, required: true },
    total: { type: Number, required: true },
    amountPaid: { type: Number, required: true, default: 0 },
    amountDue: { type: Number, required: true, default: 0 },
    amountRemaining: { type: Number, required: true, default: 0 },
    tax: { type: Number, default: 0 },
    discount: { type: Number, default: 0 },
    billingReason: { type: String, index: true },
    invoicePdfUrl: { type: String },
    hostedInvoiceUrl: { type: String },
    periodStart: { type: Date, required: true },
    periodEnd: { type: Date, required: true },
    dueDate: { type: Date },
    paidAt: { type: Date, index: true },
    attemptCount: { type: Number, default: 0 },
    nextPaymentAttempt: { type: Date, index: true },
    lines: [InvoiceLineItemSchema],
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  {
    timestamps: true,
    collection: 'subscription_invoices',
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

// High-performance compound indexes for pagination, financial auditing & recovery
SubscriptionInvoiceSchema.index({ userId: 1, createdAt: -1 });
SubscriptionInvoiceSchema.index({ subscriptionId: 1, createdAt: -1 });
SubscriptionInvoiceSchema.index({ stripeSubscriptionId: 1, status: 1 });
SubscriptionInvoiceSchema.index({ status: 1, nextPaymentAttempt: 1 }); // Dunning & failed invoice retries

export const SubscriptionInvoiceModel = mongoose.model<ISubscriptionInvoiceDocument>(
  'SubscriptionInvoice',
  SubscriptionInvoiceSchema
);

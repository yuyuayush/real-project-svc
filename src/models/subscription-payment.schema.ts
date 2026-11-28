import mongoose, { Schema, Document } from 'mongoose';
import { ISubscriptionPayment, IPaymentMethodDetails } from '../types/subscription.types.js';
import { SubscriptionPaymentStatus } from '../constants/subscription-enums.js';

export interface ISubscriptionPaymentDocument extends Omit<ISubscriptionPayment, 'id'>, Document {
  id: string;
}

const PaymentMethodDetailsSchema = new Schema<IPaymentMethodDetails>(
  {
    brand: { type: String, trim: true },
    last4: { type: String, trim: true },
    expMonth: { type: Number },
    expYear: { type: Number },
    funding: { type: String, trim: true },
    country: { type: String, trim: true },
  },
  { _id: false }
);

export const SubscriptionPaymentSchema = new Schema<ISubscriptionPaymentDocument>(
  {
    id: { type: String, required: true, unique: true, index: true },
    userId: { type: String, required: true, index: true },
    billingCustomerId: { type: String, index: true },
    subscriptionId: { type: String, index: true },
    invoiceId: { type: String, index: true },
    stripePaymentIntentId: { type: String, index: true },
    stripeChargeId: { type: String, unique: true, sparse: true, index: true },
    stripeCustomerId: { type: String, required: true, index: true },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, required: true, uppercase: true, trim: true },
    status: {
      type: String,
      required: true,
      enum: Object.values(SubscriptionPaymentStatus),
      default: SubscriptionPaymentStatus.PENDING,
      index: true,
    },
    paymentMethodType: { type: String, default: 'card' },
    paymentMethodDetails: { type: PaymentMethodDetailsSchema },
    failureCode: { type: String },
    failureMessage: { type: String },
    paidAt: { type: Date, index: true },
    refundedAmount: { type: Number, required: true, default: 0, min: 0 },
    receiptUrl: { type: String },
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  {
    timestamps: true,
    collection: 'subscription_payments',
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

// High-performance compound indexes for payment ledger queries & idempotency
SubscriptionPaymentSchema.index({ userId: 1, createdAt: -1 });
SubscriptionPaymentSchema.index({ subscriptionId: 1, status: 1 });
SubscriptionPaymentSchema.index({ invoiceId: 1, status: 1 });
SubscriptionPaymentSchema.index({ stripePaymentIntentId: 1, status: 1 });

export const SubscriptionPaymentModel = mongoose.model<ISubscriptionPaymentDocument>(
  'SubscriptionPayment',
  SubscriptionPaymentSchema
);

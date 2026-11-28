import mongoose, { Schema, Document } from 'mongoose';
import { IBillingCustomer, IBillingAddress } from '../types/subscription.types.js';
import { TaxExemptionStatus } from '../constants/subscription-enums.js';

export interface IBillingCustomerDocument extends Omit<IBillingCustomer, 'id'>, Document {
  id: string;
}

const BillingAddressSchema = new Schema<IBillingAddress>(
  {
    line1: { type: String, required: true, trim: true },
    line2: { type: String, trim: true },
    city: { type: String, required: true, trim: true },
    state: { type: String, trim: true },
    postalCode: { type: String, required: true, trim: true },
    country: { type: String, required: true, uppercase: true, trim: true },
  },
  { _id: false }
);

const TaxIdSchema = new Schema(
  {
    type: { type: String, required: true, trim: true },
    value: { type: String, required: true, trim: true },
    verificationStatus: {
      type: String,
      enum: ['verified', 'pending', 'unverified'],
      default: 'unverified',
    },
  },
  { _id: false }
);

export const BillingCustomerSchema = new Schema<IBillingCustomerDocument>(
  {
    id: { type: String, required: true, unique: true, index: true },
    userId: { type: String, required: true, index: true },
    stripeCustomerId: { type: String, required: true, unique: true, index: true },
    email: {
      type: String,
      required: true,
      lowercase: true,
      trim: true,
      index: true,
    },
    name: { type: String, trim: true },
    phone: { type: String, trim: true },
    currency: { type: String, uppercase: true, trim: true, default: 'USD' },
    billingAddress: { type: BillingAddressSchema },
    taxInfo: {
      taxExemption: {
        type: String,
        enum: Object.values(TaxExemptionStatus),
        default: TaxExemptionStatus.NONE,
      },
      taxIds: [TaxIdSchema],
    },
    balance: { type: Number, default: 0 }, // In cents (negative indicates credit)
    delinquent: { type: Boolean, default: false, index: true },
    defaultPaymentMethodId: { type: String, sparse: true, index: true },
    isDefault: { type: Boolean, default: true, index: true },
    metadata: { type: Schema.Types.Mixed, default: {} },
  },
  {
    timestamps: true,
    collection: 'billing_customers',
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
BillingCustomerSchema.index({ userId: 1, isDefault: 1 });
BillingCustomerSchema.index({ userId: 1, stripeCustomerId: 1 }, { unique: true });

export const BillingCustomerModel = mongoose.model<IBillingCustomerDocument>(
  'BillingCustomer',
  BillingCustomerSchema
);

import mongoose, { Schema, Document } from 'mongoose';
import { IInvoice } from '../types/index.js';
import { InvoiceStatus, PaymentStatus } from '../constants/index.js';

export interface IInvoiceDocument extends Omit<IInvoice, 'id'>, Document {
  id: string;
}

const InvoiceItemSnapshotSchema = new Schema(
  {
    productId: { type: String, required: true },
    variantId: { type: String },
    sku: { type: String },
    name: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    quantity: { type: Number, required: true, min: 1 },
    unitPrice: { type: Number, required: true, min: 0 },
    taxAmount: { type: Number, default: 0, min: 0 },
    discountAmount: { type: Number, default: 0, min: 0 },
    totalPrice: { type: Number, required: true, min: 0 },
    image: { type: String },
    variantSnapshot: { type: Schema.Types.Mixed },
  },
  { _id: false }
);

const InvoiceAddressSnapshotSchema = new Schema(
  {
    fullName: { type: String, required: true, trim: true },
    phone: { type: String, trim: true },
    line1: { type: String, required: true, trim: true },
    line2: { type: String, trim: true },
    city: { type: String, required: true, trim: true },
    state: { type: String, trim: true },
    postalCode: { type: String, required: true, trim: true },
    country: { type: String, required: true, trim: true },
  },
  { _id: false }
);

const SellerSnapshotSchema = new Schema(
  {
    companyName: { type: String, required: true, trim: true },
    taxId: { type: String, trim: true },
    email: { type: String, required: true, trim: true },
    phone: { type: String, trim: true },
    address: {
      line1: { type: String, required: true, trim: true },
      line2: { type: String, trim: true },
      city: { type: String, required: true, trim: true },
      state: { type: String, trim: true },
      postalCode: { type: String, required: true, trim: true },
      country: { type: String, required: true, trim: true },
    },
  },
  { _id: false }
);

const InvoiceSchema = new Schema<IInvoiceDocument>(
  {
    id: { type: String, required: true, unique: true, index: true },
    invoiceNumber: { type: String, required: true, unique: true, index: true },
    orderId: { type: String, required: true, unique: true, index: true },
    orderNumber: { type: String, index: true },
    userId: { type: String, required: true, index: true },
    invoiceStatus: {
      type: String,
      required: true,
      enum: Object.values(InvoiceStatus),
      default: InvoiceStatus.ISSUED,
      index: true,
    },
    issuedAt: { type: Date, required: true, default: Date.now },
    paidAt: { type: Date },
    dueDate: { type: Date },
    billingAddress: { type: InvoiceAddressSnapshotSchema, required: true },
    shippingAddress: { type: InvoiceAddressSnapshotSchema, required: true },
    sellerDetails: { type: SellerSnapshotSchema, required: true },
    items: { type: [InvoiceItemSnapshotSchema], required: true },
    subtotal: { type: Number, required: true, min: 0 },
    discount: { type: Number, default: 0, min: 0 },
    shippingCharges: { type: Number, default: 0, min: 0 },
    taxAmount: { type: Number, default: 0, min: 0 },
    totalAmount: { type: Number, required: true, min: 0 },
    currency: { type: String, required: true, uppercase: true, default: 'USD' },
    paymentMethod: { type: String, trim: true },
    paymentStatus: { type: String, required: true, default: PaymentStatus.PAID },
    stripePaymentIntentId: { type: String, index: true, sparse: true },
    stripeChargeId: { type: String, index: true, sparse: true },
    pdfUrl: { type: String },
    pdfPath: { type: String },
    storageKey: { type: String },
    pdfGeneratedAt: { type: Date },
    notes: { type: String, trim: true },
  },
  {
    timestamps: true,
    collection: 'invoices',
    toJSON: {
      transform(_doc, ret) {
        delete (ret as Record<string, unknown>)._id;
        delete (ret as Record<string, unknown>).__v;
        return ret;
      },
    },
  }
);

InvoiceSchema.index({ userId: 1, createdAt: -1 });

export const InvoiceModel = mongoose.model<IInvoiceDocument>('Invoice', InvoiceSchema);

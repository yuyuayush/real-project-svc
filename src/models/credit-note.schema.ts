import mongoose, { Schema, Document } from 'mongoose';
import { ICreditNote } from '../types/index.js';
import { CreditNoteStatus } from '../constants/index.js';

export interface ICreditNoteDocument extends Omit<ICreditNote, 'id'>, Document {
  id: string;
}

const CreditNoteSchema = new Schema<ICreditNoteDocument>(
  {
    id: { type: String, required: true, unique: true, index: true },
    creditNoteNumber: { type: String, required: true, unique: true, index: true },
    invoiceId: { type: String, required: true, index: true },
    invoiceNumber: { type: String, required: true },
    orderId: { type: String, required: true, index: true },
    orderNumber: { type: String },
    userId: { type: String, required: true, index: true },
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, required: true, uppercase: true },
    reason: { type: String, trim: true },
    stripeRefundId: { type: String, index: true, sparse: true },
    issuedAt: { type: Date, required: true, default: Date.now },
    status: {
      type: String,
      required: true,
      enum: Object.values(CreditNoteStatus),
      default: CreditNoteStatus.ISSUED,
    },
  },
  {
    timestamps: true,
    collection: 'credit_notes',
    toJSON: {
      transform(_doc, ret) {
        delete (ret as Record<string, unknown>)._id;
        delete (ret as Record<string, unknown>).__v;
        return ret;
      },
    },
  }
);

CreditNoteSchema.index({ userId: 1, createdAt: -1 });

export const CreditNoteModel = mongoose.model<ICreditNoteDocument>('CreditNote', CreditNoteSchema);

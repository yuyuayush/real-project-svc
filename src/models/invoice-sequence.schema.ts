import mongoose, { Schema, Document } from 'mongoose';

export interface IInvoiceSequenceDocument extends Document {
  key: string;
  seq: number;
  updatedAt: Date;
}

const InvoiceSequenceSchema = new Schema<IInvoiceSequenceDocument>(
  {
    key: { type: String, required: true, unique: true, index: true },
    seq: { type: Number, required: true, default: 0 },
  },
  {
    timestamps: true,
    collection: 'invoice_sequences',
  }
);

export const InvoiceSequenceModel = mongoose.model<IInvoiceSequenceDocument>(
  'InvoiceSequence',
  InvoiceSequenceSchema
);

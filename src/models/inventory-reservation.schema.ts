import mongoose, { Schema, Document } from 'mongoose';
import {
  InventoryReservationStatus,
  IInventoryReservation,
  IReservedItem,
} from '../types/inventory.types.js';

export interface IInventoryReservationDocument
  extends Omit<IInventoryReservation, 'id'>,
    Document {
  id: string;
  reservationId?: string;
}

const ReservedItemSchema = new Schema<IReservedItem>(
  {
    productId: { type: String, required: true },
    variantId: { type: String, required: true },
    sku: { type: String, required: true },
    name: { type: String, required: true },
    quantity: { type: Number, required: true, min: 1 },
    unitPrice: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

export const InventoryReservationSchema = new Schema<IInventoryReservationDocument>(
  {
    id: { type: String, required: true, unique: true, index: true },
    reservationId: { type: String, unique: true, sparse: true, index: true },
    orderId: { type: String, required: true, unique: true, index: true },
    userId: { type: String, required: true, index: true },
    cartFingerprint: { type: String, required: true, index: true },
    paymentIntentId: { type: String, index: true, sparse: true },
    stripeSessionId: { type: String, index: true, sparse: true },
    status: {
      type: String,
      enum: [
        'ACTIVE',
        'COMMITTED',
        'EXPIRED',
        'CANCELLED',
        'RESERVED',
        'RELEASED',
      ],
      default: 'ACTIVE',
      required: true,
      index: true,
    } as any,
    items: { type: [ReservedItemSchema], required: true },
    expiresAt: { type: Date, required: true, index: true },
    committedAt: { type: Date },
    expiredAt: { type: Date },
    releasedAt: { type: Date },
    releaseReason: { type: String },
    metadata: { type: Schema.Types.Mixed },
  },
  {
    timestamps: true,
    collection: 'inventoryreservations',
    toJSON: {
      virtuals: true,
      transform: (_doc, ret: any) => {
        ret.reservationId = ret.reservationId || ret.id;
        delete ret._id;
        delete ret.__v;
        return ret;
      },
    },
  }
);

// Fast compound indexes for expiration scans & reconciliation queries
InventoryReservationSchema.index({ status: 1, expiresAt: 1 });
InventoryReservationSchema.index({ orderId: 1, status: 1 });

/**
 * State Transition Guard
 */
InventoryReservationSchema.pre('save', function (this: any, next) {
  if (!this.reservationId && this.id) {
    this.reservationId = this.id;
  }

  if (this.isModified('status')) {
    const current = this.status;
    if (current === 'RESERVED') {
      this.status = 'ACTIVE';
    }
  }
  next();
});

export const InventoryReservationModel =
  (mongoose.models.InventoryReservation as mongoose.Model<IInventoryReservationDocument>) ||
  mongoose.model<IInventoryReservationDocument>(
    'InventoryReservation',
    InventoryReservationSchema,
    'inventoryreservations'
  );

export default InventoryReservationModel;

import mongoose, { Schema, Document } from 'mongoose';
import { ReservationStatus, ICheckoutReservation } from '../types/reservation.types.js';

export interface ICheckoutReservationDocument
  extends Omit<ICheckoutReservation, 'id'>,
    Document {
  id: string;
}

export const CheckoutReservationSchema = new Schema<ICheckoutReservationDocument>(
  {
    userId: { type: String, required: true, index: true },
    cartFingerprint: { type: String, required: true, index: true },
    status: {
      type: String,
      enum: Object.values(ReservationStatus),
      default: ReservationStatus.LOCKED,
      required: true,
      index: true,
    },
    lockToken: { type: String, required: true, index: true },
    expiresAt: { type: Date, required: true, index: true },
    orderId: { type: String, index: true, sparse: true },
    stripeSessionId: { type: String, index: true, sparse: true },
    metadata: { type: Schema.Types.Mixed },
  },
  {
    timestamps: true,
    collection: 'checkout_reservations',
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

// Atomic concurrency protection: Only ONE reservation can be in LOCKED status for the same user & cart fingerprint
// Once completed or released, status changes, allowing future checkout attempts without blocking
CheckoutReservationSchema.index(
  { userId: 1, cartFingerprint: 1 },
  {
    unique: true,
    partialFilterExpression: { status: ReservationStatus.LOCKED },
    name: 'uniq_active_checkout_reservation',
  }
);

// Fast compound lookup for active reservation status checks
CheckoutReservationSchema.index({ userId: 1, cartFingerprint: 1, status: 1, expiresAt: 1 });

// TTL index to automatically purge old reservation records after 7 days
CheckoutReservationSchema.index(
  { expiresAt: 1 },
  {
    expireAfterSeconds: 60 * 60 * 24 * 7,
    name: 'ttl_checkout_reservation_cleanup',
  }
);

export const CheckoutReservationModel = mongoose.model<ICheckoutReservationDocument>(
  'CheckoutReservation',
  CheckoutReservationSchema
);

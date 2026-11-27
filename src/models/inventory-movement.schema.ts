import mongoose, { Schema, Document } from 'mongoose';
import { IInventoryMovement, InventoryMovementType } from '../types/inventory.types.js';

export interface IInventoryMovementDocument
  extends Omit<IInventoryMovement, 'id'>,
    Document {
  id: string;
}

export const InventoryMovementSchema = new Schema<IInventoryMovementDocument>(
  {
    id: { type: String, required: true, unique: true, index: true },
    inventory: { type: Schema.Types.ObjectId, ref: 'Inventory', index: true },
    productId: { type: String, index: true },
    variantId: { type: String, required: true, index: true },
    sku: { type: String, required: true, index: true },
    operationId: { type: String, index: true, sparse: true },
    type: {
      type: String,
      enum: [
        'STOCK_RECEIVED',
        'STOCK_RESERVED',
        'RESERVATION_RELEASED',
        'STOCK_COMMITTED',
        'STOCK_ADJUSTED',
      ],
      index: true,
    },
    movementType: {
      type: String,
      enum: [
        'STOCK_RECEIVED',
        'STOCK_RESERVED',
        'RESERVATION_RELEASED',
        'STOCK_COMMITTED',
        'STOCK_ADJUSTED',
        // Support legacy values
        'RESERVATION_CREATED',
        'SALE_COMMITTED',
        'RESTOCK',
      ],
      required: true,
      index: true,
    },
    quantity: { type: Number, required: true, min: 1 },
    orderId: { type: String, index: true, sparse: true },
    reservationId: { type: String, index: true, sparse: true },
    referenceType: { type: String, required: true, index: true },
    referenceId: { type: String, required: true, index: true },
    idempotencyKey: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    previousOnHand: { type: Number },
    newOnHand: { type: Number },
    previousReserved: { type: Number },
    newReserved: { type: Number },
    previousCommitted: { type: Number },
    newCommitted: { type: Number },
    reason: { type: String },
    performedBy: { type: String },
    metadata: { type: Schema.Types.Mixed },
  },
  {
    timestamps: { createdAt: true, updatedAt: false }, // Immutable append-only ledger
    collection: 'inventorymovements',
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

// Compound and audit indexes
InventoryMovementSchema.index({ variantId: 1, createdAt: -1 });
InventoryMovementSchema.index({ referenceId: 1, movementType: 1 });
InventoryMovementSchema.index({ orderId: 1, movementType: 1 });
InventoryMovementSchema.index({ reservationId: 1, movementType: 1 });

// Ensure operationId and movementType synchronization before save
InventoryMovementSchema.pre('save', function (this: any, next) {
  if (!this.operationId && this.idempotencyKey) {
    this.operationId = this.idempotencyKey;
  }
  if (!this.idempotencyKey && this.operationId) {
    this.idempotencyKey = this.operationId;
  }
  if (!this.type && this.movementType) {
    this.type = this.movementType;
  }
  if (!this.movementType && this.type) {
    this.movementType = this.type;
  }
  next();
});

// Strict Immutability Guards: prevent in-place mutation or deletion of movement records
InventoryMovementSchema.pre('updateOne', function (next) {
  next(new Error('Immutable movement record violation: updates are strictly disallowed on inventory movements'));
});
InventoryMovementSchema.pre('updateMany', function (next) {
  next(new Error('Immutable movement record violation: updates are strictly disallowed on inventory movements'));
});
InventoryMovementSchema.pre('findOneAndUpdate', function (next) {
  next(new Error('Immutable movement record violation: updates are strictly disallowed on inventory movements'));
});
InventoryMovementSchema.pre('deleteOne', function (next) {
  next(new Error('Immutable movement record violation: deletions are strictly disallowed on inventory movements'));
});
InventoryMovementSchema.pre('deleteMany', function (next) {
  next(new Error('Immutable movement record violation: deletions are strictly disallowed on inventory movements'));
});
InventoryMovementSchema.pre('findOneAndDelete', function (next) {
  next(new Error('Immutable movement record violation: deletions are strictly disallowed on inventory movements'));
});

export const InventoryMovementModel =
  (mongoose.models.InventoryMovement as mongoose.Model<IInventoryMovementDocument>) ||
  mongoose.model<IInventoryMovementDocument>(
    'InventoryMovement',
    InventoryMovementSchema,
    'inventorymovements'
  );

export default InventoryMovementModel;

// Backward compatibility export alias
export const InventoryLedgerModel = InventoryMovementModel;
export const InventoryLedgerSchema = InventoryMovementSchema;

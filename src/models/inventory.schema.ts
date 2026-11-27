import mongoose, { Schema, Document, Types } from 'mongoose';
import { IInventory, InventoryStatus } from '../types/inventory.types.js';

export interface IInventoryDocument
  extends Omit<IInventory, '_id' | 'id' | 'availableQuantity' | 'status'>,
    Document {
  _id: Types.ObjectId;
  id: string;
  availableQuantity: number;
  status: InventoryStatus;
}

export const InventorySchema = new Schema<IInventoryDocument>(
  {
    id: { type: String, required: true, unique: true, index: true },
    variant: {
      type: Schema.Types.ObjectId,
      ref: 'ProductVariant',
      required: true,
      unique: true,
      index: true,
    },
    variantId: { type: String, required: true, index: true },
    productId: { type: String, index: true },
    sku: {
      type: String,
      required: true,
      unique: true,
      uppercase: true,
      trim: true,
      index: true,
    },
    quantityOnHand: {
      type: Number,
      required: true,
      default: 0,
      min: [0, 'quantityOnHand cannot be negative'],
    },
    quantityReserved: {
      type: Number,
      required: true,
      default: 0,
      min: [0, 'quantityReserved cannot be negative'],
    },
    quantityCommitted: {
      type: Number,
      required: true,
      default: 0,
      min: [0, 'quantityCommitted cannot be negative'],
    },
    lowStockThreshold: { type: Number, default: 5, min: 0 },
    isActive: { type: Boolean, default: true, index: true },
  },
  {
    timestamps: true,
    collection: 'inventories',
    toJSON: {
      virtuals: true,
      transform: (_doc, ret) => {
        ret.id = ret.id || (ret._id as any)?.toString();
        delete (ret as Record<string, unknown>)._id;
        delete (ret as Record<string, unknown>).__v;
        return ret;
      },
    },
  }
);

// Virtual: availableQuantity = quantityOnHand - quantityReserved - quantityCommitted
InventorySchema.virtual('availableQuantity').get(function () {
  const onHand = typeof this.quantityOnHand === 'number' ? this.quantityOnHand : 0;
  const reserved = typeof this.quantityReserved === 'number' ? this.quantityReserved : 0;
  const committed = typeof this.quantityCommitted === 'number' ? this.quantityCommitted : 0;
  return Math.max(0, onHand - reserved - committed);
});

// Backward compatibility virtuals
InventorySchema.virtual('stockOnHand').get(function () {
  return this.quantityOnHand;
});
InventorySchema.virtual('reservedStock').get(function () {
  return this.quantityReserved;
});
InventorySchema.virtual('soldQuantity').get(function () {
  return this.quantityCommitted;
});
InventorySchema.virtual('availableStock').get(function () {
  const onHand = typeof this.quantityOnHand === 'number' ? this.quantityOnHand : 0;
  const reserved = typeof this.quantityReserved === 'number' ? this.quantityReserved : 0;
  const committed = typeof this.quantityCommitted === 'number' ? this.quantityCommitted : 0;
  return Math.max(0, onHand - reserved - committed);
});

// Virtual: Inventory Status (IN_STOCK, LOW_STOCK, OUT_OF_STOCK)
InventorySchema.virtual('status').get(function (): InventoryStatus {
  const available = (this as any).availableQuantity;
  if (available <= 0) {
    return 'OUT_OF_STOCK';
  }
  if (available <= (this.lowStockThreshold || 5)) {
    return 'LOW_STOCK';
  }
  return 'IN_STOCK';
});

// Pre-save invariant check
InventorySchema.pre('save', function (next) {
  if (this.quantityOnHand < 0) {
    return next(new Error('Invariant violation: quantityOnHand cannot be negative'));
  }
  if (this.quantityReserved < 0) {
    return next(new Error('Invariant violation: quantityReserved cannot be negative'));
  }
  if (this.quantityCommitted < 0) {
    return next(new Error('Invariant violation: quantityCommitted cannot be negative'));
  }
  if (this.quantityReserved + this.quantityCommitted > this.quantityOnHand) {
    return next(
      new Error(
        `Invariant violation: (quantityReserved: ${this.quantityReserved} + quantityCommitted: ${this.quantityCommitted}) cannot exceed quantityOnHand: ${this.quantityOnHand}`
      )
    );
  }
  next();
});

// Compound indexes
InventorySchema.index({ variant: 1, isActive: 1 });
InventorySchema.index({ sku: 1, isActive: 1 });
InventorySchema.index({ productId: 1, isActive: 1 });

export const InventoryModel =
  (mongoose.models.Inventory as mongoose.Model<IInventoryDocument>) ||
  mongoose.model<IInventoryDocument>('Inventory', InventorySchema, 'inventories');

export default InventoryModel;

// Backward compatibility export alias
export const InventoryItemModel = InventoryModel;
export const InventoryItemSchema = InventorySchema;

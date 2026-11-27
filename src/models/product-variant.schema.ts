import mongoose, { Schema, Document, Types } from 'mongoose';
import { IProductVariant, VariantStatus } from '../types/product-variant.types.js';

export interface IProductVariantDocument
  extends Omit<IProductVariant, '_id' | 'id'>,
    Document {
  _id: Types.ObjectId;
  id: string;
}

export const ProductVariantSchema = new Schema<IProductVariantDocument>(
  {
    id: { type: String, required: true, unique: true, index: true },
    product: {
      type: Schema.Types.ObjectId,
      ref: 'Product',
      required: true,
      index: true,
    },
    productId: { type: String, index: true },
    sku: {
      type: String,
      required: true,
      unique: true,
      trim: true,
      uppercase: true,
      index: true,
    },
    title: { type: String, required: true, trim: true },
    attributes: {
      type: Schema.Types.Mixed,
      default: {},
    },
    price: { type: Number, required: true, min: 0 },
    compareAtPrice: { type: Number, min: 0 },
    currency: { type: String, default: 'USD', uppercase: true, trim: true },
    barcode: { type: String, trim: true },
    weight: { type: Number, min: 0 },
    dimensions: {
      length: { type: Number, min: 0 },
      width: { type: Number, min: 0 },
      height: { type: Number, min: 0 },
      unit: { type: String, default: 'cm' },
    },
    images: { type: [String], default: [] },
    status: {
      type: String,
      enum: ['ACTIVE', 'INACTIVE'],
      default: 'ACTIVE',
      index: true,
    },
    isDefault: { type: Boolean, default: false, index: true },
  },
  {
    timestamps: true,
    collection: 'productvariants',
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

// Compound indexes for fast product variant lookups and preventing duplicate attribute sets
ProductVariantSchema.index({ product: 1, sku: 1 }, { unique: true });
ProductVariantSchema.index({ product: 1, status: 1 });
ProductVariantSchema.index({ sku: 1, status: 1 });

export const ProductVariantModel =
  (mongoose.models.ProductVariant as mongoose.Model<IProductVariantDocument>) ||
  mongoose.model<IProductVariantDocument>(
    'ProductVariant',
    ProductVariantSchema,
    'productvariants'
  );

export default ProductVariantModel;

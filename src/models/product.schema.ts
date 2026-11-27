import mongoose, { Schema, Document, Types } from 'mongoose';
import { IProduct, ProductType, ProductStatus } from '../types/product.types.js';

export interface IProductDocument extends Omit<IProduct, '_id' | 'id'>, Document {
  _id: Types.ObjectId;
  id: string;
}

const ProductAttributeSchema = new Schema(
  {
    name: { type: String, required: true, trim: true },
    values: { type: [String], required: true },
  },
  { _id: false }
);

export const ProductSchema = new Schema<IProductDocument>(
  {
    id: { type: String, required: true, unique: true, index: true },
    name: { type: String, required: true, trim: true },
    slug: {
      type: String,
      trim: true,
      lowercase: true,
      index: true,
      sparse: true,
    },
    shortDescription: { type: String, trim: true },
    description: { type: String, trim: true },
    category: {
      type: Schema.Types.Mixed, // Supports ObjectId ref to Category or string slug
      ref: 'Category',
      index: true,
    },
    brand: { type: String, trim: true, index: true },
    images: { type: [String], default: [] },
    productType: {
      type: String,
      enum: ['SIMPLE', 'VARIABLE'],
      default: 'SIMPLE',
      index: true,
    },
    status: {
      type: String,
      enum: ['DRAFT', 'ACTIVE', 'INACTIVE', 'ARCHIVED'],
      default: 'ACTIVE',
      index: true,
    },
    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },
    attributes: {
      type: [ProductAttributeSchema],
      default: [],
    },

    // Legacy fields maintained for backward compatibility with existing catalog & orders
    price: { type: Number, required: true, min: 0 },
    originalPrice: { type: Number, min: 0 },
    rating: { type: Number, default: 4.5 },
    reviewCount: { type: Number, default: 0 },
    badge: { type: String, trim: true },
    features: { type: [String], default: [] },
    imageUrl: { type: String, trim: true },
    inStock: { type: Boolean, default: true, index: true },
    stockCount: { type: Number, required: true, default: 50, min: 0 },
    deliveryDate: { type: String, trim: true },
    tagline: { type: String, trim: true },
  },
  {
    timestamps: true,
    collection: 'products',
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

// Virtual reference to child variants
ProductSchema.virtual('variants', {
  ref: 'ProductVariant',
  localField: '_id',
  foreignField: 'product',
});

// Indexes for fast catalog browsing, search & filtering
ProductSchema.index({ category: 1, inStock: 1, status: 1 });
ProductSchema.index({ status: 1, productType: 1 });
ProductSchema.index({ isDeleted: 1, status: 1 });
ProductSchema.index({ name: 'text', description: 'text', brand: 'text' });

// Auto-generate slug before saving if not present
ProductSchema.pre('save', function (next) {
  if (!this.slug && this.name) {
    this.slug = this.name
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }
  next();
});

export const ProductModel =
  (mongoose.models.Product as mongoose.Model<IProductDocument>) ||
  mongoose.model<IProductDocument>('Product', ProductSchema, 'products');

export default ProductModel;

import mongoose, { Schema, Document } from 'mongoose';
import { ICart, ICartItem } from '../types/cart.types.js';

export interface ICartDocument extends Omit<ICart, 'id'>, Document {
  id: string;
}

const CartProductSchema = new Schema(
  {
    id: { type: String, required: true },
    name: { type: String, required: true, trim: true },
    price: { type: Number, required: true },
    description: { type: String },
    category: { type: String },
    badge: { type: String },
    imageUrl: { type: String },
    rating: { type: Number },
    reviewCount: { type: Number },
    inStock: { type: Boolean, default: true },
    stockCount: { type: Number },
    isPrime: { type: Boolean, default: true },
    variantId: { type: String },
    variantSku: { type: String },
    variantTitle: { type: String },
    attributes: { type: Schema.Types.Mixed },
    compareAtPrice: { type: Number },
  },
  { _id: false }
);

const CartItemSchema = new Schema(
  {
    productId: { type: String, required: true },
    variantId: { type: String },
    quantity: { type: Number, required: true, min: 1, default: 1 },
    selected: { type: Boolean, default: true },
    product: { type: CartProductSchema, required: true },
  },
  { _id: false }
);

const CartSchema = new Schema<ICartDocument>(
  {
    id: { type: String, required: true, unique: true, index: true },
    userId: { type: String, required: true, unique: true, index: true },
    user: { type: Schema.Types.ObjectId, ref: 'User' },
    items: { type: [CartItemSchema], default: [] },
    savedItems: { type: [CartItemSchema], default: [] },
    subtotal: { type: Number, default: 0 },
    tax: { type: Number, default: 0 },
    total: { type: Number, default: 0 },
  },
  {
    timestamps: true,
    collection: 'carts',
    toJSON: {
      transform(_doc, ret) {
        delete (ret as Record<string, unknown>)._id;
        delete (ret as Record<string, unknown>).__v;
        return ret;
      },
    },
  }
);

export const CartModel = mongoose.model<ICartDocument>('Cart', CartSchema);

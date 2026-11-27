import type { ClientSession, Types } from 'mongoose';
import { IProductVariant } from './product-variant.types.js';

export type ProductType = 'SIMPLE' | 'VARIABLE';
export type ProductStatus = 'DRAFT' | 'ACTIVE' | 'INACTIVE' | 'ARCHIVED';

export interface IProductAttribute {
  name: string;
  values: string[];
}

export interface IProduct {
  _id?: Types.ObjectId | string;
  id: string;
  name: string;
  slug?: string;
  description?: string;
  shortDescription?: string;
  category?: Types.ObjectId | string;
  brand?: string;
  images?: string[];
  productType?: ProductType;
  status?: ProductStatus;
  attributes?: IProductAttribute[];
  variants?: IProductVariant[];
  isDeleted?: boolean;

  // Legacy fields maintained for backward compatibility with existing UI & orders
  price: number; // in cents
  originalPrice?: number;
  rating?: number;
  reviewCount?: number;
  badge?: string;
  features?: string[];
  imageUrl?: string;
  inStock: boolean;
  stockCount: number;
  deliveryDate?: string;
  tagline?: string;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface StockDeductionItem {
  productId: string;
  variantId?: string;
  quantity: number;
}

export interface StockDeductionResult {
  success: boolean;
  deductedItems: Array<{
    productId: string;
    variantId?: string;
    quantity: number;
    remainingStock: number;
  }>;
}

export interface StockAvailabilityResult {
  available: boolean;
  outOfStockItems: Array<{
    productId: string;
    variantId?: string;
    name?: string;
    requested: number;
    available: number;
  }>;
}

export interface IProductRepository {
  findAll(filter?: { category?: string; inStock?: boolean; search?: string; sort?: string }): Promise<IProduct[]>;
  findById(id: string, session?: ClientSession): Promise<IProduct | null>;
  checkAvailability(items: StockDeductionItem[]): Promise<StockAvailabilityResult>;
  deductStock(items: StockDeductionItem[], session?: ClientSession): Promise<StockDeductionResult>;
  restoreStock(items: StockDeductionItem[], session?: ClientSession): Promise<StockDeductionResult>;
  seedInitialCatalog(): Promise<void>;
}

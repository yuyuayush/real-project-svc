import type { Types } from 'mongoose';

export type VariantStatus = 'ACTIVE' | 'INACTIVE';

export interface IVariantDimensions {
  length?: number;
  width?: number;
  height?: number;
  unit?: string;
}

export interface IProductVariant {
  _id?: Types.ObjectId | string;
  id: string;
  product: Types.ObjectId | string;
  productId?: string;
  sku: string;
  title: string;
  attributes: Record<string, string>;
  price: number;
  compareAtPrice?: number;
  currency: string;
  barcode?: string;
  weight?: number;
  dimensions?: IVariantDimensions;
  images: string[];
  status: VariantStatus;
  isDefault: boolean;
  createdAt?: Date;
  updatedAt?: Date;
}

export interface CreateProductVariantDTO {
  productId: string;
  sku: string;
  title: string;
  attributes: Record<string, string>;
  price: number;
  compareAtPrice?: number;
  currency?: string;
  barcode?: string;
  weight?: number;
  dimensions?: IVariantDimensions;
  images?: string[];
  status?: VariantStatus;
  isDefault?: boolean;
  initialStock?: number;
}

export interface UpdateProductVariantDTO {
  title?: string;
  attributes?: Record<string, string>;
  price?: number;
  compareAtPrice?: number;
  currency?: string;
  barcode?: string;
  weight?: number;
  dimensions?: IVariantDimensions;
  images?: string[];
  status?: VariantStatus;
  isDefault?: boolean;
}

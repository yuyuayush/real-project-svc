import type { ClientSession } from 'mongoose';

export interface ICartProductSnapshot {
  id: string;
  name: string;
  price: number; // in cents (e.g. 19999 for $199.99)
  description?: string;
  category?: string;
  badge?: string;
  imageUrl?: string;
  rating?: number;
  reviewCount?: number;
  inStock?: boolean;
  stockCount?: number;
  isPrime?: boolean;
  variantId?: string;
  variantSku?: string;
  variantTitle?: string;
  attributes?: Record<string, any>;
  compareAtPrice?: number;
}

export interface ICartItem {
  productId: string;
  variantId?: string;
  quantity: number;
  selected?: boolean;
  product: ICartProductSnapshot;
}

export interface ICart {
  id: string;
  userId: string;
  user?: any;
  items: ICartItem[];
  savedItems: ICartItem[];
  subtotal: number;
  tax: number;
  total: number;
  createdAt: Date;
  updatedAt: Date;
}

export interface ICartRepository {
  findByUserId(userId: string): Promise<ICart | null>;
  createOrUpdate(
    userId: string,
    items: ICartItem[],
    savedItems?: ICartItem[]
  ): Promise<ICart>;
  clearCart(userId: string, session?: ClientSession): Promise<boolean>;
}

import { v4 as uuidv4 } from 'uuid';
import type { ClientSession } from 'mongoose';
import { ICart, ICartItem, ICartRepository } from '../types/index.js';
import { CartModel } from '../models/cart.schema.js';
import { UserModel } from '../models/user.schema.js';
import { isDatabaseConnected } from '../config/database.js';
import { logger } from '../config/logger.js';

function computeCartTotals(items: ICartItem[]): { subtotal: number; tax: number; total: number } {
  const selectedItems = items.filter((item) => item.selected !== false);
  const subtotal = selectedItems.reduce((sum, item) => sum + (item.product?.price || 0) * (item.quantity || 1), 0);
  const tax = Math.round(subtotal * 0.08);
  const total = subtotal + tax;
  return { subtotal, tax, total };
}

export class InMemoryCartRepository implements ICartRepository {
  private carts: Map<string, ICart> = new Map(); // userId -> ICart

  async findByUserId(userId: string): Promise<ICart | null> {
    const cart = this.carts.get(userId);
    if (!cart) return null;
    return { ...cart, items: [...cart.items], savedItems: [...cart.savedItems] };
  }

  async createOrUpdate(
    userId: string,
    items: ICartItem[],
    savedItems: ICartItem[] = []
  ): Promise<ICart> {
    const existing = this.carts.get(userId);
    const now = new Date();
    const id = existing?.id || `cart_${uuidv4().replace(/-/g, '').slice(0, 16)}`;
    const { subtotal, tax, total } = computeCartTotals(items);

    const updatedCart: ICart = {
      id,
      userId,
      items: [...items],
      savedItems: [...savedItems],
      subtotal,
      tax,
      total,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };

    this.carts.set(userId, updatedCart);
    return { ...updatedCart };
  }

  async clearCart(userId: string, session?: ClientSession): Promise<boolean> {
    const existing = this.carts.get(userId);
    const now = new Date();
    const emptyCart: ICart = {
      id: existing?.id || `cart_${uuidv4().replace(/-/g, '').slice(0, 16)}`,
      userId,
      items: [],
      savedItems: existing?.savedItems || [],
      subtotal: 0,
      tax: 0,
      total: 0,
      createdAt: existing?.createdAt || now,
      updatedAt: now,
    };
    this.carts.set(userId, emptyCart);
    return true;
  }
}

export class MongoCartRepository implements ICartRepository {
  private fallbackRepo = new InMemoryCartRepository();

  async findByUserId(userId: string): Promise<ICart | null> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.findByUserId(userId);
    }

    try {
      const doc = await CartModel.findOne({ userId }).lean();
      return doc ? (doc as unknown as ICart) : null;
    } catch (err) {
      logger.error({ err, userId }, 'Failed to query cart from MongoDB Compass, using fallback');
      return this.fallbackRepo.findByUserId(userId);
    }
  }

  async createOrUpdate(
    userId: string,
    items: ICartItem[],
    savedItems: ICartItem[] = []
  ): Promise<ICart> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.createOrUpdate(userId, items, savedItems);
    }

    try {
      const { subtotal, tax, total } = computeCartTotals(items);
      const userDoc = await UserModel.findOne({ id: userId });

      const doc = await CartModel.findOneAndUpdate(
        { userId },
        {
          $setOnInsert: {
            id: `cart_${uuidv4().replace(/-/g, '').slice(0, 16)}`,
            user: userDoc?._id,
          },
          $set: {
            items,
            savedItems,
            subtotal,
            tax,
            total,
            updatedAt: new Date(),
          },
        },
        { new: true, upsert: true, runValidators: true }
      ).lean();

      logger.info({ userId, itemCount: items.length }, '🛒 Cart synced successfully in MongoDB Compass');
      return doc as unknown as ICart;
    } catch (err) {
      logger.error({ err, userId }, 'Failed to persist cart in MongoDB Compass, falling back to memory');
      return this.fallbackRepo.createOrUpdate(userId, items, savedItems);
    }
  }

  async clearCart(userId: string, session?: ClientSession): Promise<boolean> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.clearCart(userId, session);
    }

    try {
      await CartModel.findOneAndUpdate(
        { userId },
        {
          $set: {
            items: [],
            subtotal: 0,
            tax: 0,
            total: 0,
            updatedAt: new Date(),
          },
          $setOnInsert: {
            id: `cart_${uuidv4().replace(/-/g, '').slice(0, 16)}`,
            savedItems: [],
            createdAt: new Date(),
          },
        },
        { upsert: true, new: true, ...(session ? { session } : {}) }
      );
      return true;
    } catch (err) {
      logger.error({ err, userId }, 'Failed to clear cart in MongoDB Compass');
      return this.fallbackRepo.clearCart(userId, session);
    }
  }
}

export const cartRepository = new MongoCartRepository();

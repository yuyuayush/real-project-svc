import { cartRepository } from '../../repositories/cart.repository.js';
import { ICart, ICartItem, ICartProductSnapshot } from '../../types/index.js';

/**
 * Helper to match an item in cart or saved items by composite key (productId:variantId),
 * variantId, or productId.
 */
function isItemMatch(item: ICartItem, targetId: string): boolean {
  const itemVariant = item.variantId || (item.product as any)?.variantId;
  const compositeKey = itemVariant ? `${item.productId}:${itemVariant}` : item.productId;

  // 1. Exact match on composite key e.g. "prod_1:var_1"
  if (compositeKey === targetId) return true;

  // 2. Exact match on variant ID e.g. "var_1"
  if (itemVariant && itemVariant === targetId) return true;

  // 3. Match on productId
  if (item.productId === targetId || item.product?.id === targetId) return true;

  return false;
}

/**
 * Shopping cart service.
 * Manages customer basket items, sync operations, quantity updates,
 * and "Save for later" items backed by MongoDB.
 */
export class CartService {
  /**
   * Retrieves the current user's cart from MongoDB, creating an empty one if not found.
   */
  async getCart(userId: string): Promise<ICart> {
    const existing = await cartRepository.findByUserId(userId);
    if (existing) {
      return existing;
    }
    return cartRepository.createOrUpdate(userId, [], []);
  }

  /**
   * Synchronizes full cart state (items & savedItems) from client to database.
   */
  async syncCart(
    userId: string,
    items: ICartItem[],
    savedItems?: ICartItem[]
  ): Promise<ICart> {
    const current = await cartRepository.findByUserId(userId);
    const existingSaved = savedItems !== undefined ? savedItems : (current?.savedItems || []);
    return cartRepository.createOrUpdate(userId, items, existingSaved);
  }

  /**
   * Adds an item snapshot to active cart or increments existing quantity.
   * Differentiates items by product ID and variant ID.
   */
  async addItem(
    userId: string,
    product: ICartProductSnapshot,
    quantity: number = 1
  ): Promise<ICart> {
    const current = await this.getCart(userId);
    const targetVariantId = (product as any).variantId;

    const existingIndex = current.items.findIndex((i) => {
      const itemVariant = i.variantId || (i.product as any)?.variantId;
      if (targetVariantId || itemVariant) {
        return (
          (i.productId === product.id || i.product?.id === product.id) &&
          itemVariant === targetVariantId
        );
      }
      return i.productId === product.id || i.product?.id === product.id;
    });

    let updatedItems: ICartItem[];
    if (existingIndex >= 0) {
      updatedItems = current.items.map((item, idx) =>
        idx === existingIndex
          ? { ...item, quantity: item.quantity + quantity }
          : item
      );
    } else {
      updatedItems = [
        ...current.items,
        {
          productId: product.id,
          variantId: targetVariantId,
          quantity,
          selected: true,
          product,
        },
      ];
    }

    return cartRepository.createOrUpdate(userId, updatedItems, current.savedItems);
  }

  /**
   * Updates quantity of a specific item in active cart.
   */
  async updateItemQuantity(
    userId: string,
    targetId: string,
    quantity: number
  ): Promise<ICart> {
    if (quantity <= 0) {
      return this.removeItem(userId, targetId);
    }

    const current = await this.getCart(userId);
    const updatedItems = current.items.map((i) =>
      isItemMatch(i, targetId) ? { ...i, quantity } : i
    );

    return cartRepository.createOrUpdate(userId, updatedItems, current.savedItems);
  }

  /**
   * Removes an item from the active cart.
   */
  async removeItem(userId: string, targetId: string): Promise<ICart> {
    const current = await this.getCart(userId);
    const updatedItems = current.items.filter((i) => !isItemMatch(i, targetId));
    return cartRepository.createOrUpdate(userId, updatedItems, current.savedItems);
  }

  /**
   * Moves an item from active cart to "Save for later".
   */
  async saveForLater(userId: string, targetId: string): Promise<ICart> {
    const current = await this.getCart(userId);
    const itemToSave = current.items.find((i) => isItemMatch(i, targetId));
    if (!itemToSave) return current;

    const updatedItems = current.items.filter((i) => !isItemMatch(i, targetId));
    const existingSaved = current.savedItems.find((i) => isItemMatch(i, targetId));
    const updatedSaved = existingSaved
      ? current.savedItems
      : [...current.savedItems, itemToSave];

    return cartRepository.createOrUpdate(userId, updatedItems, updatedSaved);
  }

  /**
   * Moves an item from "Save for later" back into active cart.
   */
  async moveToCart(userId: string, targetId: string): Promise<ICart> {
    const current = await this.getCart(userId);
    const itemToMove = current.savedItems.find((i) => isItemMatch(i, targetId));
    if (!itemToMove) return current;

    const updatedSaved = current.savedItems.filter((i) => !isItemMatch(i, targetId));
    const existingItem = current.items.find((i) => isItemMatch(i, targetId));
    const updatedItems = existingItem
      ? current.items.map((i) =>
          isItemMatch(i, targetId) ? { ...i, quantity: i.quantity + 1 } : i
        )
      : [...current.items, itemToMove];

    return cartRepository.createOrUpdate(userId, updatedItems, updatedSaved);
  }

  /**
   * Removes an item from "Save for later".
   */
  async removeSavedItem(userId: string, targetId: string): Promise<ICart> {
    const current = await this.getCart(userId);
    const updatedSaved = current.savedItems.filter((i) => !isItemMatch(i, targetId));
    return cartRepository.createOrUpdate(userId, current.items, updatedSaved);
  }

  /**
   * Clears all items in the active cart (e.g. after successful order checkout).
   */
  async clearCart(userId: string): Promise<ICart> {
    const current = await this.getCart(userId);
    return cartRepository.createOrUpdate(userId, [], current.savedItems);
  }
}

export const cartService = new CartService();

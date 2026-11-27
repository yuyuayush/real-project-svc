import { Request, Response } from 'express';
import { z } from 'zod';
import { cartService } from './cart.service.js';
import { asyncHandler } from '../../shared/utils/async-handler.js';
import { validateSchema } from '../../utils/validator.js';
import { ICartItem } from '../../types/index.js';
import { ApiResponse } from '../../shared/responses/api-response.js';

const cartProductSchema = z.object({
  id: z.string(),
  name: z.string(),
  price: z.number(),
  description: z.string().optional(),
  category: z.string().optional(),
  badge: z.string().optional(),
  imageUrl: z.string().optional(),
  rating: z.number().optional(),
  reviewCount: z.number().optional(),
  inStock: z.boolean().optional(),
  stockCount: z.number().optional(),
  isPrime: z.boolean().optional(),
  variantId: z.string().optional(),
  variantSku: z.string().optional(),
  variantTitle: z.string().optional(),
  attributes: z.record(z.any()).optional(),
  compareAtPrice: z.number().optional(),
});

const cartItemSchema = z
  .object({
    productId: z.string().optional(),
    variantId: z.string().optional(),
    quantity: z.number().min(1).default(1),
    selected: z.boolean().optional().default(true),
    product: cartProductSchema,
  })
  .transform((item) => ({
    ...item,
    productId: item.productId || item.product.id,
    variantId: item.variantId || item.product.variantId,
    selected: item.selected !== false,
  }));

export const syncCartSchema = z.object({
  items: z.array(cartItemSchema).default([]),
  savedItems: z.array(cartItemSchema).optional(),
});

export const addItemSchema = z.object({
  product: cartProductSchema,
  quantity: z.number().min(1).default(1),
});

export const updateQuantitySchema = z.object({
  quantity: z.number(),
});

/**
 * Controller handling user cart retrieval, cart sync, adding items,
 * quantity manipulation, and saved-for-later management.
 */
export class CartController {
  private static getUserId(req: Request): string {
    if (req.user?.id) {
      return req.user.id;
    }
    const headerUserId = req.headers['x-user-id'] as string;
    if (headerUserId) return headerUserId;
    return 'usr_pf_892348912'; // Default demo user in local development
  }

  static getCart = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const userId = CartController.getUserId(req);
    const cart = await cartService.getCart(userId);
    ApiResponse.success(res, cart);
  });

  static syncCart = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const userId = CartController.getUserId(req);
    const data = validateSchema(syncCartSchema, req.body);
    const cart = await cartService.syncCart(
      userId,
      data.items as unknown as ICartItem[],
      data.savedItems as unknown as ICartItem[] | undefined
    );
    ApiResponse.success(res, cart, 'Cart synced successfully');
  });

  static addItem = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const userId = CartController.getUserId(req);
    const data = validateSchema(addItemSchema, req.body);
    const cart = await cartService.addItem(userId, data.product, data.quantity);
    ApiResponse.success(res, cart, 'Item added to cart in MongoDB Compass');
  });

  static updateQuantity = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const userId = CartController.getUserId(req);
    const productId = Array.isArray(req.params.productId) ? req.params.productId[0] : req.params.productId;
    const data = validateSchema(updateQuantitySchema, req.body);
    const cart = await cartService.updateItemQuantity(userId, productId, data.quantity);
    ApiResponse.success(res, cart, 'Cart item quantity updated');
  });

  static removeItem = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const userId = CartController.getUserId(req);
    const productId = Array.isArray(req.params.productId) ? req.params.productId[0] : req.params.productId;
    const cart = await cartService.removeItem(userId, productId);
    ApiResponse.success(res, cart, 'Item removed from cart');
  });

  static saveForLater = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const userId = CartController.getUserId(req);
    const productId = Array.isArray(req.params.productId) ? req.params.productId[0] : req.params.productId;
    const cart = await cartService.saveForLater(userId, productId);
    ApiResponse.success(res, cart, 'Item moved to saved for later');
  });

  static moveToCart = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const userId = CartController.getUserId(req);
    const productId = Array.isArray(req.params.productId) ? req.params.productId[0] : req.params.productId;
    const cart = await cartService.moveToCart(userId, productId);
    ApiResponse.success(res, cart, 'Item moved to active cart');
  });

  static removeSavedItem = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const userId = CartController.getUserId(req);
    const productId = Array.isArray(req.params.productId) ? req.params.productId[0] : req.params.productId;
    const cart = await cartService.removeSavedItem(userId, productId);
    ApiResponse.success(res, cart, 'Saved item removed');
  });

  static clearCart = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const userId = CartController.getUserId(req);
    const cart = await cartService.clearCart(userId);
    ApiResponse.success(res, cart, 'Cart cleared');
  });
}

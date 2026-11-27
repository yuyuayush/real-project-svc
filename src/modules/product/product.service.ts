import type { ClientSession } from 'mongoose';
import { productRepository } from './product.repository.js';
import {
  IProduct,
  StockDeductionItem,
  StockDeductionResult,
  StockAvailabilityResult,
} from '../../types/product.types.js';
import { emitStockUpdated } from '../../config/socket.js';
import { logger } from '../../config/logger.js';

export class ProductService {
  async getAllProducts(filter?: {
    category?: string;
    inStock?: boolean;
    search?: string;
    sort?: string;
  }): Promise<IProduct[]> {
    return productRepository.findAll(filter);
  }

  async getProductById(id: string, session?: ClientSession): Promise<IProduct | null> {
    return productRepository.findById(id, session);
  }

  async checkAvailability(items: StockDeductionItem[]): Promise<StockAvailabilityResult> {
    return productRepository.checkAvailability(items);
  }

  async deductStock(
    items: StockDeductionItem[],
    session?: ClientSession
  ): Promise<StockDeductionResult> {
    const result = await productRepository.deductStock(items, session);

    // Emit real-time WebSocket stock update for each deducted item
    for (const item of result.deductedItems) {
      try {
        emitStockUpdated({
          productId: item.productId,
          stockCount: item.remainingStock,
          inStock: item.remainingStock > 0,
          delta: -item.quantity,
        });
      } catch (err) {
        logger.warn({ err, productId: item.productId }, 'Failed to emit stock update socket event');
      }
    }

    return result;
  }

  async restoreStock(
    items: StockDeductionItem[],
    session?: ClientSession
  ): Promise<StockDeductionResult> {
    const result = await productRepository.restoreStock(items, session);

    // Emit real-time WebSocket stock update for each restored item
    for (const item of result.deductedItems) {
      try {
        emitStockUpdated({
          productId: item.productId,
          stockCount: item.remainingStock,
          inStock: item.remainingStock > 0,
          delta: item.quantity,
        });
      } catch (err) {
        logger.warn({ err, productId: item.productId }, 'Failed to emit stock update socket event');
      }
    }

    return result;
  }

  async seedCatalog(): Promise<void> {
    return productRepository.seedInitialCatalog();
  }
}

export const productService = new ProductService();

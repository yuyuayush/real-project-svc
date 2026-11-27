import { v4 as uuidv4 } from 'uuid';
import type { ClientSession } from 'mongoose';
import {
  IInventoryItem,
  IInventoryReservation,
  InventoryMovementType,
  ReserveInventoryInput,
  ReserveInventoryResult,
  CommitReservationResult,
  ReleaseReservationResult,
  StockAdjustmentInput,
  StockAvailabilityCheckResult,
  InventoryReservationStatus,
} from '../../types/inventory.types.js';
import { inventoryRepository, sharedFallbackMovements } from './inventory.repository.js';
import { reservationService } from '../reservations/reservation.service.js';
import { reservationRepository } from '../reservations/reservation.repository.js';
import { InventoryMovementModel } from '../../models/inventory-movement.schema.js';
import { emitStockUpdated } from '../../config/socket.js';
import { logger } from '../../config/logger.js';
import { BadRequestError, NotFoundError } from '../../errors/app-error.js';
import { isDatabaseConnected } from '../../config/database.js';

export { sharedFallbackMovements };

export class InventoryService {
  private fallbackMovements = sharedFallbackMovements;

  /**
   * Retrieve stock status for a specific variant or SKU
   */
  async getVariant(variantIdOrSku: string, session?: ClientSession): Promise<IInventoryItem | null> {
    return inventoryRepository.findByVariantId(variantIdOrSku, session);
  }

  /**
   * Retrieve all inventory items for a parent product
   */
  async getVariantsForProduct(productId: string): Promise<IInventoryItem[]> {
    return inventoryRepository.findByProductId(productId);
  }

  /**
   * Retrieve all inventory items across the catalog
   */
  async getAllInventory(): Promise<IInventoryItem[]> {
    return inventoryRepository.findAll();
  }

  /**
   * Authoritative stock availability check
   */
  async checkAvailability(
    items: Array<{ variantId?: string; productId: string; quantity: number }>
  ): Promise<StockAvailabilityCheckResult> {
    const checkItems: StockAvailabilityCheckResult['items'] = [];
    let allAvailable = true;

    for (const reqItem of items) {
      const lookupKey = reqItem.variantId || reqItem.productId;
      const variant = await inventoryRepository.findByVariantId(lookupKey);

      if (!variant) {
        continue;
      }

      const available = variant.availableStock ?? Math.max(0, variant.stockOnHand - variant.reservedStock - (variant.soldQuantity || 0));
      const isItemAvailable = variant.isActive && available >= reqItem.quantity;
      if (!isItemAvailable) {
        allAvailable = false;
      }

      checkItems.push({
        variantId: variant.id,
        sku: variant.sku,
        name: variant.name,
        requested: reqItem.quantity,
        available,
        stockOnHand: variant.stockOnHand,
        reservedStock: variant.reservedStock,
        isActive: variant.isActive,
      });
    }

    return {
      available: allAvailable,
      items: checkItems,
    };
  }

  /**
   * Concurrency-safe atomic reservation delegating to reservationService
   */
  async reserveInventory(
    input: ReserveInventoryInput,
    session?: ClientSession
  ): Promise<ReserveInventoryResult> {
    return reservationService.createReservation(input, session);
  }

  /**
   * Commit reservation delegating to reservationService
   */
  async commitReservation(
    orderId: string,
    options?: { paymentIntentId?: string; session?: ClientSession }
  ): Promise<CommitReservationResult> {
    return reservationService.commitReservation(orderId, options);
  }

  /**
   * Release reservation delegating to reservationService
   */
  async releaseReservation(
    orderId: string,
    reason: string,
    options?: { session?: ClientSession }
  ): Promise<ReleaseReservationResult> {
    return reservationService.cancelReservation(orderId, reason, options);
  }

  /**
   * Admin stock adjustment / restocking with movement audit
   */
  async adjustStock(input: StockAdjustmentInput, session?: ClientSession): Promise<IInventoryItem> {
    const { variantId, quantityChange, reason, referenceType = 'ADJUSTMENT', performedBy = 'admin' } = input;

    const current = await inventoryRepository.findByVariantId(variantId, session);
    if (!current) {
      throw new NotFoundError(`Variant '${variantId}' not found for stock adjustment`);
    }

    const updated = await inventoryRepository.adjustVariantStock(variantId, quantityChange, session);

    const movementType =
      quantityChange > 0 ? InventoryMovementType.STOCK_RECEIVED : InventoryMovementType.STOCK_ADJUSTED;
    const adjId = `adj_${uuidv4().replace(/-/g, '').slice(0, 16)}`;

    await this.createMovementRecord(
      {
        variantId: current.id,
        sku: current.sku,
        movementType,
        quantity: Math.abs(quantityChange),
        referenceType,
        referenceId: adjId,
        idempotencyKey: `adj:${adjId}:${current.id}`,
        previousOnHand: current.stockOnHand,
        newOnHand: updated.stockOnHand,
        previousReserved: current.reservedStock,
        newReserved: updated.reservedStock,
        reason,
        performedBy,
      },
      session
    );

    emitStockUpdated({
      productId: current.productId,
      stockCount: updated.availableStock || 0,
      inStock: (updated.availableStock || 0) > 0,
      delta: quantityChange,
    });

    logger.info(
      { variantId, sku: current.sku, quantityChange, newStock: updated.stockOnHand, reason },
      '📦 Admin stock adjustment completed'
    );

    return updated;
  }

  /**
   * Locate an inventory reservation by orderId
   */
  async findReservationByOrderId(orderId: string, session?: ClientSession): Promise<IInventoryReservation | null> {
    return reservationRepository.findByOrderId(orderId, session);
  }

  /**
   * Locate stale active reservations for reconciliation
   */
  async findStaleReservations(
    cutoffDate: Date,
    status: InventoryReservationStatus = InventoryReservationStatus.ACTIVE,
    limit: number = 50
  ): Promise<IInventoryReservation[]> {
    return reservationRepository.findActiveExpired(cutoffDate, limit);
  }

  /**
   * Update payment information on an active reservation
   */
  async updateReservationPaymentInfo(
    orderId: string,
    paymentIntentId?: string,
    stripeSessionId?: string,
    session?: ClientSession
  ): Promise<void> {
    await reservationRepository.transitionStatus(
      orderId,
      [InventoryReservationStatus.ACTIVE, InventoryReservationStatus.COMMITTED, 'RESERVED' as any],
      InventoryReservationStatus.ACTIVE,
      {
        ...(paymentIntentId ? { paymentIntentId } : {}),
        ...(stripeSessionId ? { stripeSessionId } : {}),
      },
      session
    );
  }

  /**
   * Get immutable audit ledger entries for a variant
   */
  async getLedgerByVariantId(variantId: string, limit: number = 50): Promise<any[]> {
    if (!isDatabaseConnected()) {
      const list: any[] = [];
      for (const entry of this.fallbackMovements.values()) {
        if (entry.variantId === variantId) {
          list.push(entry);
        }
      }
      return list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()).slice(0, limit);
    }
    return InventoryMovementModel.find({ variantId })
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
  }

  /**
   * Get immutable audit ledger entries for an order
   */
  async getLedgerByOrderId(orderId: string): Promise<any[]> {
    if (!isDatabaseConnected()) {
      const list: any[] = [];
      for (const entry of this.fallbackMovements.values()) {
        if (entry.orderId === orderId || entry.referenceId === orderId) {
          list.push(entry);
        }
      }
      return list.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    }
    return InventoryMovementModel.find({
      $or: [{ orderId }, { referenceId: orderId }],
    })
      .sort({ createdAt: -1 })
      .lean();
  }

  /**
   * Seed catalog inventory
   */
  async seedCatalog(): Promise<void> {
    await inventoryRepository.seedInitialInventory();
  }

  private async createMovementRecord(
    entry: {
      variantId: string;
      sku: string;
      movementType: InventoryMovementType | string;
      quantity: number;
      referenceType: string;
      referenceId: string;
      idempotencyKey: string;
      previousOnHand?: number;
      newOnHand?: number;
      previousReserved?: number;
      newReserved?: number;
      reason?: string;
      performedBy?: string;
    },
    session?: ClientSession
  ): Promise<void> {
    const movementDoc = {
      id: uuidv4(),
      ...entry,
      createdAt: new Date(),
    };

    if (isDatabaseConnected()) {
      try {
        await InventoryMovementModel.create([movementDoc], { session: session || undefined });
      } catch (err: unknown) {
        if (err && typeof err === 'object' && 'code' in err && (err as { code: number }).code === 11000) {
          logger.warn(
            { idempotencyKey: entry.idempotencyKey },
            'Duplicate movement record ignored due to unique idempotencyKey'
          );
          return;
        }
        throw err;
      }
    } else {
      if (this.fallbackMovements.has(entry.idempotencyKey)) {
        return;
      }
      this.fallbackMovements.set(entry.idempotencyKey, movementDoc);
    }
  }
}

export const inventoryService = new InventoryService();

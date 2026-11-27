import type { ClientSession } from 'mongoose';
import {
  IInventory,
  IInventoryItem,
  IInventoryRepository,
  InventoryStatus,
} from '../../types/inventory.types.js';
import { InventoryModel } from '../../models/inventory.schema.js';
import { INITIAL_INVENTORY_ITEMS } from '../../constants/initial-inventory.js';
import { isDatabaseConnected } from '../../config/database.js';
import { logger } from '../../config/logger.js';
import { BadRequestError, NotFoundError } from '../../errors/app-error.js';

export const sharedFallbackMovements = new Map<string, any>();

function computeInventoryVirtuals(doc: any): IInventoryItem {
  const onHand = typeof doc.quantityOnHand === 'number' ? doc.quantityOnHand : (doc.stockOnHand || 0);
  const reserved = typeof doc.quantityReserved === 'number' ? doc.quantityReserved : (doc.reservedStock || 0);
  const committed = typeof doc.quantityCommitted === 'number' ? doc.quantityCommitted : (doc.soldQuantity || 0);
  const available = Math.max(0, onHand - reserved - committed);

  let status: InventoryStatus = 'IN_STOCK';
  if (available <= 0) {
    status = 'OUT_OF_STOCK';
  } else if (available <= (doc.lowStockThreshold || 5)) {
    status = 'LOW_STOCK';
  }

  return {
    id: doc.id || doc.variantId,
    productId: doc.productId,
    variantId: doc.variantId || doc.id,
    sku: doc.sku,
    name: doc.name || doc.productName || doc.sku,
    productName: doc.productName || doc.name,
    attributes: doc.attributes || {},
    price: doc.price || 0,
    originalPrice: doc.originalPrice,
    stockOnHand: onHand,
    reservedStock: reserved,
    soldQuantity: committed,
    availableStock: available,
    status,
    isActive: doc.isActive !== false,
    lowStockThreshold: doc.lowStockThreshold || 5,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}

/**
 * In-memory inventory repository for unit tests and offline fallback
 */
export class InMemoryInventoryRepository implements IInventoryRepository {
  private items: Map<string, any> = new Map();

  constructor() {
    this.seed();
  }

  private seed() {
    for (const item of INITIAL_INVENTORY_ITEMS) {
      this.items.set(item.id, {
        ...item,
        quantityOnHand: item.stockOnHand,
        quantityReserved: item.reservedStock,
        quantityCommitted: item.soldQuantity || 0,
      });
    }
  }

  async seedInitialInventory(): Promise<void> {
    if (this.items.size === 0) {
      this.seed();
    }
  }

  private getRawItem(variantIdOrKey: string): any {
    let doc = this.items.get(variantIdOrKey);
    if (doc) return doc;

    for (const entry of this.items.values()) {
      if (
        entry.variantId === variantIdOrKey ||
        entry.sku.toUpperCase() === variantIdOrKey.toUpperCase() ||
        entry.sku.toUpperCase().endsWith(variantIdOrKey.toUpperCase()) ||
        entry.productId === variantIdOrKey
      ) {
        return entry;
      }
    }
    return null;
  }

  async findByVariantId(variantIdOrKey: string, _session?: ClientSession): Promise<IInventoryItem | null> {
    const raw = this.getRawItem(variantIdOrKey);
    return raw ? computeInventoryVirtuals(raw) : null;
  }

  async findBySku(sku: string, _session?: ClientSession): Promise<IInventoryItem | null> {
    for (const entry of this.items.values()) {
      if (
        entry.sku.toUpperCase() === sku.toUpperCase() ||
        entry.sku.toUpperCase().endsWith(sku.toUpperCase())
      ) {
        return computeInventoryVirtuals(entry);
      }
    }
    return null;
  }

  async findByProductId(productId: string): Promise<IInventoryItem[]> {
    const list: IInventoryItem[] = [];
    for (const entry of this.items.values()) {
      if (entry.productId === productId) {
        list.push(computeInventoryVirtuals(entry));
      }
    }
    return list;
  }

  async findAll(): Promise<IInventoryItem[]> {
    return Array.from(this.items.values()).map(computeInventoryVirtuals);
  }

  async saveItem(item: IInventoryItem, _session?: ClientSession): Promise<IInventoryItem> {
    const record = {
      ...item,
      quantityOnHand: item.stockOnHand,
      quantityReserved: item.reservedStock,
      quantityCommitted: item.soldQuantity || 0,
      updatedAt: new Date(),
    };
    this.items.set(item.id, record);
    return computeInventoryVirtuals(record);
  }

  async reserveVariantStock(
    variantId: string,
    quantity: number,
    _session?: ClientSession
  ): Promise<IInventoryItem | null> {
    const raw = this.getRawItem(variantId);
    if (!raw || raw.isActive === false) return null;

    const onHand = typeof raw.quantityOnHand === 'number' ? raw.quantityOnHand : (raw.stockOnHand || 0);
    const reserved = typeof raw.quantityReserved === 'number' ? raw.quantityReserved : (raw.reservedStock || 0);
    const committed = typeof raw.quantityCommitted === 'number' ? raw.quantityCommitted : (raw.soldQuantity || 0);
    const available = onHand - reserved - committed;

    if (available < quantity) {
      return null;
    }

    raw.quantityReserved = reserved + quantity;
    raw.reservedStock = raw.quantityReserved;
    raw.updatedAt = new Date();
    this.items.set(raw.id, raw);

    return computeInventoryVirtuals(raw);
  }

  async commitVariantStock(
    variantId: string,
    quantity: number,
    _session?: ClientSession
  ): Promise<IInventoryItem | null> {
    const raw = this.getRawItem(variantId);
    if (!raw) return null;

    const reserved = typeof raw.quantityReserved === 'number' ? raw.quantityReserved : (raw.reservedStock || 0);
    const committed = typeof raw.quantityCommitted === 'number' ? raw.quantityCommitted : (raw.soldQuantity || 0);

    raw.quantityReserved = Math.max(0, reserved - quantity);
    raw.quantityCommitted = committed + quantity;
    raw.reservedStock = raw.quantityReserved;
    raw.soldQuantity = raw.quantityCommitted;
    raw.updatedAt = new Date();
    this.items.set(raw.id, raw);

    return computeInventoryVirtuals(raw);
  }

  async recoverAndCommitVariantStock(
    variantId: string,
    quantity: number,
    _session?: ClientSession
  ): Promise<IInventoryItem | null> {
    const raw = this.getRawItem(variantId);
    if (!raw) return null;

    const onHand = typeof raw.quantityOnHand === 'number' ? raw.quantityOnHand : (raw.stockOnHand || 0);
    const reserved = typeof raw.quantityReserved === 'number' ? raw.quantityReserved : (raw.reservedStock || 0);
    const committed = typeof raw.quantityCommitted === 'number' ? raw.quantityCommitted : (raw.soldQuantity || 0);
    const available = onHand - reserved - committed;

    if (available < quantity) {
      return null;
    }

    raw.quantityCommitted = committed + quantity;
    raw.soldQuantity = raw.quantityCommitted;
    raw.updatedAt = new Date();
    this.items.set(raw.id, raw);

    return computeInventoryVirtuals(raw);
  }

  async releaseVariantStock(
    variantId: string,
    quantity: number,
    _session?: ClientSession
  ): Promise<IInventoryItem | null> {
    const raw = this.getRawItem(variantId);
    if (!raw) return null;

    const reserved = typeof raw.quantityReserved === 'number' ? raw.quantityReserved : (raw.reservedStock || 0);
    raw.quantityReserved = Math.max(0, reserved - quantity);
    raw.reservedStock = raw.quantityReserved;
    raw.updatedAt = new Date();
    this.items.set(raw.id, raw);

    return computeInventoryVirtuals(raw);
  }

  async adjustVariantStock(
    variantId: string,
    quantityChange: number,
    _session?: ClientSession
  ): Promise<IInventoryItem> {
    const raw = this.getRawItem(variantId);
    if (!raw) {
      throw new NotFoundError(`Variant '${variantId}' not found for stock adjustment`);
    }

    const onHand = typeof raw.quantityOnHand === 'number' ? raw.quantityOnHand : (raw.stockOnHand || 0);
    const reserved = typeof raw.quantityReserved === 'number' ? raw.quantityReserved : (raw.reservedStock || 0);
    const committed = typeof raw.quantityCommitted === 'number' ? raw.quantityCommitted : (raw.soldQuantity || 0);

    if (onHand + quantityChange < reserved + committed) {
      throw new BadRequestError(
        `Cannot reduce stockOnHand (${onHand}) below active reserved + committed stock (${reserved + committed})`
      );
    }
    if (onHand + quantityChange < 0) {
      throw new BadRequestError('Stock on hand cannot be negative');
    }

    raw.quantityOnHand = onHand + quantityChange;
    raw.stockOnHand = raw.quantityOnHand;
    raw.updatedAt = new Date();
    this.items.set(raw.id, raw);

    return computeInventoryVirtuals(raw);
  }
}

/**
 * MongoDB Inventory repository using atomic conditional operators
 */
export class MongoInventoryRepository implements IInventoryRepository {
  private fallbackRepo = new InMemoryInventoryRepository();
  private hasSeeded = false;

  async seedInitialInventory(): Promise<void> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.seedInitialInventory();
    }

    try {
      const count = await InventoryModel.countDocuments();
      if (count === 0) {
        logger.info('📦 Seeding initial SKU-level inventory catalog into MongoDB...');
        const seedDocs = INITIAL_INVENTORY_ITEMS.map((item) => ({
          ...item,
          variant: item.id,
          quantityOnHand: item.stockOnHand,
          quantityReserved: item.reservedStock,
          quantityCommitted: item.soldQuantity || 0,
        }));
        await InventoryModel.insertMany(seedDocs);
        logger.info(`✅ Successfully seeded ${INITIAL_INVENTORY_ITEMS.length} inventory variants into MongoDB`);
      }
      this.hasSeeded = true;
    } catch (err) {
      logger.error({ err }, 'Failed to check/seed initial inventory in MongoDB');
    }
  }

  private async ensureSeeded(): Promise<void> {
    if (!this.hasSeeded) {
      await this.seedInitialInventory();
    }
  }

  async findByVariantId(variantIdOrKey: string, session?: ClientSession): Promise<IInventoryItem | null> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.findByVariantId(variantIdOrKey, session);
    }

    await this.ensureSeeded();

    try {
      const doc = await InventoryModel.findOne({
        $or: [
          { id: variantIdOrKey },
          { variantId: variantIdOrKey },
          { sku: variantIdOrKey.toUpperCase() },
        ],
      })
        .session(session || null)
        .lean();

      if (doc) {
        return computeInventoryVirtuals(doc);
      }

      // Fallback by productId
      const parentDoc = await InventoryModel.findOne({ productId: variantIdOrKey })
        .session(session || null)
        .sort({ price: 1 })
        .lean();

      return parentDoc ? computeInventoryVirtuals(parentDoc) : null;
    } catch (err) {
      logger.error({ err, variantIdOrKey }, 'Failed to query inventory in MongoDB, using fallback');
      return this.fallbackRepo.findByVariantId(variantIdOrKey, session);
    }
  }

  async findBySku(sku: string, session?: ClientSession): Promise<IInventoryItem | null> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.findBySku(sku, session);
    }

    await this.ensureSeeded();

    try {
      const doc = await InventoryModel.findOne({ sku: sku.toUpperCase() })
        .session(session || null)
        .lean();
      return doc ? computeInventoryVirtuals(doc) : null;
    } catch (err) {
      logger.error({ err, sku }, 'Failed to query inventory by SKU in MongoDB, using fallback');
      return this.fallbackRepo.findBySku(sku, session);
    }
  }

  async findByProductId(productId: string): Promise<IInventoryItem[]> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.findByProductId(productId);
    }

    await this.ensureSeeded();

    try {
      const docs = await InventoryModel.find({ productId }).sort({ price: 1 }).lean();
      return docs.map(computeInventoryVirtuals);
    } catch (err) {
      logger.error({ err, productId }, 'Failed to query inventory by productId in MongoDB, using fallback');
      return this.fallbackRepo.findByProductId(productId);
    }
  }

  async findAll(): Promise<IInventoryItem[]> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.findAll();
    }

    await this.ensureSeeded();

    try {
      const docs = await InventoryModel.find({}).sort({ productId: 1, variantId: 1 }).lean();
      return docs.map(computeInventoryVirtuals);
    } catch (err) {
      logger.error({ err }, 'Failed to query all inventory in MongoDB, using fallback');
      return this.fallbackRepo.findAll();
    }
  }

  async saveItem(item: IInventoryItem, session?: ClientSession): Promise<IInventoryItem> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.saveItem(item, session);
    }

    const doc = await InventoryModel.findOneAndUpdate(
      { id: item.id },
      {
        $set: {
          ...item,
          quantityOnHand: item.stockOnHand,
          quantityReserved: item.reservedStock,
          quantityCommitted: item.soldQuantity || 0,
          updatedAt: new Date(),
        },
      },
      { upsert: true, new: true, session: session || undefined }
    ).lean();

    return computeInventoryVirtuals(doc);
  }

  /**
   * Concurrency-safe atomic reservation:
   * availableQuantity = (quantityOnHand - quantityReserved - quantityCommitted) >= quantity
   */
  async reserveVariantStock(
    variantId: string,
    quantity: number,
    session?: ClientSession
  ): Promise<IInventoryItem | null> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.reserveVariantStock(variantId, quantity, session);
    }

    await this.ensureSeeded();

    const resolved = await this.findByVariantId(variantId, session);
    if (!resolved || !resolved.isActive) return null;

    const updated = await InventoryModel.findOneAndUpdate(
      {
        id: resolved.id,
        isActive: true,
        $expr: {
          $gte: [
            {
              $subtract: [
                { $subtract: ['$quantityOnHand', '$quantityReserved'] },
                '$quantityCommitted',
              ],
            },
            quantity,
          ],
        },
      },
      {
        $inc: { quantityReserved: quantity },
        $set: { updatedAt: new Date() },
      },
      { new: true, session: session || undefined }
    ).lean();

    return updated ? computeInventoryVirtuals(updated) : null;
  }

  /**
   * Commits reserved stock upon verified payment success.
   * Atomically moves reserved stock into committed stock ($inc: { quantityReserved: -qty, quantityCommitted: qty, quantityOnHand: -qty }).
   */
  async commitVariantStock(
    variantId: string,
    quantity: number,
    session?: ClientSession
  ): Promise<IInventoryItem | null> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.commitVariantStock(variantId, quantity, session);
    }

    const resolved = await this.findByVariantId(variantId, session);
    if (!resolved) return null;

    const updated = await InventoryModel.findOneAndUpdate(
      {
        id: resolved.id,
        quantityReserved: { $gte: quantity },
      },
      {
        $inc: {
          quantityReserved: -quantity,
          quantityCommitted: quantity,
        },
        $set: { updatedAt: new Date() },
      },
      { new: true, session: session || undefined }
    ).lean();

    return updated ? computeInventoryVirtuals(updated) : null;
  }

  /**
   * Recovers and commits stock for Scenario D (delayed payment confirmation after release).
   */
  async recoverAndCommitVariantStock(
    variantId: string,
    quantity: number,
    session?: ClientSession
  ): Promise<IInventoryItem | null> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.recoverAndCommitVariantStock(variantId, quantity, session);
    }

    const resolved = await this.findByVariantId(variantId, session);
    if (!resolved) return null;

    const updated = await InventoryModel.findOneAndUpdate(
      {
        id: resolved.id,
        $expr: {
          $gte: [
            {
              $subtract: [
                { $subtract: ['$quantityOnHand', '$quantityReserved'] },
                '$quantityCommitted',
              ],
            },
            quantity,
          ],
        },
      },
      {
        $inc: {
          quantityCommitted: quantity,
        },
        $set: { updatedAt: new Date() },
      },
      { new: true, session: session || undefined }
    ).lean();

    return updated ? computeInventoryVirtuals(updated) : null;
  }

  /**
   * Releases reserved stock back to available pool.
   */
  async releaseVariantStock(
    variantId: string,
    quantity: number,
    session?: ClientSession
  ): Promise<IInventoryItem | null> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.releaseVariantStock(variantId, quantity, session);
    }

    const resolved = await this.findByVariantId(variantId, session);
    if (!resolved) return null;

    const updated = await InventoryModel.findOneAndUpdate(
      {
        id: resolved.id,
        quantityReserved: { $gte: quantity },
      },
      {
        $inc: { quantityReserved: -quantity },
        $set: { updatedAt: new Date() },
      },
      { new: true, session: session || undefined }
    ).lean();

    return updated ? computeInventoryVirtuals(updated) : null;
  }

  /**
   * Admin stock adjustment / restocking
   */
  async adjustVariantStock(
    variantId: string,
    quantityChange: number,
    session?: ClientSession
  ): Promise<IInventoryItem> {
    if (!isDatabaseConnected()) {
      return this.fallbackRepo.adjustVariantStock(variantId, quantityChange, session);
    }

    const current = await this.findByVariantId(variantId, session);
    if (!current) {
      throw new NotFoundError(`Variant '${variantId}' not found for stock adjustment`);
    }

    if (current.stockOnHand + quantityChange < current.reservedStock + (current.soldQuantity || 0)) {
      throw new BadRequestError(
        `Cannot reduce stockOnHand below active reserved + committed stock`
      );
    }

    if (current.stockOnHand + quantityChange < 0) {
      throw new BadRequestError('Stock on hand cannot be negative');
    }

    const updated = await InventoryModel.findOneAndUpdate(
      { id: current.id },
      {
        $inc: { quantityOnHand: quantityChange },
        $set: { updatedAt: new Date() },
      },
      { new: true, session: session || undefined }
    ).lean();

    return computeInventoryVirtuals(updated);
  }
}

export const inventoryRepository: IInventoryRepository = new MongoInventoryRepository();

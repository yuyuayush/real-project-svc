import type { ClientSession, Document, Types } from 'mongoose';

/**
 * High-level inventory status based on availableStock (quantityOnHand - quantityReserved - quantityCommitted)
 */
export type InventoryStatus = 'IN_STOCK' | 'LOW_STOCK' | 'OUT_OF_STOCK';

/**
 * Explicit Inventory Reservation Lifecycle states
 *
 *                 CHECKOUT
 *                    │
 *                    ▼
 *             RESERVE INVENTORY
 *                    │
 *                    ▼
 *             ACTIVE / RESERVED
 *              /        \
 *             /          \
 *      PAYMENT SUCCESS   PAYMENT FAILED / CANCELLED / EXPIRED
 *             │                  │
 *             ▼                  ▼
 *         COMMITTED           CANCELLED / EXPIRED
 *          (SOLD)
 */
export enum InventoryReservationStatus {
  ACTIVE = 'ACTIVE',
  COMMITTED = 'COMMITTED',
  EXPIRED = 'EXPIRED',
  RELEASED = 'RELEASED',
  CANCELLED = 'CANCELLED',
  RESERVED = 'ACTIVE',
}

/**
 * Enforces valid state transitions for inventory reservations
 */
export function isValidReservationTransition(
  from: InventoryReservationStatus | string,
  to: InventoryReservationStatus | string
): boolean {
  const normalizedFrom =
    from === 'RESERVED' ? InventoryReservationStatus.ACTIVE :
    from === 'CANCELLED' ? InventoryReservationStatus.RELEASED :
    from as InventoryReservationStatus;

  const normalizedTo =
    to === 'RESERVED' ? InventoryReservationStatus.ACTIVE :
    to === 'CANCELLED' ? InventoryReservationStatus.RELEASED :
    to as InventoryReservationStatus;

  const allowedTransitions: Record<InventoryReservationStatus, InventoryReservationStatus[]> = {
    [InventoryReservationStatus.ACTIVE]: [
      InventoryReservationStatus.COMMITTED,
      InventoryReservationStatus.EXPIRED,
      InventoryReservationStatus.RELEASED,
    ],
    [InventoryReservationStatus.COMMITTED]: [],
    // Scenario D recovery allows expired/released reservations to transition to COMMITTED if stock was reacquired
    [InventoryReservationStatus.EXPIRED]: [InventoryReservationStatus.COMMITTED],
    [InventoryReservationStatus.RELEASED]: [InventoryReservationStatus.COMMITTED],
    [InventoryReservationStatus.CANCELLED]: [InventoryReservationStatus.COMMITTED],
  };

  return (allowedTransitions[normalizedFrom] || []).includes(normalizedTo);
}

/**
 * Immutable audit movement types for inventory ledger
 */
export enum InventoryMovementType {
  STOCK_RECEIVED = 'STOCK_RECEIVED',
  STOCK_RESERVED = 'STOCK_RESERVED',
  RESERVATION_RELEASED = 'RESERVATION_RELEASED',
  STOCK_COMMITTED = 'STOCK_COMMITTED',
  STOCK_ADJUSTED = 'STOCK_ADJUSTED',
  // Backward compatibility aliases
  RESERVATION_CREATED = 'STOCK_RESERVED',
  SALE_COMMITTED = 'STOCK_COMMITTED',
  STOCK_ADJUSTMENT = 'STOCK_ADJUSTED',
  RESTOCK = 'STOCK_RECEIVED',
}

/**
 * Reference entity type for ledger tracking
 */
export type InventoryReferenceType = 'ORDER' | 'RESERVATION' | 'ADJUSTMENT' | 'RESTOCK' | 'PURCHASE_ORDER' | 'MANUAL';

/**
 * Independent Inventory Model linked to ProductVariant
 */
export interface IInventory {
  _id?: Types.ObjectId | string;
  id: string;
  variant: Types.ObjectId | string;
  variantId: string;
  productId?: string;
  sku: string;
  quantityOnHand: number;
  quantityReserved: number;
  quantityCommitted: number;
  availableQuantity?: number; // Virtual: quantityOnHand - quantityReserved - quantityCommitted
  lowStockThreshold: number;
  status?: InventoryStatus;
  isActive: boolean;
  createdAt?: Date;
  updatedAt?: Date;

  // Backward compatibility aliases
  stockOnHand?: number;
  reservedStock?: number;
  soldQuantity?: number;
  availableStock?: number;
}

/**
 * Variant / SKU level inventory item (backward-compatible interface)
 */
export interface IInventoryItem {
  id: string; // variantId
  productId: string;
  variantId: string;
  sku: string;
  name: string;
  productName?: string;
  attributes?: Record<string, string>; // e.g. { color: 'Black', storage: '128GB' }
  price: number; // in minor units (cents)
  originalPrice?: number;
  stockOnHand: number; // Physical stock in warehouse (quantityOnHand)
  reservedStock: number; // Stock reserved for active unconfirmed checkouts (quantityReserved)
  soldQuantity: number; // Cumulative total units sold (quantityCommitted)
  availableStock?: number; // Calculated: quantityOnHand - quantityReserved - quantityCommitted
  status?: InventoryStatus; // Calculated from availableStock
  isActive: boolean; // Whether active for sale
  lowStockThreshold: number; // Threshold triggering LOW_STOCK status
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * Individual item reserved within an order reservation
 */
export interface IReservedItem {
  productId: string;
  variantId: string;
  sku: string;
  name: string;
  quantity: number;
  unitPrice: number;
}

/**
 * Complete inventory reservation document structure
 */
export interface IInventoryReservation {
  id: string;
  reservationId?: string;
  orderId: string;
  userId: string;
  cartFingerprint: string;
  paymentIntentId?: string;
  stripeSessionId?: string;
  status: InventoryReservationStatus;
  items: IReservedItem[];
  expiresAt: Date;
  committedAt?: Date;
  expiredAt?: Date;
  releasedAt?: Date;
  releaseReason?: string;
  metadata?: Record<string, unknown>;
  createdAt?: Date;
  updatedAt?: Date;
}

/**
 * Immutable inventory movement record
 */
export interface IInventoryMovement {
  id: string;
  inventory?: Types.ObjectId | string;
  productId?: string;
  variantId: string;
  sku: string;
  operationId?: string;
  type?: InventoryMovementType | string;
  movementType: InventoryMovementType | string;
  quantity: number;
  orderId?: string;
  reservationId?: string;
  referenceType: string;
  referenceId: string;
  idempotencyKey: string;
  previousOnHand?: number;
  newOnHand?: number;
  previousReserved?: number;
  newReserved?: number;
  previousCommitted?: number;
  newCommitted?: number;
  reason?: string;
  performedBy?: string;
  metadata?: Record<string, unknown>;
  createdAt?: Date;
}

/**
 * Legacy alias for inventory movement
 */
export interface IInventoryLedger {
  id: string;
  productId: string;
  variantId: string;
  sku: string;
  movementType: InventoryMovementType | string;
  quantity: number;
  referenceType: InventoryReferenceType | string;
  referenceId: string;
  idempotencyKey: string;
  previousStockOnHand: number;
  newStockOnHand: number;
  previousReservedStock: number;
  newReservedStock: number;
  reason?: string;
  performedBy?: string;
  createdAt: Date;
}

/**
 * Input for reserving inventory at checkout
 */
export interface ReserveInventoryInput {
  orderId: string;
  userId: string;
  cartFingerprint: string;
  items: Array<{
    productId: string;
    variantId?: string;
    sku?: string;
    name?: string;
    quantity: number;
    price?: number;
  }>;
  paymentIntentId?: string;
  stripeSessionId?: string;
  leaseMinutes?: number;
  metadata?: Record<string, unknown>;
}

export interface ReserveInventoryResult {
  success: boolean;
  reservation?: IInventoryReservation;
  unavailableItems?: Array<{
    variantId: string;
    sku: string;
    name: string;
    requested: number;
    available: number;
  }>;
  reason?: string;
}

export interface CommitReservationResult {
  success: boolean;
  alreadyCommitted?: boolean;
  recoveredFromReleased?: boolean;
  shortage?: boolean;
  reservation?: IInventoryReservation;
  reason?: string;
}

export interface ReleaseReservationResult {
  success: boolean;
  alreadyReleased?: boolean;
  alreadyCommitted?: boolean;
  reservation?: IInventoryReservation;
  reason?: string;
}

export interface StockAdjustmentInput {
  variantId: string;
  quantityChange: number;
  reason: string;
  referenceType?: 'RESTOCK' | 'ADJUSTMENT' | 'DAMAGE' | 'LOSS' | 'COUNT_AUDIT';
  performedBy?: string;
}

export interface StockAvailabilityCheckResult {
  available: boolean;
  items: Array<{
    variantId: string;
    sku: string;
    name: string;
    requested: number;
    available: number;
    stockOnHand: number;
    reservedStock: number;
    isActive: boolean;
  }>;
}

export interface IInventoryRepository {
  findByVariantId(variantIdOrKey: string, session?: ClientSession): Promise<IInventoryItem | null>;
  findBySku(sku: string, session?: ClientSession): Promise<IInventoryItem | null>;
  findByProductId(productId: string): Promise<IInventoryItem[]>;
  findAll(): Promise<IInventoryItem[]>;
  saveItem(item: IInventoryItem, session?: ClientSession): Promise<IInventoryItem>;
  reserveVariantStock(variantId: string, quantity: number, session?: ClientSession): Promise<IInventoryItem | null>;
  commitVariantStock(variantId: string, quantity: number, session?: ClientSession): Promise<IInventoryItem | null>;
  recoverAndCommitVariantStock(variantId: string, quantity: number, session?: ClientSession): Promise<IInventoryItem | null>;
  releaseVariantStock(variantId: string, quantity: number, session?: ClientSession): Promise<IInventoryItem | null>;
  adjustVariantStock(variantId: string, quantityChange: number, session?: ClientSession): Promise<IInventoryItem>;
  seedInitialInventory(): Promise<void>;
}

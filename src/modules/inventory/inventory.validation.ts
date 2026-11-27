import { BadRequestError } from '../../errors/app-error.js';
import { StockAdjustmentInput, ReserveInventoryInput } from '../../types/inventory.types.js';

export function validateStockAdjustment(input: StockAdjustmentInput): void {
  if (!input.variantId || typeof input.variantId !== 'string') {
    throw new BadRequestError('variantId is required and must be a string');
  }
  if (typeof input.quantityChange !== 'number' || input.quantityChange === 0) {
    throw new BadRequestError('quantityChange must be a non-zero number');
  }
  if (!input.reason || typeof input.reason !== 'string' || input.reason.trim().length === 0) {
    throw new BadRequestError('reason is required for stock adjustment audit history');
  }
}

export function validateReserveInventory(input: ReserveInventoryInput): void {
  if (!input.orderId) {
    throw new BadRequestError('orderId is required for inventory reservation');
  }
  if (!input.items || !Array.isArray(input.items) || input.items.length === 0) {
    throw new BadRequestError('At least one item must be provided for reservation');
  }
  for (const item of input.items) {
    if (!item.variantId && !item.productId) {
      throw new BadRequestError('Each item must specify a variantId or productId');
    }
    if (typeof item.quantity !== 'number' || item.quantity <= 0) {
      throw new BadRequestError(`Invalid quantity '${item.quantity}' for item '${item.name || item.sku}'`);
    }
  }
}

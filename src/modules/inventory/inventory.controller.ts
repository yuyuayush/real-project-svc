import { Request, Response, NextFunction } from 'express';
import { inventoryService } from '../../services/inventory/inventory.service.js';
import { BadRequestError, NotFoundError } from '../../errors/app-error.js';

export class InventoryController {
  /**
   * GET /api/v1/inventory
   * Retrieve all inventory items across products
   */
  async getInventory(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const productId = req.query.productId as string | undefined;
      const items = productId
        ? await inventoryService.getVariantsForProduct(productId)
        : await inventoryService.getAllInventory();

      res.status(200).json({
        success: true,
        count: items.length,
        data: items,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/v1/inventory/:variantId
   * Retrieve single variant stock status
   */
  async getVariant(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const variantId = req.params.variantId as string;
      const item = await inventoryService.getVariant(variantId);
      if (!item) {
        throw new NotFoundError(`Variant '${variantId}' not found in inventory`);
      }

      res.status(200).json({
        success: true,
        data: item,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/v1/inventory/adjust
   * Admin stock adjustment / restocking with ledger audit
   */
  async adjustStock(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const { variantId, quantityChange, reason, referenceType, performedBy } = req.body;

      if (!variantId) {
        throw new BadRequestError('variantId is required for stock adjustment');
      }
      if (typeof quantityChange !== 'number' || quantityChange === 0) {
        throw new BadRequestError('quantityChange must be a non-zero number');
      }
      if (!reason) {
        throw new BadRequestError('reason is required for stock adjustment');
      }

      const updated = await inventoryService.adjustStock({
        variantId,
        quantityChange,
        reason,
        referenceType,
        performedBy,
      });

      res.status(200).json({
        success: true,
        message: quantityChange > 0 ? 'Restocked successfully' : 'Stock adjusted successfully',
        data: updated,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/v1/inventory/reservations/:orderId
   * Retrieve reservation details for an order
   */
  async getReservation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const orderId = req.params.orderId as string;
      const reservation = await inventoryService.findReservationByOrderId(orderId);
      if (!reservation) {
        throw new NotFoundError(`No reservation found for order '${orderId}'`);
      }

      res.status(200).json({
        success: true,
        data: reservation,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/v1/inventory/ledger/:variantId
   * Retrieve immutable movement ledger records for a variant
   */
  async getLedger(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const variantId = req.params.variantId as string;
      const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 50;
      const ledger = await inventoryService.getLedgerByVariantId(variantId, limit);

      res.status(200).json({
        success: true,
        count: ledger.length,
        data: ledger,
      });
    } catch (err) {
      next(err);
    }
  }
}

export const inventoryController = new InventoryController();

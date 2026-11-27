import { Request, Response, NextFunction } from 'express';
import { reservationService } from './reservation.service.js';
import { validateReserveInventory } from '../inventory/inventory.validation.js';
import { BadRequestError, NotFoundError } from '../../errors/app-error.js';

export class ReservationController {
  /**
   * POST /api/v1/reservations
   * Create an inventory reservation for checkout
   */
  async createReservation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      validateReserveInventory(req.body);
      const result = await reservationService.createReservation(req.body);

      res.status(201).json({
        success: true,
        data: result.reservation,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * GET /api/v1/reservations/:orderId
   * Retrieve active or historic reservation details
   */
  async getReservation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const orderId = req.params.orderId as string;
      const reservation = await reservationService.findByOrderId
        ? await (reservationService as any).findByOrderId(orderId)
        : await reservationService.expireReservation(orderId, 'LOOKUP');

      if (!reservation) {
        throw new NotFoundError(`Reservation for order '${orderId}' not found`);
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
   * POST /api/v1/reservations/:orderId/commit
   * Commit reservation upon payment confirmation
   */
  async commitReservation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const orderId = req.params.orderId as string;
      const { paymentIntentId } = req.body;
      const result = await reservationService.commitReservation(orderId, { paymentIntentId });

      res.status(200).json({
        success: result.success,
        data: result.reservation,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/v1/reservations/:orderId/cancel
   * Cancel reservation and release stock
   */
  async cancelReservation(req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const orderId = req.params.orderId as string;
      const { reason } = req.body;
      const result = await reservationService.cancelReservation(orderId, reason);

      res.status(200).json({
        success: result.success,
        data: result.reservation,
      });
    } catch (err) {
      next(err);
    }
  }

  /**
   * POST /api/v1/reservations/sweep
   * Trigger manual expiration sweep of stale active reservations
   */
  async triggerSweep(_req: Request, res: Response, next: NextFunction): Promise<void> {
    try {
      const expiredList = await reservationService.expireStaleReservations();

      res.status(200).json({
        success: true,
        count: expiredList.length,
        expiredReservations: expiredList,
      });
    } catch (err) {
      next(err);
    }
  }
}

export const reservationController = new ReservationController();

import { Request, Response } from 'express';
import { orderService } from './order.service.js';
import { orderRepository } from './order.repository.js';
import { paymentScheduler } from '../payment/payment-scheduler.service.js';
import { reconciliationProducer } from '../../infrastructure/queue/producers/reconciliation.producer.js';
import { NotFoundError } from '../../shared/errors/index.js';
import { asyncHandler } from '../../shared/utils/async-handler.js';
import { ApiResponse } from '../../shared/responses/api-response.js';

/**
 * Controller handling order lookups, customer address adjustments,
 * and payment reconciliation triggering.
 */
export class OrderController {
  static getById = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const order = await orderService.getOrder(id);
    ApiResponse.success(res, order);
  });

  static getByOrderNumber = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const orderNumber = Array.isArray(req.params.orderNumber) ? req.params.orderNumber[0] : req.params.orderNumber;
    const order = await orderRepository.findByOrderNumber(orderNumber);
    if (!order) {
      throw new NotFoundError(`Order ${orderNumber} not found`);
    }
    ApiResponse.success(res, order);
  });

  static listAll = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const limit = req.query.limit ? parseInt(req.query.limit as string, 10) : 50;
    const orders = await orderRepository.listAll(limit);
    ApiResponse.paginated(res, orders);
  });

  static updateAddress = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const { address, customerName, phone } = req.body;
    const order = await orderService.updateOrderAddress(id, address, customerName, phone);
    ApiResponse.success(res, order);
  });

  static payOrder = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const { successUrl, cancelUrl } = req.body;
    const result = await orderService.createPaymentSessionForOrder(id, { successUrl, cancelUrl });
    ApiResponse.success(res, result);
  });

  static triggerReconciliation = asyncHandler(async (_req: Request, res: Response): Promise<void> => {
    await reconciliationProducer.triggerReconciliation(0, 'manual_api').catch(() => {});
    const summary = await paymentScheduler.runReconciliation(true);
    ApiResponse.success(res, summary, 'Payment reconciliation cycle completed successfully');
  });

  static requestReturn = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const { reason } = req.body || {};
    const result = await orderService.requestOrderReturn(id, reason);
    ApiResponse.success(
      res,
      result,
      'Order return requested successfully. Refund is being processed in the background.'
    );
  });
}

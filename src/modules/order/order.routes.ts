import { Router } from 'express';
import { OrderController } from './order.controller.js';
import { InvoiceController } from '../invoice/invoice.controller.js';
import { optionalAuth } from '../../shared/middleware/auth.middleware.js';

const router = Router();

router.get('/', OrderController.listAll);
router.get('/:id', OrderController.getById);
router.get('/:id/invoice', optionalAuth, InvoiceController.getByOrderId);
router.get('/:id/invoice/download', optionalAuth, InvoiceController.downloadByOrderId);
router.get('/number/:orderNumber', OrderController.getByOrderNumber);
router.post('/:id/pay', OrderController.payOrder);
router.patch('/:id/address', OrderController.updateAddress);
router.post('/:id/return', OrderController.requestReturn);
router.post('/reconcile-schedule', OrderController.triggerReconciliation);
router.get('/reconcile-schedule', OrderController.triggerReconciliation);

export default router;

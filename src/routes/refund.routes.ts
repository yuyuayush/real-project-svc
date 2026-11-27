import { Router } from 'express';
import { refundController } from '../controllers/refund.controller.js';
import { optionalAuth } from '../shared/middleware/auth.middleware.js';

const router = Router();

router.use(optionalAuth);

// Initiate / request a refund
router.post('/', refundController.createRefund);

// Query all refunds (paginated & filtered)
router.get('/', refundController.listRefunds);

// Query refunds by order ID
router.get('/order/:orderId', refundController.getRefundsByOrderId);

// Query single refund detail by ID or refundNumber
router.get('/:id', refundController.getRefundById);

// Reconcile single refund against Stripe in real time
router.post('/:id/reconcile', refundController.reconcileRefund);

// Enqueue background refund reconciliation sweep to BullMQ worker
router.post('/sweep', refundController.triggerSweep);

export default router;

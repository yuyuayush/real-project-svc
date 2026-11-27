import { Router } from 'express';
import { PaymentController } from './payment.controller.js';
import { paymentRateLimiter } from '../../shared/middleware/rate-limiter.middleware.js';

const router = Router();

router.post('/create-intent', paymentRateLimiter, PaymentController.createIntent);
router.post('/refund', PaymentController.refund);
router.post('/simulate-success/:orderId', PaymentController.simulateSuccess);

export default router;

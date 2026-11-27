import { Router } from 'express';
import { CheckoutController } from './checkout.controller.js';
import { paymentRateLimiter } from '../../shared/middleware/rate-limiter.middleware.js';

const router = Router();

router.post('/create-session', paymentRateLimiter, CheckoutController.createSession);
router.post('/create-intent-order', paymentRateLimiter, CheckoutController.createPaymentIntentOrder);
router.post('/confirm-payment', paymentRateLimiter, CheckoutController.confirmPayment);
router.post('/record-failure', paymentRateLimiter, CheckoutController.recordPaymentFailure);
router.get('/verify-session', CheckoutController.verifySession);

export default router;

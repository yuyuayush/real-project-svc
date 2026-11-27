import { Router, raw } from 'express';
import { WebhookController } from './webhook.controller.js';

const router = Router();

// Webhook requires raw Buffer to verify Stripe's HMAC signature
router.post(
  '/stripe',
  raw({ type: 'application/json' }),
  WebhookController.handleStripe
);

export default router;

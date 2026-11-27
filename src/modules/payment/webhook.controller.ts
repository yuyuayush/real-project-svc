import { Request, Response } from 'express';
import { stripeService } from './stripe.service.js';
import { webhookService } from './webhook.service.js';
import { asyncHandler } from '../../shared/utils/async-handler.js';

/**
 * Controller handling incoming Stripe webhooks.
 * Uses express.raw body to cryptographically verify HMAC signatures.
 */
export class WebhookController {
  static handleStripe = asyncHandler(async (req: Request, res: Response): Promise<void> => {
    const signature = (req.headers['stripe-signature'] as string) || '';

    // req.body is raw Buffer because of express.raw middleware on this route
    const event = stripeService.constructWebhookEvent(req.body, signature);

    // Process event in background service with deduplication and idempotency
    const result = await webhookService.processStripeEvent(event);

    res.status(200).json({
      received: true,
      handled: result.handled,
      eventType: result.eventType,
    });
  });
}

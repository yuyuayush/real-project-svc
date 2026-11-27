import { env } from './env.js';

/**
 * Stripe configuration settings
 */
export const stripeConfig = {
  secretKey: env.STRIPE_SECRET_KEY,
  publishableKey: env.STRIPE_PUBLISHABLE_KEY,
  webhookSecret: env.STRIPE_WEBHOOK_SECRET,
  currency: env.STRIPE_CURRENCY,
  apiVersion: '2025-02-24.acacia' as const,
};

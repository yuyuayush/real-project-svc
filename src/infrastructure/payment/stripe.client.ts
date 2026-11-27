import Stripe from 'stripe';
import { env } from '../../config/env.js';

let stripeClientInstance: Stripe | null = null;

/**
 * Returns a configured, singleton Stripe SDK client instance.
 */
export function getStripeClient(): Stripe {
  if (!stripeClientInstance) {
    stripeClientInstance = new Stripe(env.STRIPE_SECRET_KEY, {
      typescript: true,
      apiVersion: '2026-03-25.dahlia' as any,
    });
  }
  return stripeClientInstance;
}

export const stripeClient = getStripeClient();

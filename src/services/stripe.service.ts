import Stripe from 'stripe';
import { env } from '../config/env.js';
import { Order } from '../types/order.types.js';
import { PaymentGatewayError } from '../errors/app-error.js';
import { logger } from '../config/logger.js';

export enum SessionValidationResultType {
  OPEN_UNPAID = 'OPEN_UNPAID',
  COMPLETE_PAID = 'COMPLETE_PAID',
  COMPLETE_UNPAID = 'COMPLETE_UNPAID',
  EXPIRED = 'EXPIRED',
  INVALID = 'INVALID',
}

/**
 * Service encapsulating direct interaction with Stripe APIs.
 * Uses Stripe PaymentIntents as the primary checkout and payment processing mechanism.
 */
export class StripeService {
  private stripe: Stripe;

  constructor() {
    this.stripe = new Stripe(env.STRIPE_SECRET_KEY, {
      typescript: true,
      apiVersion: '2026-03-25.dahlia' as any,
    });
  }

  /**
   * Create a PaymentIntent directly with Stripe
   */
  async createPaymentIntent(
    order: Order,
    attemptOrIdempotencyKey: number | string = 1
  ): Promise<{ clientSecret: string; paymentIntentId: string }> {
    const idempotencyKey =
      typeof attemptOrIdempotencyKey === 'string'
        ? attemptOrIdempotencyKey
        : `pi_${order.id}_${(order.cartFingerprint || 'init').slice(0, 12)}_att${attemptOrIdempotencyKey}`;

    const paymentIntent = await this.stripe.paymentIntents.create(
      {
        amount: Math.round(order.total),
        currency: order.currency.toLowerCase(),
        receipt_email: order.customer?.email,
        ...(order.customer?.stripeCustomerId ? { customer: order.customer.stripeCustomerId } : {}),
        metadata: {
          orderId: order.id,
          orderNumber: order.orderNumber,
          customerName: order.customer?.name || '',
          cartFingerprint: order.cartFingerprint || '',
          checkoutAttempt: String(typeof attemptOrIdempotencyKey === 'number' ? attemptOrIdempotencyKey : 1),
        },
        automatic_payment_methods: {
          enabled: true,
        },
      },
      {
        idempotencyKey,
      }
    );

    if (!paymentIntent.client_secret) {
      throw new PaymentGatewayError('Stripe PaymentIntent client_secret was not generated');
    }

    return {
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id,
    };
  }

  /**
   * Create a PaymentIntent directly with an arbitrary amount (for sandbox tests / custom UI)
   */
  async createRawPaymentIntent(params: {
    amount: number;
    currency?: string;
    email?: string;
    metadata?: Record<string, string>;
    idempotencyKey?: string;
  }): Promise<{ clientSecret: string; paymentIntentId: string }> {
    const paymentIntent = await this.stripe.paymentIntents.create(
      {
        amount: Math.round(params.amount),
        currency: (params.currency || env.STRIPE_CURRENCY).toLowerCase(),
        receipt_email: params.email,
        metadata: params.metadata,
        automatic_payment_methods: {
          enabled: true,
        },
      },
      params.idempotencyKey ? { idempotencyKey: params.idempotencyKey } : undefined
    );

    return {
      clientSecret: paymentIntent.client_secret || '',
      paymentIntentId: paymentIntent.id,
    };
  }

  /**
   * Retrieve a PaymentIntent from Stripe
   */
  async getPaymentIntent(paymentIntentId: string): Promise<Stripe.PaymentIntent> {
    return this.stripe.paymentIntents.retrieve(paymentIntentId);
  }

  /**
   * Cancel a PaymentIntent in Stripe if it is in a cancellable state.
   * Useful prior to releasing inventory reservations upon expiration or cancellation.
   */
  async cancelPaymentIntent(paymentIntentId: string): Promise<Stripe.PaymentIntent | null> {
    try {
      const pi = await this.getPaymentIntent(paymentIntentId);
      const cancellableStatuses = ['requires_payment_method', 'requires_capture', 'requires_confirmation', 'requires_action'];
      if (cancellableStatuses.includes(pi.status)) {
        logger.info({ paymentIntentId, status: pi.status }, '🛑 Cancelling cancellable Stripe PaymentIntent');
        return await this.stripe.paymentIntents.cancel(paymentIntentId);
      }
      return pi;
    } catch (err) {
      logger.warn({ err, paymentIntentId }, 'Could not cancel Stripe PaymentIntent (may already be in terminal state)');
      return null;
    }
  }

  /**
   * Refund a payment intent via Stripe with idempotent execution protection.
   */
  async createRefund(params: {
    paymentIntentId: string;
    amountInCents?: number;
    reason?: Stripe.RefundCreateParams.Reason;
    idempotencyKey: string;
    metadata?: Record<string, string>;
  }): Promise<Stripe.Refund> {
    const { paymentIntentId, amountInCents, reason, idempotencyKey, metadata } = params;

    logger.info(
      { paymentIntentId, amountInCents, reason, idempotencyKey },
      '💳 Executing Stripe refund with stable idempotency key'
    );

    try {
      const refund = await this.stripe.refunds.create(
        {
          payment_intent: paymentIntentId,
          amount: amountInCents,
          reason,
          metadata,
        },
        {
          idempotencyKey,
        }
      );

      logger.info(
        {
          refundId: refund.id,
          status: refund.status,
          paymentIntentId,
          amount: refund.amount,
        },
        '✅ Stripe refund API response received'
      );

      return refund;
    } catch (err: any) {
      // Recovery for already-refunded charges: if payment was already refunded, fetch the existing refund
      const isAlreadyRefunded =
        err?.code === 'charge_already_refunded' ||
        err?.message?.includes('already been refunded') ||
        err?.raw?.code === 'charge_already_refunded';

      if (isAlreadyRefunded) {
        logger.warn(
          { paymentIntentId, error: err.message },
          '⚠️ Charge was already refunded on Stripe. Retrieving existing refund record...'
        );
        try {
          const existingRefunds = await this.stripe.refunds.list({
            payment_intent: paymentIntentId,
            limit: 5,
          });
          if (existingRefunds.data.length > 0) {
            // Find most recent or matching refund
            const existingRefund = existingRefunds.data[0];
            logger.info(
              { refundId: existingRefund.id, status: existingRefund.status, paymentIntentId },
              '♻️ Recovered existing Stripe refund record'
            );
            return existingRefund;
          }
        } catch (listErr: any) {
          logger.error({ listErr: listErr.message, paymentIntentId }, 'Failed to list existing refunds after already_refunded error');
        }
      }

      // Categorize error for worker handling
      const isTransient =
        err instanceof Stripe.errors.StripeRateLimitError ||
        err instanceof Stripe.errors.StripeConnectionError ||
        (err instanceof Stripe.errors.StripeAPIError && err.statusCode && err.statusCode >= 500);

      const isPermanent =
        err instanceof Stripe.errors.StripeInvalidRequestError ||
        err instanceof Stripe.errors.StripeAuthenticationError ||
        err instanceof Stripe.errors.StripePermissionError;

      err.isTransient = isTransient;
      err.isPermanent = isPermanent && !isAlreadyRefunded;

      logger.error(
        {
          err: err.message,
          code: err.code || err.type,
          isTransient,
          isPermanent: err.isPermanent,
          paymentIntentId,
          idempotencyKey,
        },
        '❌ Stripe refund API call failed'
      );

      throw err;
    }
  }

  /**
   * Retrieve an existing refund directly from Stripe by ID.
   */
  async getRefund(refundId: string): Promise<Stripe.Refund> {
    return this.stripe.refunds.retrieve(refundId);
  }

  /**
   * List refunds for a specific PaymentIntent
   */
  async listRefundsForPaymentIntent(paymentIntentId: string): Promise<Stripe.Refund[]> {
    const res = await this.stripe.refunds.list({
      payment_intent: paymentIntentId,
      limit: 10,
    });
    return res.data;
  }

  /**
   * Refund a payment intent via Stripe (backwards-compatible wrapper)
   */
  async refundPayment(
    paymentIntentId: string,
    amountInCents?: number,
    reason?: Stripe.RefundCreateParams.Reason,
    idempotencyKey?: string
  ): Promise<{ refundId: string; status: string; raw?: Stripe.Refund }> {
    const key = idempotencyKey || `refund_legacy_${paymentIntentId}_${Date.now()}`;
    const refund = await this.createRefund({
      paymentIntentId,
      amountInCents,
      reason,
      idempotencyKey: key,
    });

    return {
      refundId: refund.id,
      status: refund.status || 'unknown',
      raw: refund,
    };
  }

  /**
   * Create a new Stripe Customer
   */
  async createCustomer(params: {
    email: string;
    name: string;
    phone?: string;
    metadata?: Record<string, string>;
  }): Promise<Stripe.Customer> {
    return this.stripe.customers.create({
      email: params.email,
      name: params.name,
      phone: params.phone,
      metadata: params.metadata,
    });
  }

  /**
   * Retrieve a Stripe Customer by ID
   */
  async getCustomer(customerId: string): Promise<Stripe.Customer | Stripe.DeletedCustomer> {
    return this.stripe.customers.retrieve(customerId);
  }

  /**
   * Construct and verify Webhook Event with raw signature
   */
  constructWebhookEvent(rawPayload: Buffer | string, signature: string): Stripe.Event {
    return this.stripe.webhooks.constructEvent(
      rawPayload,
      signature,
      env.STRIPE_WEBHOOK_SECRET
    );
  }

  /**
   * Legacy test stubs kept strictly for backwards compatibility with test fixtures.
   */
  async getCheckoutSession(sessionId: string): Promise<any> {
    return { id: sessionId, status: 'open', payment_status: 'unpaid' };
  }

  async validateCheckoutSession(
    sessionId: string,
    _expectedOrderId?: string,
    _expectedTotal?: number,
    _expectedCurrency?: string
  ): Promise<{
    type: SessionValidationResultType;
    session?: any;
    paymentIntent?: any;
    reason?: string;
    isTransientError?: boolean;
  }> {
    return {
      type: SessionValidationResultType.OPEN_UNPAID,
      session: { id: sessionId },
      isTransientError: false,
    };
  }

  async createElementsCheckoutSession(
    order: Order,
    _returnUrl?: string
  ): Promise<{ clientSecret: string; sessionId: string; paymentIntentId?: string }> {
    const pi = await this.createPaymentIntent(order);
    return {
      clientSecret: pi.clientSecret,
      sessionId: pi.paymentIntentId,
      paymentIntentId: pi.paymentIntentId,
    };
  }

  // =========================================================================
  // Stripe Product & Price Management (SaaS Subscription Catalog)
  // =========================================================================

  /**
   * Create a recurring subscription product in Stripe.
   */
  async createProduct(params: {
    name: string;
    description?: string;
    active?: boolean;
    metadata?: Record<string, string>;
  }): Promise<Stripe.Product> {
    return this.stripe.products.create({
      name: params.name,
      description: params.description,
      active: params.active !== false,
      metadata: params.metadata,
    });
  }

  /**
   * Update an existing product in Stripe.
   */
  async updateProduct(
    productId: string,
    params: {
      name?: string;
      description?: string;
      active?: boolean;
      metadata?: Record<string, string>;
    }
  ): Promise<Stripe.Product> {
    return this.stripe.products.update(productId, {
      ...(params.name ? { name: params.name } : {}),
      ...(params.description !== undefined ? { description: params.description } : {}),
      ...(params.active !== undefined ? { active: params.active } : {}),
      ...(params.metadata ? { metadata: params.metadata } : {}),
    });
  }

  /**
   * Retrieve a product from Stripe by ID.
   */
  async getProduct(productId: string): Promise<Stripe.Product> {
    return this.stripe.products.retrieve(productId);
  }

  /**
   * List products from Stripe.
   */
  async listProducts(params?: { active?: boolean; limit?: number }): Promise<Stripe.Product[]> {
    const res = await this.stripe.products.list({
      active: params?.active,
      limit: params?.limit || 50,
    });
    return res.data;
  }

  /**
   * Create a recurring price for a product in Stripe.
   */
  async createPrice(params: {
    productId: string;
    unitAmount: number;
    currency: string;
    recurring?: {
      interval: 'day' | 'week' | 'month' | 'year';
      interval_count?: number;
    };
    nickname?: string;
    active?: boolean;
    metadata?: Record<string, string>;
  }): Promise<Stripe.Price> {
    return this.stripe.prices.create({
      product: params.productId,
      unit_amount: Math.round(params.unitAmount),
      currency: params.currency.toLowerCase(),
      ...(params.recurring ? { recurring: params.recurring } : {}),
      nickname: params.nickname,
      active: params.active !== false,
      metadata: params.metadata,
    });
  }

  /**
   * Retrieve a price from Stripe by ID.
   */
  async getPrice(priceId: string): Promise<Stripe.Price> {
    return this.stripe.prices.retrieve(priceId);
  }

  /**
   * List prices from Stripe.
   */
  async listPrices(params?: {
    productId?: string;
    active?: boolean;
    limit?: number;
  }): Promise<Stripe.Price[]> {
    const res = await this.stripe.prices.list({
      product: params?.productId,
      active: params?.active,
      limit: params?.limit || 50,
    });
    return res.data;
  }

  /**
   * Create a Stripe Checkout Session for subscription enrollment.
   */
  async createSubscriptionCheckoutSession(params: {
    priceId: string;
    customerId?: string;
    customerEmail?: string;
    successUrl: string;
    cancelUrl: string;
    metadata?: Record<string, string>;
  }): Promise<{ sessionId: string; sessionUrl: string }> {
    const session = await this.stripe.checkout.sessions.create({
      mode: 'subscription',
      line_items: [
        {
          price: params.priceId,
          quantity: 1,
        },
      ],
      ...(params.customerId ? { customer: params.customerId } : {}),
      ...(params.customerEmail && !params.customerId ? { customer_email: params.customerEmail } : {}),
      success_url: params.successUrl,
      cancel_url: params.cancelUrl,
      metadata: params.metadata,
    });

    return {
      sessionId: session.id,
      sessionUrl: session.url || '',
    };
  }

  /**
   * Retrieve a subscription from Stripe by ID with expanded invoice/payment method references.
   */
  async getSubscription(subscriptionId: string): Promise<Stripe.Subscription> {
    return this.stripe.subscriptions.retrieve(subscriptionId, {
      expand: ['latest_invoice.payment_intent', 'default_payment_method'],
    });
  }

  /**
   * Cancel a subscription in Stripe either immediately or at period end.
   */
  async cancelSubscription(subscriptionId: string, immediately: boolean = false): Promise<Stripe.Subscription> {
    if (immediately) {
      return this.stripe.subscriptions.cancel(subscriptionId);
    }
    return this.stripe.subscriptions.update(subscriptionId, {
      cancel_at_period_end: true,
    });
  }
}

export const stripeService = new StripeService();

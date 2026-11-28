import Stripe from 'stripe';
import { ClientSession } from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import {
  SubscriptionModel,
  SubscriptionPlanModel,
  SubscriptionPriceModel,
  SubscriptionInvoiceModel,
  SubscriptionPaymentModel,
  SubscriptionChangeModel,
  BillingCustomerModel,
  BillingWebhookEventModel,
  SubscriptionCheckoutAttemptModel,
  UserModel,
} from '../models/index.js';
import {
  SubscriptionStatus,
  BillingInterval,
  SubscriptionInvoiceStatus,
  SubscriptionPaymentStatus,
  SubscriptionChangeType,
  SubscriptionChangeStatus,
  BillingWebhookStatus,
  TaxExemptionStatus,
} from '../constants/subscription-enums.js';
import { stripeService } from './stripe.service.js';
import { logger } from '../config/logger.js';

export interface RecordCheckoutAttemptParams {
  planId: string;
  planCode: string;
  priceId: string;
  stripePriceId: string;
  amount: number;
  currency: string;
  userId?: string;
  customerEmail?: string;
  attemptNumber?: number;
  stripeSessionId?: string;
  stripeCustomerId?: string;
  metadata?: Record<string, unknown>;
}

export class SubscriptionBillingService {
  /**
   * 1. Record a new subscription checkout attempt for end-to-end tracking
   */
  async recordCheckoutAttempt(params: RecordCheckoutAttemptParams): Promise<{
    attemptId: string;
    attemptNumber: number;
  }> {
    let attemptNumber = params.attemptNumber;

    if (!attemptNumber) {
      try {
        const query: Record<string, unknown> = { planCode: params.planCode };
        if (params.userId) query.userId = params.userId;
        else if (params.customerEmail) query.customerEmail = params.customerEmail.toLowerCase();

        const priorCount = await SubscriptionCheckoutAttemptModel.countDocuments(query);
        attemptNumber = priorCount + 1;
      } catch {
        attemptNumber = 1;
      }
    }

    const attemptId = `att_sub_${uuidv4().replace(/-/g, '').slice(0, 14)}`;

    try {
      await SubscriptionCheckoutAttemptModel.create({
        id: attemptId,
        attemptId,
        attemptNumber,
        userId: params.userId,
        customerEmail: params.customerEmail?.toLowerCase(),
        planId: params.planId,
        planCode: params.planCode,
        priceId: params.priceId,
        stripePriceId: params.stripePriceId,
        stripeSessionId: params.stripeSessionId,
        stripeCustomerId: params.stripeCustomerId,
        amount: params.amount,
        currency: params.currency.toUpperCase(),
        status: 'INITIATED',
        metadata: params.metadata || {},
      });

      logger.info(
        { attemptId, attemptNumber, planCode: params.planCode, userId: params.userId },
        'Recorded subscription checkout attempt'
      );
    } catch (err: any) {
      logger.warn({ err: err.message, attemptId }, 'Failed to persist checkout attempt to database');
    }

    return { attemptId, attemptNumber };
  }

  /**
   * 2. Update checkout attempt status (e.g. INITIATED, COMPLETED, EXPIRED, FAILED)
   */
  async updateCheckoutAttemptStatus(
    stripeSessionId: string,
    status: 'INITIATED' | 'COMPLETED' | 'EXPIRED' | 'FAILED',
    metadataUpdates?: Record<string, unknown>,
    session?: ClientSession
  ): Promise<void> {
    try {
      await SubscriptionCheckoutAttemptModel.findOneAndUpdate(
        { stripeSessionId },
        {
          $set: {
            status,
            updatedAt: new Date(),
            ...(metadataUpdates ? { metadata: metadataUpdates } : {}),
          },
        },
        session ? { session } : {}
      );
    } catch (err: any) {
      logger.warn({ err: err.message, stripeSessionId }, 'Failed to update checkout attempt status');
    }
  }

  /**
   * 3. Handle checkout.session.completed for subscriptions
   */
  async handleCheckoutSessionCompleted(
    stripeSession: Stripe.Checkout.Session,
    session?: ClientSession
  ): Promise<void> {
    const stripeSubscriptionId =
      typeof stripeSession.subscription === 'string'
        ? stripeSession.subscription
        : stripeSession.subscription?.id;

    const stripeCustomerId =
      typeof stripeSession.customer === 'string'
        ? stripeSession.customer
        : stripeSession.customer?.id;

    const customerEmail =
      stripeSession.customer_details?.email ||
      stripeSession.customer_email ||
      stripeSession.metadata?.customerEmail;

    const userId = stripeSession.metadata?.userId || stripeSession.client_reference_id;
    const checkoutAttempt = stripeSession.metadata?.checkoutAttempt
      ? Number(stripeSession.metadata.checkoutAttempt)
      : 1;

    logger.info(
      {
        sessionId: stripeSession.id,
        stripeSubscriptionId,
        stripeCustomerId,
        customerEmail,
        userId,
        checkoutAttempt,
      },
      'Processing completed subscription checkout session'
    );

    // Update checkout attempt status to COMPLETED
    await this.updateCheckoutAttemptStatus(
      stripeSession.id,
      'COMPLETED',
      { stripeSubscriptionId, stripeCustomerId, completedAt: new Date() },
      session
    );

    // Resolve or create BillingCustomer
    let billingCustomer = null;
    if (stripeCustomerId) {
      billingCustomer = await this.ensureBillingCustomer({
        stripeCustomerId,
        userId: userId ?? undefined,
        email: customerEmail || 'customer@example.com',
        name: stripeSession.customer_details?.name || undefined,
        phone: stripeSession.customer_details?.phone || undefined,
        currency: stripeSession.currency?.toUpperCase() || 'USD',
        session,
      });
    }

    // Retrieve full live subscription from Stripe to get authoritative state & periods
    if (stripeSubscriptionId) {
      try {
        const fullSubscription = await stripeService.getSubscription(stripeSubscriptionId);
        await this.syncStripeSubscriptionToDatabase(fullSubscription, session, {
          userId: userId || billingCustomer?.userId,
          billingCustomerId: billingCustomer?.id,
          checkoutSessionId: stripeSession.id,
          checkoutAttempt,
          planId: stripeSession.metadata?.planId,
          priceId: stripeSession.metadata?.priceId,
        });
      } catch (err: any) {
        logger.warn(
          { err: err.message, stripeSubscriptionId },
          'Could not retrieve full subscription from Stripe; attempting fallback sync'
        );
      }
    }
  }

  /**
   * 4. Handle checkout.session.expired for subscriptions
   */
  async handleCheckoutSessionExpired(
    stripeSession: Stripe.Checkout.Session,
    session?: ClientSession
  ): Promise<void> {
    logger.info({ sessionId: stripeSession.id }, 'Subscription checkout session expired');
    await this.updateCheckoutAttemptStatus(stripeSession.id, 'EXPIRED', undefined, session);
  }

  /**
   * 5. Handle customer.subscription.created
   */
  async handleSubscriptionCreated(
    subscription: Stripe.Subscription,
    session?: ClientSession
  ): Promise<void> {
    logger.info({ subscriptionId: subscription.id, status: subscription.status }, 'Stripe subscription created');

    const synced = await this.syncStripeSubscriptionToDatabase(subscription, session);

    // Record audit history
    if (synced) {
      await this.recordSubscriptionChange({
        userId: synced.userId,
        subscriptionId: synced.id,
        newPlanId: synced.planId,
        newPriceId: synced.priceId,
        changeType: SubscriptionChangeType.NEW_SUBSCRIPTION,
        status: SubscriptionChangeStatus.COMPLETED,
        stripeOperationId: subscription.id,
        session,
      });
    }
  }

  /**
   * 6. Handle customer.subscription.updated (renewals, plan changes, cancellations at period end)
   */
  async handleSubscriptionUpdated(
    subscription: Stripe.Subscription,
    session?: ClientSession
  ): Promise<void> {
    logger.info(
      {
        subscriptionId: subscription.id,
        status: subscription.status,
        cancelAtPeriodEnd: subscription.cancel_at_period_end,
      },
      'Stripe subscription updated'
    );

    const existing = await SubscriptionModel.findOne(
      { stripeSubscriptionId: subscription.id },
      null,
      session ? { session } : {}
    ).lean();

    const synced = await this.syncStripeSubscriptionToDatabase(subscription, session);

    // Audit plan upgrades, downgrades, or cancellations
    if (existing && synced) {
      if (existing.priceId !== synced.priceId || existing.planId !== synced.planId) {
        const isUpgrade = synced.unitAmount >= existing.unitAmount;
        await this.recordSubscriptionChange({
          userId: synced.userId,
          subscriptionId: synced.id,
          previousPlanId: existing.planId,
          newPlanId: synced.planId,
          previousPriceId: existing.priceId,
          newPriceId: synced.priceId,
          changeType: isUpgrade ? SubscriptionChangeType.UPGRADE : SubscriptionChangeType.DOWNGRADE,
          status: SubscriptionChangeStatus.COMPLETED,
          stripeOperationId: subscription.id,
          session,
        });
      }

      if (!existing.cancelAtPeriodEnd && subscription.cancel_at_period_end) {
        await this.recordSubscriptionChange({
          userId: synced.userId,
          subscriptionId: synced.id,
          changeType: SubscriptionChangeType.CANCELLATION,
          status: SubscriptionChangeStatus.COMPLETED,
          stripeOperationId: subscription.id,
          metadata: { cancelAt: subscription.cancel_at },
          session,
        });
      }
    }
  }

  /**
   * 7. Handle customer.subscription.deleted (immediate cancellation or period-end termination)
   */
  async handleSubscriptionDeleted(
    subscription: Stripe.Subscription,
    session?: ClientSession
  ): Promise<void> {
    logger.info({ subscriptionId: subscription.id }, 'Stripe subscription deleted/terminated');

    const endedAt = subscription.ended_at ? new Date(subscription.ended_at * 1000) : new Date();
    const canceledAt = subscription.canceled_at ? new Date(subscription.canceled_at * 1000) : new Date();
    const reason = (subscription as any).cancellation_details?.reason || 'Canceled in Stripe';

    const updated = await SubscriptionModel.findOneAndUpdate(
      { stripeSubscriptionId: subscription.id },
      {
        $set: {
          status: SubscriptionStatus.CANCELED,
          endedAt,
          canceledAt,
          cancellationReason: reason,
          syncedAt: new Date(),
        },
      },
      { new: true, ...(session ? { session } : {}) }
    ).lean();

    if (updated) {
      await this.recordSubscriptionChange({
        userId: updated.userId,
        subscriptionId: updated.id,
        changeType: SubscriptionChangeType.CANCELLATION,
        status: SubscriptionChangeStatus.COMPLETED,
        stripeOperationId: subscription.id,
        session,
      });
    }
  }

  /**
   * 8. Handle customer.subscription.paused
   */
  async handleSubscriptionPaused(
    subscription: Stripe.Subscription,
    session?: ClientSession
  ): Promise<void> {
    logger.info({ subscriptionId: subscription.id }, 'Stripe subscription paused');

    await SubscriptionModel.findOneAndUpdate(
      { stripeSubscriptionId: subscription.id },
      {
        $set: {
          status: SubscriptionStatus.PAUSED,
          pausedAt: new Date(),
          syncedAt: new Date(),
        },
      },
      session ? { session } : {}
    );
  }

  /**
   * 9. Handle customer.subscription.resumed
   */
  async handleSubscriptionResumed(
    subscription: Stripe.Subscription,
    session?: ClientSession
  ): Promise<void> {
    logger.info({ subscriptionId: subscription.id }, 'Stripe subscription resumed');

    await SubscriptionModel.findOneAndUpdate(
      { stripeSubscriptionId: subscription.id },
      {
        $set: {
          status: SubscriptionStatus.ACTIVE,
          resumesAt: new Date(),
          pausedAt: null,
          syncedAt: new Date(),
        },
      },
      session ? { session } : {}
    );
  }

  /**
   * 10. Handle customer.subscription.trial_will_end
   */
  async handleSubscriptionTrialWillEnd(
    subscription: Stripe.Subscription,
    _session?: ClientSession
  ): Promise<void> {
    logger.info(
      { subscriptionId: subscription.id, trialEnd: subscription.trial_end },
      'Stripe subscription trial will end soon'
    );
  }

  /**
   * 11. Handle invoice.paid
   */
  async handleInvoicePaid(
    invoice: Stripe.Invoice,
    session?: ClientSession
  ): Promise<void> {
    logger.info(
      { invoiceId: invoice.id, amountPaid: invoice.amount_paid, subscriptionId: invoice.subscription },
      'Stripe invoice paid'
    );

    const stripeSubscriptionId =
      typeof invoice.subscription === 'string'
        ? invoice.subscription
        : (invoice.subscription as any)?.id;

    const stripeCustomerId =
      typeof invoice.customer === 'string'
        ? invoice.customer
        : (invoice.customer as any)?.id;

    const paymentIntentId =
      typeof invoice.payment_intent === 'string'
        ? invoice.payment_intent
        : (invoice.payment_intent as any)?.id;

    const chargeId =
      typeof (invoice as any).charge === 'string'
        ? (invoice as any).charge
        : (invoice as any).charge?.id;

    // Resolve matching local subscription & user
    let subscriptionDoc = null;
    if (stripeSubscriptionId) {
      subscriptionDoc = await SubscriptionModel.findOne(
        { stripeSubscriptionId },
        null,
        session ? { session } : {}
      ).lean();
    }

    const userId =
      subscriptionDoc?.userId ||
      (await this.resolveUserIdByStripeCustomer(stripeCustomerId, session)) ||
      'usr_anonymous';

    // 1. Upsert SubscriptionInvoice
    const periodStart = invoice.period_start ? new Date(invoice.period_start * 1000) : new Date();
    const periodEnd = invoice.period_end ? new Date(invoice.period_end * 1000) : new Date();
    const paidAt = (invoice as any).status_transitions?.paid_at
      ? new Date((invoice as any).status_transitions.paid_at * 1000)
      : new Date();

    const invoiceLines = (invoice.lines?.data || []).map((line: any) => ({
      id: line.id,
      stripeLineItemId: line.id,
      description: line.description || 'Subscription recurring line item',
      amount: line.amount,
      currency: (line.currency || invoice.currency).toUpperCase(),
      quantity: line.quantity || 1,
      unitAmount: line.unit_amount_excluding_tax ? Number(line.unit_amount_excluding_tax) : line.amount,
      stripePriceId: typeof line.price === 'string' ? line.price : line.price?.id,
      proration: Boolean(line.proration),
      periodStart: line.period?.start ? new Date(line.period.start * 1000) : undefined,
      periodEnd: line.period?.end ? new Date(line.period.end * 1000) : undefined,
    }));

    const invoiceDoc = await SubscriptionInvoiceModel.findOneAndUpdate(
      { stripeInvoiceId: invoice.id },
      {
        $set: {
          id: `inv_${invoice.id}`,
          userId,
          subscriptionId: subscriptionDoc?.id,
          stripeInvoiceId: invoice.id,
          stripeCustomerId,
          stripeSubscriptionId,
          invoiceNumber: invoice.number || undefined,
          status: SubscriptionInvoiceStatus.PAID,
          currency: invoice.currency.toUpperCase(),
          subtotal: invoice.subtotal,
          total: invoice.total,
          amountPaid: invoice.amount_paid,
          amountDue: invoice.amount_due,
          amountRemaining: invoice.amount_remaining,
          tax: invoice.tax || 0,
          discount: (invoice as any).total_discount_amounts?.reduce((acc: number, d: any) => acc + (d.amount || 0), 0) || 0,
          billingReason: invoice.billing_reason || undefined,
          invoicePdfUrl: invoice.invoice_pdf || undefined,
          hostedInvoiceUrl: invoice.hosted_invoice_url || undefined,
          periodStart,
          periodEnd,
          paidAt,
          attemptCount: invoice.attempt_count || 1,
          lines: invoiceLines,
        },
      },
      { upsert: true, new: true, ...(session ? { session } : {}) }
    ).lean();

    // 2. Record SubscriptionPayment
    if (invoice.amount_paid > 0) {
      await SubscriptionPaymentModel.findOneAndUpdate(
        { id: `pay_${invoice.id}` },
        {
          $set: {
            id: `pay_${invoice.id}`,
            userId,
            subscriptionId: subscriptionDoc?.id,
            invoiceId: invoiceDoc?.id,
            stripePaymentIntentId: paymentIntentId,
            stripeChargeId: chargeId,
            stripeCustomerId,
            amount: invoice.amount_paid,
            currency: invoice.currency.toUpperCase(),
            status: SubscriptionPaymentStatus.SUCCEEDED,
            paidAt,
            receiptUrl: (invoice as any).hosted_invoice_url || undefined,
          },
        },
        { upsert: true, ...(session ? { session } : {}) }
      );
    }

    // 3. Update subscription status & latest invoice
    if (stripeSubscriptionId) {
      await SubscriptionModel.findOneAndUpdate(
        { stripeSubscriptionId },
        {
          $set: {
            status: SubscriptionStatus.ACTIVE,
            latestInvoiceId: invoice.id,
            latestPaymentIntentId: paymentIntentId,
            syncedAt: new Date(),
          },
        },
        session ? { session } : {}
      );
    }

    // 4. Update BillingCustomer delinquency
    if (stripeCustomerId) {
      await BillingCustomerModel.findOneAndUpdate(
        { stripeCustomerId },
        { $set: { delinquent: false } },
        session ? { session } : {}
      );
    }
  }

  /**
   * 12. Handle invoice.payment_failed
   */
  async handleInvoicePaymentFailed(
    invoice: Stripe.Invoice,
    session?: ClientSession
  ): Promise<void> {
    logger.warn(
      { invoiceId: invoice.id, subscriptionId: invoice.subscription, attemptCount: invoice.attempt_count },
      'Stripe invoice payment failed'
    );

    const stripeSubscriptionId =
      typeof invoice.subscription === 'string'
        ? invoice.subscription
        : (invoice.subscription as any)?.id;

    const stripeCustomerId =
      typeof invoice.customer === 'string'
        ? invoice.customer
        : (invoice.customer as any)?.id;

    const paymentIntentId =
      typeof invoice.payment_intent === 'string'
        ? invoice.payment_intent
        : (invoice.payment_intent as any)?.id;

    const failureMessage =
      (invoice as any).last_finalization_error?.message ||
      'Recurring invoice payment attempt was declined by the issuing bank.';

    // 1. Mark Invoice as OPEN or UNCOLLECTIBLE
    const nextPaymentAttempt = invoice.next_payment_attempt
      ? new Date(invoice.next_payment_attempt * 1000)
      : undefined;

    await SubscriptionInvoiceModel.findOneAndUpdate(
      { stripeInvoiceId: invoice.id },
      {
        $set: {
          status: SubscriptionInvoiceStatus.OPEN,
          attemptCount: invoice.attempt_count || 1,
          nextPaymentAttempt,
          amountDue: invoice.amount_due,
          amountRemaining: invoice.amount_remaining,
        },
      },
      session ? { session } : {}
    );

    // 2. Record Payment Failure
    await SubscriptionPaymentModel.create(
      [
        {
          id: `pay_fail_${invoice.id}_${invoice.attempt_count || 1}`,
          userId: (await this.resolveUserIdByStripeCustomer(stripeCustomerId, session)) || 'usr_anonymous',
          stripePaymentIntentId: paymentIntentId,
          stripeCustomerId,
          amount: invoice.amount_due,
          currency: invoice.currency.toUpperCase(),
          status: SubscriptionPaymentStatus.FAILED,
          failureMessage,
        },
      ],
      session ? { session } : {}
    );

    // 3. Mark Subscription as PAST_DUE
    if (stripeSubscriptionId) {
      await SubscriptionModel.findOneAndUpdate(
        { stripeSubscriptionId },
        {
          $set: {
            status: SubscriptionStatus.PAST_DUE,
            latestInvoiceId: invoice.id,
            syncedAt: new Date(),
          },
        },
        session ? { session } : {}
      );
    }

    // 4. Mark BillingCustomer as delinquent
    if (stripeCustomerId) {
      await BillingCustomerModel.findOneAndUpdate(
        { stripeCustomerId },
        { $set: { delinquent: true } },
        session ? { session } : {}
      );
    }
  }

  /**
   * 13. Handle invoice.payment_action_required (3D Secure / SCA)
   */
  async handleInvoicePaymentActionRequired(
    invoice: Stripe.Invoice,
    session?: ClientSession
  ): Promise<void> {
    logger.info({ invoiceId: invoice.id }, 'Stripe invoice payment requires customer action (3DS/SCA)');

    await SubscriptionInvoiceModel.findOneAndUpdate(
      { stripeInvoiceId: invoice.id },
      {
        $set: {
          status: SubscriptionInvoiceStatus.OPEN,
          hostedInvoiceUrl: invoice.hosted_invoice_url || undefined,
        },
      },
      session ? { session } : {}
    );
  }

  /**
   * 14. Handle invoice.finalized
   */
  async handleInvoiceFinalized(
    invoice: Stripe.Invoice,
    session?: ClientSession
  ): Promise<void> {
    logger.info({ invoiceId: invoice.id, total: invoice.total }, 'Stripe invoice finalized');

    const stripeCustomerId =
      typeof invoice.customer === 'string'
        ? invoice.customer
        : (invoice.customer as any)?.id;

    const stripeSubscriptionId =
      typeof invoice.subscription === 'string'
        ? invoice.subscription
        : (invoice.subscription as any)?.id;

    const userId =
      (await this.resolveUserIdByStripeCustomer(stripeCustomerId, session)) || 'usr_anonymous';

    const periodStart = invoice.period_start ? new Date(invoice.period_start * 1000) : new Date();
    const periodEnd = invoice.period_end ? new Date(invoice.period_end * 1000) : new Date();

    await SubscriptionInvoiceModel.findOneAndUpdate(
      { stripeInvoiceId: invoice.id },
      {
        $set: {
          id: `inv_${invoice.id}`,
          userId,
          stripeInvoiceId: invoice.id,
          stripeCustomerId,
          stripeSubscriptionId,
          invoiceNumber: invoice.number || undefined,
          status: SubscriptionInvoiceStatus.OPEN,
          currency: invoice.currency.toUpperCase(),
          subtotal: invoice.subtotal,
          total: invoice.total,
          amountDue: invoice.amount_due,
          amountRemaining: invoice.amount_remaining,
          invoicePdfUrl: invoice.invoice_pdf || undefined,
          hostedInvoiceUrl: invoice.hosted_invoice_url || undefined,
          periodStart,
          periodEnd,
        },
      },
      { upsert: true, ...(session ? { session } : {}) }
    );
  }

  /**
   * 15. Record audit for all processed billing webhook events
   */
  async recordBillingWebhookAudit(
    event: Stripe.Event,
    session?: ClientSession
  ): Promise<void> {
    try {
      const obj = event.data.object as any;
      await BillingWebhookEventModel.findOneAndUpdate(
        { stripeEventId: event.id },
        {
          $set: {
            id: `bwe_${event.id}`,
            stripeEventId: event.id,
            eventType: event.type,
            objectId: obj?.id,
            processingStatus: BillingWebhookStatus.PROCESSED,
            processedAt: new Date(),
            payload: {
              type: event.type,
              id: event.id,
              created: event.created,
              objectId: obj?.id,
              status: obj?.status,
            },
          },
        },
        { upsert: true, ...(session ? { session } : {}) }
      );
    } catch (err: any) {
      logger.warn({ err: err.message, eventId: event.id }, 'Failed to record billing webhook audit');
    }
  }

  // ==========================================================================
  // HELPER METHODS
  // ==========================================================================

  /**
   * Synchronize authoritative Stripe Subscription object into MongoDB SubscriptionModel
   */
  private async syncStripeSubscriptionToDatabase(
    subscription: Stripe.Subscription,
    session?: ClientSession,
    overrides?: {
      userId?: string;
      billingCustomerId?: string;
      checkoutSessionId?: string;
      checkoutAttempt?: number;
      planId?: string;
      priceId?: string;
    }
  ) {
    const stripeCustomerId =
      typeof subscription.customer === 'string'
        ? subscription.customer
        : (subscription.customer as any)?.id;

    const primaryItem = subscription.items?.data?.[0];
    const stripePriceId = primaryItem?.price?.id || '';
    const stripeProductId =
      typeof primaryItem?.price?.product === 'string'
        ? primaryItem.price.product
        : (primaryItem?.price?.product as any)?.id;

    // Resolve local Plan & Price
    let localPrice = null;
    let localPlan = null;

    if (overrides?.priceId) {
      localPrice = await SubscriptionPriceModel.findOne({ id: overrides.priceId }).lean();
    }
    if (!localPrice && stripePriceId) {
      localPrice = await SubscriptionPriceModel.findOne({ stripePriceId }).lean();
    }

    if (overrides?.planId) {
      localPlan = await SubscriptionPlanModel.findOne({ id: overrides.planId }).lean();
    }
    if (!localPlan && (localPrice?.planId || stripeProductId)) {
      localPlan = await SubscriptionPlanModel.findOne({
        $or: [{ id: localPrice?.planId }, { id: stripeProductId }],
      }).lean();
    }

    const planId = localPlan?.id || stripeProductId || 'plan_unknown';
    const priceId = localPrice?.id || stripePriceId || 'price_unknown';

    // Resolve User ID
    const userId =
      overrides?.userId ||
      (await this.resolveUserIdByStripeCustomer(stripeCustomerId, session)) ||
      'usr_anonymous';

    // Map status enum safely
    let status = SubscriptionStatus.ACTIVE;
    const rawStatus = subscription.status?.toLowerCase();
    if (Object.values(SubscriptionStatus).includes(rawStatus as any)) {
      status = rawStatus as SubscriptionStatus;
    }

    const currentPeriodStart = (subscription as any).current_period_start
      ? new Date((subscription as any).current_period_start * 1000)
      : new Date();
    const currentPeriodEnd = (subscription as any).current_period_end
      ? new Date((subscription as any).current_period_end * 1000)
      : new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    const trialStart = subscription.trial_start ? new Date(subscription.trial_start * 1000) : undefined;
    const trialEnd = subscription.trial_end ? new Date(subscription.trial_end * 1000) : undefined;

    const cancelAt = subscription.cancel_at ? new Date(subscription.cancel_at * 1000) : undefined;
    const canceledAt = subscription.canceled_at ? new Date(subscription.canceled_at * 1000) : undefined;
    const endedAt = subscription.ended_at ? new Date(subscription.ended_at * 1000) : undefined;

    const interval = (primaryItem?.price?.recurring?.interval as BillingInterval) || BillingInterval.MONTH;
    const intervalCount = primaryItem?.price?.recurring?.interval_count || 1;
    const unitAmount = primaryItem?.price?.unit_amount || localPrice?.unitAmount || 0;
    const currency = (primaryItem?.price?.currency || localPrice?.currency || 'USD').toUpperCase();

    const latestInvoiceId =
      typeof subscription.latest_invoice === 'string'
        ? subscription.latest_invoice
        : (subscription.latest_invoice as any)?.id;

    const defaultPaymentMethodId =
      typeof subscription.default_payment_method === 'string'
        ? subscription.default_payment_method
        : (subscription.default_payment_method as any)?.id;

    const subDoc = await SubscriptionModel.findOneAndUpdate(
      { stripeSubscriptionId: subscription.id },
      {
        $set: {
          id: `sub_${subscription.id}`,
          userId,
          billingCustomerId: overrides?.billingCustomerId || `bc_${stripeCustomerId}`,
          stripeCustomerId,
          stripeSubscriptionId: subscription.id,
          stripeProductId,
          stripePriceId,
          planId,
          priceId,
          status,
          quantity: primaryItem?.quantity || 1,
          currency,
          unitAmount,
          billingInterval: interval,
          intervalCount,
          currentPeriodStart,
          currentPeriodEnd,
          trialStart,
          trialEnd,
          cancelAtPeriodEnd: Boolean(subscription.cancel_at_period_end),
          cancelAt,
          canceledAt,
          endedAt,
          cancellationReason: (subscription as any).cancellation_details?.reason || undefined,
          latestInvoiceId,
          defaultPaymentMethodId,
          metadata: {
            ...subscription.metadata,
            ...(overrides?.checkoutSessionId ? { checkoutSessionId: overrides.checkoutSessionId } : {}),
            ...(overrides?.checkoutAttempt ? { checkoutAttempt: overrides.checkoutAttempt } : {}),
          },
          syncedAt: new Date(),
        },
      },
      { upsert: true, new: true, ...(session ? { session } : {}) }
    ).lean();

    logger.info(
      { subscriptionId: subscription.id, status, planId, priceId, userId },
      'Successfully synced Stripe subscription to MongoDB'
    );

    return subDoc;
  }

  /**
   * Find or create BillingCustomer for mapping user & Stripe customer
   */
  private async ensureBillingCustomer(params: {
    stripeCustomerId: string;
    userId?: string;
    email: string;
    name?: string;
    phone?: string;
    currency?: string;
    session?: ClientSession;
  }) {
    const userId =
      params.userId ||
      (await this.resolveUserIdByStripeCustomer(params.stripeCustomerId, params.session)) ||
      `usr_${params.stripeCustomerId.slice(-10)}`;

    const customer = await BillingCustomerModel.findOneAndUpdate(
      { stripeCustomerId: params.stripeCustomerId },
      {
        $set: {
          id: `bc_${params.stripeCustomerId}`,
          userId,
          stripeCustomerId: params.stripeCustomerId,
          email: params.email.toLowerCase(),
          ...(params.name ? { name: params.name } : {}),
          ...(params.phone ? { phone: params.phone } : {}),
          currency: (params.currency || 'USD').toUpperCase(),
        },
      },
      { upsert: true, new: true, ...(params.session ? { session: params.session } : {}) }
    ).lean();

    return customer;
  }

  /**
   * Helper to resolve application User ID from Stripe Customer ID
   */
  private async resolveUserIdByStripeCustomer(
    stripeCustomerId?: string,
    session?: ClientSession
  ): Promise<string | null> {
    if (!stripeCustomerId) return null;

    const billingCustomer = await BillingCustomerModel.findOne(
      { stripeCustomerId },
      null,
      session ? { session } : {}
    ).lean();

    if (billingCustomer?.userId) return billingCustomer.userId;

    const user = await UserModel.findOne(
      { stripeCustomerId },
      null,
      session ? { session } : {}
    ).lean();

    return user?.id || null;
  }

  /**
   * Helper to log subscription change audit trails
   */
  private async recordSubscriptionChange(params: {
    userId: string;
    subscriptionId: string;
    previousPlanId?: string;
    newPlanId?: string;
    previousPriceId?: string;
    newPriceId?: string;
    changeType: SubscriptionChangeType;
    status: SubscriptionChangeStatus;
    stripeOperationId?: string;
    metadata?: Record<string, unknown>;
    session?: ClientSession;
  }): Promise<void> {
    try {
      await SubscriptionChangeModel.create(
        [
          {
            id: `sc_${uuidv4().replace(/-/g, '').slice(0, 16)}`,
            userId: params.userId,
            subscriptionId: params.subscriptionId,
            previousPlanId: params.previousPlanId,
            newPlanId: params.newPlanId,
            previousPriceId: params.previousPriceId,
            newPriceId: params.newPriceId,
            changeType: params.changeType,
            status: params.status,
            effectiveAt: new Date(),
            requestedAt: new Date(),
            completedAt: new Date(),
            stripeOperationId: params.stripeOperationId,
            metadata: params.metadata || {},
          },
        ],
        params.session ? { session: params.session } : {}
      );
    } catch (err: any) {
      logger.warn({ err: err.message }, 'Failed to record subscription change audit');
    }
  }
}

export const subscriptionBillingService = new SubscriptionBillingService();

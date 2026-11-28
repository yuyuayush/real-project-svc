import Stripe from 'stripe';
import { logger } from '../config/logger.js';
import { orderService, withDatabaseTransaction } from './order.service.js';
import { subscriptionBillingService } from './subscription-billing.service.js';
import { WebhookEventModel } from '../models/webhook-event.schema.js';

export class WebhookService {
  /**
   * Process a verified Stripe event within an atomic database transaction
   */
  async processStripeEvent(event: Stripe.Event): Promise<{ handled: boolean; eventType: string }> {
    return await withDatabaseTransaction(async (session) => {
      // 1. Check if event was already processed (Idempotency read in the session)
      const existingEvent = await WebhookEventModel.findOne(
        { eventId: event.id },
        null,
        session ? { session } : {}
      ).lean();

      if (existingEvent) {
        logger.info(
          { eventId: event.id, eventType: event.type },
          'Skipping duplicate webhook event (already stored in DB across instances)'
        );
        return { handled: true, eventType: event.type };
      }

      // 2. Atomically store eventId in MongoDB in the same transaction session
      try {
        await WebhookEventModel.create(
          [{
            eventId: event.id,
            eventType: event.type,
          }],
          session ? { session } : {}
        );
      } catch (err: unknown) {
        if (err && typeof err === 'object' && 'code' in err && (err as { code: number }).code === 11000) {
          logger.info(
            { eventId: event.id, eventType: event.type },
            'Concurrent duplicate webhook event detected; skipping duplicate.'
          );
          return { handled: true, eventType: event.type };
        }
        throw err;
      }

      // 3. Process event mutations using the same session
      switch (event.type) {
        case 'checkout.session.completed':
        case 'checkout.session.async_payment_succeeded': {
          const stripeSession = event.data.object as Stripe.Checkout.Session;
          logger.info({ sessionId: stripeSession.id, paymentStatus: stripeSession.payment_status, mode: stripeSession.mode }, '💳 Checkout session completed');

          const isSubscription =
            stripeSession.mode === 'subscription' ||
            Boolean(stripeSession.subscription) ||
            stripeSession.metadata?.isSubscription === 'true';

          if (isSubscription) {
            await subscriptionBillingService.handleCheckoutSessionCompleted(stripeSession, session);
          } else if (stripeSession.payment_status === 'paid' || stripeSession.payment_status === 'no_payment_required') {
            const orderId = (stripeSession.metadata?.orderId || stripeSession.client_reference_id) as string | undefined;
            const stripeCustomerId = typeof stripeSession.customer === 'string' ? stripeSession.customer : stripeSession.customer?.id;
            const paymentIntentId =
              typeof stripeSession.payment_intent === 'string'
                ? stripeSession.payment_intent
                : stripeSession.payment_intent?.id;

            // Extract shipping details collected by Stripe Checkout
            const shipping = stripeSession.shipping_details || (stripeSession as any).customer_details;
            const shippingAddress = shipping?.address
              ? {
                  line1: shipping.address.line1 || '',
                  line2: shipping.address.line2 || undefined,
                  city: shipping.address.city || '',
                  state: shipping.address.state || undefined,
                  postalCode: shipping.address.postal_code || '',
                  country: shipping.address.country || 'US',
                }
              : undefined;
            const shippingName = shipping?.name || stripeSession.customer_details?.name;
            const shippingPhone = stripeSession.customer_details?.phone || undefined;

            await orderService.handlePaymentSuccess({
              stripeSessionId: stripeSession.id,
              stripePaymentIntentId: paymentIntentId,
              stripeCustomerId,
              transactionId: paymentIntentId,
              amount: stripeSession.amount_total ?? undefined,
              currency: stripeSession.currency?.toUpperCase(),
              paymentMethodType: stripeSession.payment_method_types?.[0] || 'card',
              orderId,
              shippingAddress,
              shippingName,
              shippingPhone,
              session,
            });
          }
          break;
        }

        case 'payment_intent.succeeded': {
          const paymentIntent = event.data.object as Stripe.PaymentIntent;
          const orderId = paymentIntent.metadata?.orderId;
          const charge = typeof paymentIntent.latest_charge === 'object'
            ? (paymentIntent.latest_charge as Stripe.Charge)
            : undefined;
          const chargeId = typeof paymentIntent.latest_charge === 'string'
            ? paymentIntent.latest_charge
            : (paymentIntent.latest_charge as Stripe.Charge)?.id;
          const stripeCustomerId = typeof paymentIntent.customer === 'string' ? paymentIntent.customer : paymentIntent.customer?.id;
          const balanceTxnId =
            typeof charge?.balance_transaction === 'string'
              ? charge.balance_transaction
              : (charge?.balance_transaction as any)?.id;
          const transactionId = balanceTxnId || chargeId || paymentIntent.id;

          await orderService.handlePaymentSuccess({
            stripePaymentIntentId: paymentIntent.id,
            stripeChargeId: chargeId,
            stripeCustomerId,
            transactionId,
            balanceTransactionId: balanceTxnId,
            orderId,
            receiptUrl: charge?.receipt_url || undefined,
            paymentMethodType: paymentIntent.payment_method_types?.[0] || 'card',
            amount: paymentIntent.amount,
            currency: paymentIntent.currency?.toUpperCase(),
            attemptId: chargeId || paymentIntent.id,
            session,
          });
          break;
        }

        case 'charge.succeeded':
        case 'charge.updated': {
          const charge = event.data.object as Stripe.Charge;
          const orderId = charge.metadata?.orderId;
          const paymentIntentId =
            typeof charge.payment_intent === 'string'
              ? charge.payment_intent
              : (charge.payment_intent as any)?.id;
          const balanceTxnId =
            typeof charge.balance_transaction === 'string'
              ? charge.balance_transaction
              : (charge.balance_transaction as any)?.id;
          const transactionId = balanceTxnId || charge.id;

          // Only update payment information & transaction identifiers without full fulfillment side-effects
          await orderService.updatePaymentInformation({
            orderId,
            stripePaymentIntentId: paymentIntentId,
            stripeChargeId: charge.id,
            transactionId,
            balanceTransactionId: balanceTxnId,
            receiptUrl: charge.receipt_url || undefined,
            paymentMethodType: charge.payment_method_details?.type || 'card',
            session,
          });
          break;
        }

        case 'payment_intent.payment_failed': {
          const paymentIntent = event.data.object as Stripe.PaymentIntent;
          const orderId = paymentIntent.metadata?.orderId;
          const lastError = paymentIntent.last_payment_error;
          const failureReason = lastError?.message || 'Transaction was declined';
          const declineCode = lastError?.decline_code || undefined;
          const errorCode = lastError?.code || undefined;
          const chargeId =
            typeof lastError?.charge === 'string'
              ? lastError.charge
              : (lastError?.charge as any)?.id ||
                (typeof paymentIntent.latest_charge === 'string'
                  ? paymentIntent.latest_charge
                  : (paymentIntent.latest_charge as any)?.id);
          const paymentMethodType =
            lastError?.payment_method?.type ||
            paymentIntent.payment_method_types?.[0] ||
            'card';

          await orderService.handlePaymentFailure({
            stripePaymentIntentId: paymentIntent.id,
            stripeChargeId: chargeId,
            transactionId: chargeId || paymentIntent.id,
            orderId,
            failureReason,
            declineCode,
            errorCode,
            failureCode: errorCode,
            failureMessage: failureReason,
            amount: paymentIntent.amount,
            currency: paymentIntent.currency?.toUpperCase(),
            paymentMethodType,
            attemptId: chargeId,
            session,
          });
          break;
        }

        case 'charge.failed': {
          const charge = event.data.object as Stripe.Charge;
          const orderId = charge.metadata?.orderId;
          const paymentIntentId =
            typeof charge.payment_intent === 'string'
              ? charge.payment_intent
              : (charge.payment_intent as any)?.id;
          const failureReason = charge.failure_message || 'Transaction was declined';
          const declineCode = charge.failure_code || undefined;
          const errorCode = charge.outcome?.reason || undefined;

          await orderService.handlePaymentFailure({
            stripePaymentIntentId: paymentIntentId,
            stripeChargeId: charge.id,
            transactionId: charge.id,
            orderId,
            failureReason,
            declineCode,
            errorCode,
            failureCode: charge.failure_code || undefined,
            failureMessage: failureReason,
            amount: charge.amount,
            currency: charge.currency?.toUpperCase(),
            paymentMethodType: charge.payment_method_details?.type || 'card',
            attemptId: charge.id,
            session,
          });
          break;
        }

        case 'payment_intent.canceled': {
          const paymentIntent = event.data.object as Stripe.PaymentIntent;
          const orderId = paymentIntent.metadata?.orderId;
          if (orderId) {
            await orderService.handlePaymentCancel(orderId, 'PaymentIntent was canceled in Stripe', session);
          }
          break;
        }

        case 'checkout.session.expired': {
          const stripeSession = event.data.object as Stripe.Checkout.Session;
          const isSubscription =
            stripeSession.mode === 'subscription' ||
            Boolean(stripeSession.subscription) ||
            stripeSession.metadata?.isSubscription === 'true';

          if (isSubscription) {
            await subscriptionBillingService.handleCheckoutSessionExpired(stripeSession, session);
          } else {
            const orderId = (stripeSession.metadata?.orderId || stripeSession.client_reference_id) as string | undefined;
            if (orderId) {
              await orderService.handlePaymentCancel(orderId, 'Checkout session expired in Stripe', session);
            }
          }
          break;
        }

        // ====================================================================
        // SUBSCRIPTION LIFECYCLE EVENTS
        // ====================================================================
        case 'customer.subscription.created': {
          const subscription = event.data.object as Stripe.Subscription;
          await subscriptionBillingService.handleSubscriptionCreated(subscription, session);
          break;
        }

        case 'customer.subscription.updated': {
          const subscription = event.data.object as Stripe.Subscription;
          await subscriptionBillingService.handleSubscriptionUpdated(subscription, session);
          break;
        }

        case 'customer.subscription.deleted': {
          const subscription = event.data.object as Stripe.Subscription;
          await subscriptionBillingService.handleSubscriptionDeleted(subscription, session);
          break;
        }

        case 'customer.subscription.paused': {
          const subscription = event.data.object as Stripe.Subscription;
          await subscriptionBillingService.handleSubscriptionPaused(subscription, session);
          break;
        }

        case 'customer.subscription.resumed': {
          const subscription = event.data.object as Stripe.Subscription;
          await subscriptionBillingService.handleSubscriptionResumed(subscription, session);
          break;
        }

        case 'customer.subscription.trial_will_end': {
          const subscription = event.data.object as Stripe.Subscription;
          await subscriptionBillingService.handleSubscriptionTrialWillEnd(subscription, session);
          break;
        }

        // ====================================================================
        // INVOICE LIFECYCLE EVENTS
        // ====================================================================
        case 'invoice.paid': {
          const invoice = event.data.object as Stripe.Invoice;
          await subscriptionBillingService.handleInvoicePaid(invoice, session);
          break;
        }

        case 'invoice.payment_failed': {
          const invoice = event.data.object as Stripe.Invoice;
          await subscriptionBillingService.handleInvoicePaymentFailed(invoice, session);
          break;
        }

        case 'invoice.payment_action_required': {
          const invoice = event.data.object as Stripe.Invoice;
          await subscriptionBillingService.handleInvoicePaymentActionRequired(invoice, session);
          break;
        }

        case 'invoice.finalized': {
          const invoice = event.data.object as Stripe.Invoice;
          await subscriptionBillingService.handleInvoiceFinalized(invoice, session);
          break;
        }

        case 'refund.created':
        case 'refund.updated': {
          const refund = event.data.object as Stripe.Refund;
          logger.info({ refundId: refund.id, status: refund.status, amount: refund.amount }, '💸 Stripe Refund event received');

          if (refund.status === 'succeeded') {
            const paymentIntentId =
              typeof refund.payment_intent === 'string'
                ? refund.payment_intent
                : refund.payment_intent?.id;

            const chargeId =
              typeof refund.charge === 'string'
                ? refund.charge
                : refund.charge?.id;

            await orderService.handleRefundSuccess({
              stripePaymentIntentId: paymentIntentId,
              stripeChargeId: chargeId,
              refundId: refund.id,
              refundAmount: refund.amount,
              reason: refund.reason || 'Requested by customer',
              session,
            });
          }
          break;
        }

        case 'charge.refunded':
        case 'charge.refund.updated': {
          const charge = event.data.object as Stripe.Charge;
          logger.info({ chargeId: charge.id, amountRefunded: charge.amount_refunded }, '💸 Stripe Charge Refund event received');

          const paymentIntentId =
            typeof charge.payment_intent === 'string'
              ? charge.payment_intent
              : charge.payment_intent?.id;

          await orderService.handleRefundSuccess({
            stripePaymentIntentId: paymentIntentId,
            stripeChargeId: charge.id,
            refundAmount: charge.amount_refunded,
            reason: 'Charge refunded via Stripe Dashboard',
            session,
          });
          break;
        }

        default:
          logger.info({ eventType: event.type }, 'Unhandled Stripe event type ignored');
          return { handled: false, eventType: event.type };
      }

      // Record audit in BillingWebhookEventModel for subscription & billing events
      if (
        event.type.startsWith('customer.subscription.') ||
        event.type.startsWith('invoice.') ||
        event.type.startsWith('subscription_schedule.') ||
        (event.type.startsWith('checkout.session.') && ((event.data.object as any)?.mode === 'subscription' || Boolean((event.data.object as any)?.subscription)))
      ) {
        await subscriptionBillingService.recordBillingWebhookAudit(event, session);
      }

      return { handled: true, eventType: event.type };
    });
  }
}

export const webhookService = new WebhookService();

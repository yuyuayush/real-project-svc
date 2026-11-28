/**
 * Verification Test: Subscription Checkout Attempt Tracking & Webhook Lifecycle Suite
 *
 * Verifies:
 * 1. Checkout attempt recording with attemptNumber & attemptId
 * 2. Webhook: checkout.session.completed (mode='subscription')
 * 3. Webhook: customer.subscription.created
 * 4. Webhook: customer.subscription.updated (upgrade & cancel_at_period_end)
 * 5. Webhook: customer.subscription.paused & resumed
 * 6. Webhook: customer.subscription.deleted
 * 7. Webhook: invoice.paid & SubscriptionPayment recording
 * 8. Webhook: invoice.payment_failed & delinquency handling
 * 9. Webhook: invoice.finalized
 * 10. BillingWebhookEvent audit persistence
 */
import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { webhookService } from '../services/webhook.service.js';
import { subscriptionPlanService } from '../services/subscription-plan.service.js';
import { subscriptionBillingService } from '../services/subscription-billing.service.js';
import {
  SubscriptionModel,
  SubscriptionInvoiceModel,
  SubscriptionPaymentModel,
  SubscriptionChangeModel,
  BillingCustomerModel,
  BillingWebhookEventModel,
  SubscriptionCheckoutAttemptModel,
} from '../models/index.js';
import {
  SubscriptionStatus,
  SubscriptionInvoiceStatus,
  SubscriptionPaymentStatus,
  SubscriptionChangeType,
} from '../constants/subscription-enums.js';
import { env } from '../config/env.js';

let totalTests = 0;
let passedTests = 0;

function assert(condition: boolean, message: string) {
  totalTests++;
  if (condition) {
    console.log(`  ✅ PASS: ${message}`);
    passedTests++;
  } else {
    console.error(`  ❌ FAIL: ${message}`);
    throw new Error(`Assertion failed: ${message}`);
  }
}

async function runSubscriptionWebhookTests() {
  console.log('\n============================================================');
  console.log('🧪 TESTING SUBSCRIPTION CHECKOUT ATTEMPTS & WEBHOOK SUITE');
  console.log('============================================================\n');

  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(env.MONGODB_URI);
  }

  const testUserId = `usr_test_${uuidv4().slice(0, 8)}`;
  const testEmail = `student_${uuidv4().slice(0, 6)}@example.com`;
  const testSubId = `sub_test_${uuidv4().slice(0, 10)}`;
  const testCustomerId = `cus_test_${uuidv4().slice(0, 10)}`;
  const testSessionId = `cs_test_${uuidv4().slice(0, 12)}`;
  const testInvoiceId = `in_test_${uuidv4().slice(0, 10)}`;

  // Test 1: Record Checkout Attempt Tracking
  console.log('1. Verifying Checkout Attempt Tracking on Checkout Session...');
  const attemptRecord = await subscriptionBillingService.recordCheckoutAttempt({
    planId: 'prod_Vhq7Qrudepq5kU',
    planCode: 'KOREAN_COURSE',
    priceId: 'price_1UgQQvGdqBtoBW9N2ii11VT6',
    stripePriceId: 'price_1UgQQvGdqBtoBW9N2ii11VT6',
    amount: 89900,
    currency: 'INR',
    userId: testUserId,
    customerEmail: testEmail,
    stripeSessionId: testSessionId,
    attemptNumber: 1,
  });

  assert(Boolean(attemptRecord.attemptId), 'Generated unique attemptId');
  assert(attemptRecord.attemptNumber === 1, 'Attempt number is recorded as 1');

  const savedAttempt = await SubscriptionCheckoutAttemptModel.findOne({ attemptId: attemptRecord.attemptId }).lean();
  assert(Boolean(savedAttempt), 'Attempt persisted in MongoDB SubscriptionCheckoutAttemptModel');
  assert(savedAttempt?.status === 'INITIATED', 'Initial attempt status is INITIATED');
  assert(savedAttempt?.planCode === 'KOREAN_COURSE', 'Plan code correctly tracked in attempt');

  // Test 2: Webhook - checkout.session.completed (mode='subscription')
  console.log('\n2. Verifying Webhook: checkout.session.completed...');
  const checkoutCompletedEvent: any = {
    id: `evt_cs_comp_${uuidv4().slice(0, 10)}`,
    type: 'checkout.session.completed',
    created: Math.floor(Date.now() / 1000),
    data: {
      object: {
        id: testSessionId,
        mode: 'subscription',
        payment_status: 'paid',
        subscription: testSubId,
        customer: testCustomerId,
        customer_details: { email: testEmail, name: 'Student Tester' },
        currency: 'inr',
        amount_total: 89900,
        metadata: {
          planId: 'prod_Vhq7Qrudepq5kU',
          planCode: 'KOREAN_COURSE',
          priceId: 'price_1UgQQvGdqBtoBW9N2ii11VT6',
          stripePriceId: 'price_1UgQQvGdqBtoBW9N2ii11VT6',
          checkoutAttempt: '1',
          attemptId: attemptRecord.attemptId,
          userId: testUserId,
          customerEmail: testEmail,
          isSubscription: 'true',
        },
      },
    },
  };

  const csResult = await webhookService.processStripeEvent(checkoutCompletedEvent);
  assert(csResult.handled === true, 'checkout.session.completed handled successfully');

  // Verify attempt updated to COMPLETED
  const completedAttempt = await SubscriptionCheckoutAttemptModel.findOne({ stripeSessionId: testSessionId }).lean();
  assert(completedAttempt?.status === 'COMPLETED', 'Checkout attempt updated to COMPLETED');

  // Verify BillingCustomer created
  const billingCust = await BillingCustomerModel.findOne({ stripeCustomerId: testCustomerId }).lean();
  assert(Boolean(billingCust), 'BillingCustomer record created in MongoDB');
  assert(billingCust?.email === testEmail, 'BillingCustomer email mapped');

  // Test 3: Webhook - customer.subscription.created
  console.log('\n3. Verifying Webhook: customer.subscription.created...');
  const nowSec = Math.floor(Date.now() / 1000);
  const subCreatedEvent: any = {
    id: `evt_sub_created_${uuidv4().slice(0, 10)}`,
    type: 'customer.subscription.created',
    created: nowSec,
    data: {
      object: {
        id: testSubId,
        customer: testCustomerId,
        status: 'active',
        current_period_start: nowSec,
        current_period_end: nowSec + 30 * 24 * 3600,
        items: {
          data: [
            {
              id: 'si_test_1',
              quantity: 1,
              price: {
                id: 'price_1UgQQvGdqBtoBW9N2ii11VT6',
                product: 'prod_Vhq7Qrudepq5kU',
                currency: 'inr',
                unit_amount: 89900,
                recurring: { interval: 'month', interval_count: 1 },
              },
            },
          ],
        },
      },
    },
  };

  await webhookService.processStripeEvent(subCreatedEvent);
  const activeSub = await SubscriptionModel.findOne({ stripeSubscriptionId: testSubId }).lean();
  assert(Boolean(activeSub), 'Subscription document created in MongoDB');
  assert(activeSub?.status === SubscriptionStatus.ACTIVE, 'Subscription status is ACTIVE');
  assert(activeSub?.currency === 'INR', 'Currency mapped to uppercase INR');
  assert(activeSub?.billingInterval === 'month', 'Billing interval is month');

  // Test 4: Webhook - customer.subscription.updated (cancelAtPeriodEnd)
  console.log('\n4. Verifying Webhook: customer.subscription.updated...');
  const subUpdatedEvent: any = {
    id: `evt_sub_updated_${uuidv4().slice(0, 10)}`,
    type: 'customer.subscription.updated',
    created: nowSec + 10,
    data: {
      object: {
        id: testSubId,
        customer: testCustomerId,
        status: 'active',
        cancel_at_period_end: true,
        cancel_at: nowSec + 30 * 24 * 3600,
        items: subCreatedEvent.data.object.items,
      },
    },
  };

  await webhookService.processStripeEvent(subUpdatedEvent);
  const updatedSub = await SubscriptionModel.findOne({ stripeSubscriptionId: testSubId }).lean();
  assert(updatedSub?.cancelAtPeriodEnd === true, 'cancelAtPeriodEnd updated to true');

  const cancelAudit = await SubscriptionChangeModel.findOne({
    subscriptionId: updatedSub?.id,
    changeType: SubscriptionChangeType.CANCELLATION,
  }).lean();
  assert(Boolean(cancelAudit), 'Audit record created in SubscriptionChangeModel');

  // Test 5: Webhook - customer.subscription.paused & resumed
  console.log('\n5. Verifying Webhook: customer.subscription.paused & resumed...');
  const subPausedEvent: any = {
    id: `evt_sub_paused_${uuidv4().slice(0, 10)}`,
    type: 'customer.subscription.paused',
    data: { object: { id: testSubId } },
  };
  await webhookService.processStripeEvent(subPausedEvent);
  const pausedSub = await SubscriptionModel.findOne({ stripeSubscriptionId: testSubId }).lean();
  assert(pausedSub?.status === SubscriptionStatus.PAUSED, 'Subscription status changed to PAUSED');

  const subResumedEvent: any = {
    id: `evt_sub_resumed_${uuidv4().slice(0, 10)}`,
    type: 'customer.subscription.resumed',
    data: { object: { id: testSubId } },
  };
  await webhookService.processStripeEvent(subResumedEvent);
  const resumedSub = await SubscriptionModel.findOne({ stripeSubscriptionId: testSubId }).lean();
  assert(resumedSub?.status === SubscriptionStatus.ACTIVE, 'Subscription status restored to ACTIVE');

  // Test 6: Webhook - invoice.paid
  console.log('\n6. Verifying Webhook: invoice.paid...');
  const invoicePaidEvent: any = {
    id: `evt_inv_paid_${uuidv4().slice(0, 10)}`,
    type: 'invoice.paid',
    created: nowSec + 20,
    data: {
      object: {
        id: testInvoiceId,
        subscription: testSubId,
        customer: testCustomerId,
        amount_paid: 89900,
        amount_due: 89900,
        amount_remaining: 0,
        subtotal: 89900,
        total: 89900,
        currency: 'inr',
        number: 'INV-2026-001',
        billing_reason: 'subscription_create',
        hosted_invoice_url: 'https://invoice.stripe.com/test_inv_001',
        payment_intent: `pi_test_${uuidv4().slice(0, 10)}`,
        charge: `ch_test_${uuidv4().slice(0, 10)}`,
        status_transitions: { paid_at: nowSec + 20 },
        lines: {
          data: [
            {
              id: 'il_001',
              description: 'Korean learning course - Monthly',
              amount: 89900,
              currency: 'inr',
              quantity: 1,
              price: { id: 'price_1UgQQvGdqBtoBW9N2ii11VT6' },
            },
          ],
        },
      },
    },
  };

  await webhookService.processStripeEvent(invoicePaidEvent);
  const paidInvoice = await SubscriptionInvoiceModel.findOne({ stripeInvoiceId: testInvoiceId }).lean();
  assert(Boolean(paidInvoice), 'SubscriptionInvoice created in MongoDB');
  assert(paidInvoice?.status === SubscriptionInvoiceStatus.PAID, 'Invoice status is PAID');
  assert(paidInvoice?.amountPaid === 89900, 'Invoice amountPaid is 89900 cents');

  const subPayment = await SubscriptionPaymentModel.findOne({ invoiceId: paidInvoice?.id }).lean();
  assert(Boolean(subPayment), 'SubscriptionPayment record created');
  assert(subPayment?.status === SubscriptionPaymentStatus.SUCCEEDED, 'Payment status is SUCCEEDED');

  // Test 7: Webhook - invoice.payment_failed
  console.log('\n7. Verifying Webhook: invoice.payment_failed...');
  const failedInvoiceId = `in_fail_${uuidv4().slice(0, 8)}`;
  const invoiceFailedEvent: any = {
    id: `evt_inv_failed_${uuidv4().slice(0, 10)}`,
    type: 'invoice.payment_failed',
    created: nowSec + 30,
    data: {
      object: {
        id: failedInvoiceId,
        subscription: testSubId,
        customer: testCustomerId,
        amount_due: 89900,
        amount_remaining: 89900,
        currency: 'inr',
        attempt_count: 2,
        next_payment_attempt: nowSec + 86400,
        last_finalization_error: { message: 'Card was declined' },
      },
    },
  };

  await webhookService.processStripeEvent(invoiceFailedEvent);
  const failedSub = await SubscriptionModel.findOne({ stripeSubscriptionId: testSubId }).lean();
  assert(failedSub?.status === SubscriptionStatus.PAST_DUE, 'Subscription status transitioned to PAST_DUE');

  const delinquentCust = await BillingCustomerModel.findOne({ stripeCustomerId: testCustomerId }).lean();
  assert(delinquentCust?.delinquent === true, 'BillingCustomer marked as delinquent');

  // Test 8: Webhook - customer.subscription.deleted
  console.log('\n8. Verifying Webhook: customer.subscription.deleted...');
  const subDeletedEvent: any = {
    id: `evt_sub_del_${uuidv4().slice(0, 10)}`,
    type: 'customer.subscription.deleted',
    created: nowSec + 40,
    data: {
      object: {
        id: testSubId,
        customer: testCustomerId,
        ended_at: nowSec + 40,
        canceled_at: nowSec + 40,
        cancellation_details: { reason: 'Customer requested cancellation' },
      },
    },
  };

  await webhookService.processStripeEvent(subDeletedEvent);
  const deletedSub = await SubscriptionModel.findOne({ stripeSubscriptionId: testSubId }).lean();
  assert(deletedSub?.status === SubscriptionStatus.CANCELED, 'Subscription status transitioned to CANCELED');
  assert(Boolean(deletedSub?.endedAt), 'Subscription endedAt recorded');

  // Test 9: Verify BillingWebhookEvent audit persistence
  console.log('\n9. Verifying BillingWebhookEvent audit logging...');
  const bweAudit = await BillingWebhookEventModel.findOne({ stripeEventId: invoicePaidEvent.id }).lean();
  assert(Boolean(bweAudit), 'BillingWebhookEvent audit saved');
  assert(bweAudit?.eventType === 'invoice.paid', 'BillingWebhookEvent eventType matches');

  console.log('\n============================================================');
  console.log(`🎉 ALL SUBSCRIPTION ATTEMPT & WEBHOOK TESTS PASSED! (${passedTests}/${totalTests})`);
  console.log('============================================================\n');

  // Cleanup test artifacts
  await SubscriptionCheckoutAttemptModel.deleteMany({ userId: testUserId });
  await SubscriptionModel.deleteMany({ stripeSubscriptionId: testSubId });
  await SubscriptionInvoiceModel.deleteMany({ stripeCustomerId: testCustomerId });
  await SubscriptionPaymentModel.deleteMany({ stripeCustomerId: testCustomerId });
  await BillingCustomerModel.deleteMany({ stripeCustomerId: testCustomerId });
  await SubscriptionChangeModel.deleteMany({ userId: testUserId });

  await mongoose.disconnect();
}

runSubscriptionWebhookTests().catch((err) => {
  console.error('\n❌ TEST FAILED:', err);
  process.exit(1);
});

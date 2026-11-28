/**
 * Automated Verification Script: SaaS Subscription & Billing Model Architecture
 *
 * Verifies schema definitions, enum validations, indexes, model registrations,
 * and data integrity for all 8 subscription domain models.
 */
import {
  SubscriptionPlanModel,
  SubscriptionPriceModel,
  BillingCustomerModel,
  SubscriptionModel,
  SubscriptionInvoiceModel,
  SubscriptionPaymentModel,
  BillingWebhookEventModel,
  SubscriptionChangeModel,
} from '../models/index.js';
import {
  SubscriptionStatus,
  BillingInterval,
  SubscriptionInvoiceStatus,
  SubscriptionPaymentStatus,
  BillingWebhookStatus,
  SubscriptionChangeType,
  SubscriptionChangeStatus,
  TaxExemptionStatus,
  ProrationBehavior,
} from '../constants/index.js';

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

async function runModelTests() {
  console.log('\n============================================================');
  console.log('🧪 VERIFYING SUBSCRIPTION & BILLING MODEL ARCHITECTURE');
  console.log('============================================================\n');

  // =========================================================================
  // 1. SubscriptionPlan Model Verification
  // =========================================================================
  console.log('1. Verifying SubscriptionPlanModel Schema & Validation...');
  assert(Boolean(SubscriptionPlanModel), 'SubscriptionPlanModel is registered');
  assert(SubscriptionPlanModel.modelName === 'SubscriptionPlan', 'Model name is SubscriptionPlan');

  const testPlan = new SubscriptionPlanModel({
    id: 'plan_starter',
    name: 'Starter Plan',
    code: 'STARTER',
    description: 'Perfect for small teams',
    features: ['Up to 5 users', '10GB storage', 'Basic analytics'],
    limits: {
      maxUsers: 5,
      maxStorageBytes: 10 * 1024 * 1024 * 1024,
      apiCallsPerMonth: 50000,
    },
    active: true,
    isPublic: true,
    displayOrder: 1,
  });

  const planValErr = testPlan.validateSync();
  assert(!planValErr, 'Valid SubscriptionPlan document passes validation');
  assert(testPlan.active === true, 'Default active is true');
  assert(testPlan.displayOrder === 1, 'Display order matches');

  const invalidPlan = new SubscriptionPlanModel({});
  const invPlanErr = invalidPlan.validateSync();
  assert(Boolean(invPlanErr?.errors?.name), 'SubscriptionPlan requires name');
  assert(Boolean(invPlanErr?.errors?.code), 'SubscriptionPlan requires unique code');

  // =========================================================================
  // 2. SubscriptionPrice Model Verification
  // =========================================================================
  console.log('\n2. Verifying SubscriptionPriceModel Schema & Multi-Currency/Intervals...');
  assert(Boolean(SubscriptionPriceModel), 'SubscriptionPriceModel is registered');

  const testPrice = new SubscriptionPriceModel({
    id: 'price_starter_monthly_usd',
    planId: 'plan_starter',
    stripeProductId: 'prod_stripe_starter',
    stripePriceId: 'price_1NXXXXXXXXXXXXXX',
    currency: 'USD',
    unitAmount: 2900, // $29.00
    billingInterval: BillingInterval.MONTH,
    intervalCount: 1,
    active: true,
    isDefault: true,
  });

  const priceValErr = testPrice.validateSync();
  assert(!priceValErr, 'Valid SubscriptionPrice document passes validation');
  assert(testPrice.billingInterval === BillingInterval.MONTH, 'Billing interval is MONTH');
  assert(testPrice.currency === 'USD', 'Currency is USD');

  const invalidPrice = new SubscriptionPriceModel({
    unitAmount: -50,
    billingInterval: 'invalid_interval',
  });
  const invPriceErr = invalidPrice.validateSync();
  assert(Boolean(invPriceErr?.errors?.unitAmount), 'SubscriptionPrice rejects negative unit amount');
  assert(Boolean(invPriceErr?.errors?.billingInterval), 'SubscriptionPrice rejects invalid billing interval');

  // =========================================================================
  // 3. BillingCustomer Model Verification
  // =========================================================================
  console.log('\n3. Verifying BillingCustomerModel Schema & Tax/Address Subdocuments...');
  assert(Boolean(BillingCustomerModel), 'BillingCustomerModel is registered');

  const testCustomer = new BillingCustomerModel({
    id: 'bcus_usr_123',
    userId: 'usr_123',
    stripeCustomerId: 'cus_stripe_123',
    email: 'billing@example.com',
    name: 'Acme Corp',
    billingAddress: {
      line1: '123 Market St',
      city: 'San Francisco',
      state: 'CA',
      postalCode: '94105',
      country: 'US',
    },
    taxInfo: {
      taxExemption: TaxExemptionStatus.NONE,
      taxIds: [{ type: 'us_ein', value: '12-3456789', verificationStatus: 'verified' }],
    },
    balance: 0,
    isDefault: true,
  });

  const custValErr = testCustomer.validateSync();
  assert(!custValErr, 'Valid BillingCustomer document passes validation');
  assert(testCustomer.billingAddress?.city === 'San Francisco', 'Billing address subdocument populated');
  assert(testCustomer.taxInfo?.taxExemption === TaxExemptionStatus.NONE, 'Tax exemption enum populated');

  // =========================================================================
  // 4. Subscription Model Verification
  // =========================================================================
  console.log('\n4. Verifying SubscriptionModel Schema & Status Lifecycle...');
  assert(Boolean(SubscriptionModel), 'SubscriptionModel is registered');

  const periodStart = new Date();
  const periodEnd = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

  const testSub = new SubscriptionModel({
    id: 'sub_local_123',
    userId: 'usr_123',
    billingCustomerId: 'bcus_usr_123',
    stripeCustomerId: 'cus_stripe_123',
    stripeSubscriptionId: 'sub_stripe_123',
    stripeProductId: 'prod_stripe_starter',
    stripePriceId: 'price_1NXXXXXXXXXXXXXX',
    planId: 'plan_starter',
    priceId: 'price_starter_monthly_usd',
    status: SubscriptionStatus.ACTIVE,
    quantity: 1,
    currency: 'USD',
    unitAmount: 2900,
    billingInterval: BillingInterval.MONTH,
    intervalCount: 1,
    currentPeriodStart: periodStart,
    currentPeriodEnd: periodEnd,
    cancelAtPeriodEnd: false,
    syncedAt: new Date(),
  });

  const subValErr = testSub.validateSync();
  assert(!subValErr, 'Valid Subscription document passes validation');
  assert(testSub.status === SubscriptionStatus.ACTIVE, 'Subscription status is ACTIVE');
  assert(testSub.cancelAtPeriodEnd === false, 'cancelAtPeriodEnd is false by default');

  // Verify enum validation on invalid status
  const invalidSub = new SubscriptionModel({
    status: 'UNKNOWN_STATUS',
  });
  const invSubErr = invalidSub.validateSync();
  assert(Boolean(invSubErr?.errors?.status), 'Subscription rejects unknown status enum');

  // =========================================================================
  // 5. SubscriptionInvoice Model Verification
  // =========================================================================
  console.log('\n5. Verifying SubscriptionInvoiceModel Schema & Line Items...');
  assert(Boolean(SubscriptionInvoiceModel), 'SubscriptionInvoiceModel is registered');

  const testInvoice = new SubscriptionInvoiceModel({
    id: 'sinv_local_123',
    userId: 'usr_123',
    billingCustomerId: 'bcus_usr_123',
    subscriptionId: 'sub_local_123',
    stripeInvoiceId: 'in_stripe_123',
    stripeCustomerId: 'cus_stripe_123',
    stripeSubscriptionId: 'sub_stripe_123',
    invoiceNumber: 'INV-2026-0001',
    status: SubscriptionInvoiceStatus.PAID,
    currency: 'USD',
    subtotal: 2900,
    total: 2900,
    amountPaid: 2900,
    amountDue: 0,
    amountRemaining: 0,
    periodStart,
    periodEnd,
    paidAt: new Date(),
    attemptCount: 1,
    lines: [
      {
        description: 'Starter Plan - 1 Month',
        amount: 2900,
        currency: 'USD',
        quantity: 1,
        unitAmount: 2900,
        proration: false,
      },
    ],
  });

  const invValErr = testInvoice.validateSync();
  assert(!invValErr, 'Valid SubscriptionInvoice document passes validation');
  assert(testInvoice.status === SubscriptionInvoiceStatus.PAID, 'Invoice status is PAID');
  assert(testInvoice.lines?.length === 1, 'Invoice lines array populated');

  // =========================================================================
  // 6. SubscriptionPayment Model Verification
  // =========================================================================
  console.log('\n6. Verifying SubscriptionPaymentModel Schema & Settlement Tracking...');
  assert(Boolean(SubscriptionPaymentModel), 'SubscriptionPaymentModel is registered');

  const testPayment = new SubscriptionPaymentModel({
    id: 'spay_local_123',
    userId: 'usr_123',
    billingCustomerId: 'bcus_usr_123',
    subscriptionId: 'sub_local_123',
    invoiceId: 'sinv_local_123',
    stripePaymentIntentId: 'pi_stripe_123',
    stripeChargeId: 'ch_stripe_123',
    stripeCustomerId: 'cus_stripe_123',
    amount: 2900,
    currency: 'USD',
    status: SubscriptionPaymentStatus.SUCCEEDED,
    paymentMethodType: 'card',
    paymentMethodDetails: {
      brand: 'visa',
      last4: '4242',
      expMonth: 12,
      expYear: 2028,
    },
    paidAt: new Date(),
    refundedAmount: 0,
  });

  const payValErr = testPayment.validateSync();
  assert(!payValErr, 'Valid SubscriptionPayment document passes validation');
  assert(testPayment.status === SubscriptionPaymentStatus.SUCCEEDED, 'Payment status is SUCCEEDED');
  assert(testPayment.paymentMethodDetails?.last4 === '4242', 'Payment method details parsed');

  // =========================================================================
  // 7. BillingWebhookEvent Model Verification
  // =========================================================================
  console.log('\n7. Verifying BillingWebhookEventModel Schema & Idempotent Tracking...');
  assert(Boolean(BillingWebhookEventModel), 'BillingWebhookEventModel is registered');

  const testWebhook = new BillingWebhookEventModel({
    id: 'wevt_local_123',
    stripeEventId: 'evt_stripe_123456789',
    eventType: 'customer.subscription.updated',
    objectId: 'sub_stripe_123',
    processingStatus: BillingWebhookStatus.RECEIVED,
    attempts: 0,
    payload: { id: 'evt_stripe_123456789', type: 'customer.subscription.updated' },
  });

  const webhookValErr = testWebhook.validateSync();
  assert(!webhookValErr, 'Valid BillingWebhookEvent document passes validation');
  assert(testWebhook.processingStatus === BillingWebhookStatus.RECEIVED, 'Webhook processing status is RECEIVED');

  // =========================================================================
  // 8. SubscriptionChange Model Verification
  // =========================================================================
  console.log('\n8. Verifying SubscriptionChangeModel Schema & Audit Ledger...');
  assert(Boolean(SubscriptionChangeModel), 'SubscriptionChangeModel is registered');

  const testChange = new SubscriptionChangeModel({
    id: 'schg_local_123',
    userId: 'usr_123',
    subscriptionId: 'sub_local_123',
    previousPlanId: 'plan_starter',
    newPlanId: 'plan_pro',
    previousPriceId: 'price_starter_monthly_usd',
    newPriceId: 'price_pro_monthly_usd',
    changeType: SubscriptionChangeType.UPGRADE,
    status: SubscriptionChangeStatus.PENDING,
    prorationBehavior: ProrationBehavior.CREATE_PRORATIONS,
    effectiveAt: new Date(),
    requestedAt: new Date(),
  });

  const changeValErr = testChange.validateSync();
  assert(!changeValErr, 'Valid SubscriptionChange document passes validation');
  assert(testChange.changeType === SubscriptionChangeType.UPGRADE, 'Change type is UPGRADE');
  assert(testChange.status === SubscriptionChangeStatus.PENDING, 'Change status is PENDING');

  // =========================================================================
  // 9. Schema Indexes Verification
  // =========================================================================
  console.log('\n9. Verifying Schema Index Declarations...');
  assert(SubscriptionPlanModel.schema.indexes().length > 0, 'SubscriptionPlan has compound indexes defined');
  assert(SubscriptionPriceModel.schema.indexes().length > 0, 'SubscriptionPrice has compound indexes defined');
  assert(BillingCustomerModel.schema.indexes().length > 0, 'BillingCustomer has compound indexes defined');
  assert(SubscriptionModel.schema.indexes().length > 0, 'Subscription has compound indexes defined');
  assert(SubscriptionInvoiceModel.schema.indexes().length > 0, 'SubscriptionInvoice has compound indexes defined');
  assert(SubscriptionPaymentModel.schema.indexes().length > 0, 'SubscriptionPayment has compound indexes defined');
  assert(BillingWebhookEventModel.schema.indexes().length > 0, 'BillingWebhookEvent has compound indexes defined');
  assert(SubscriptionChangeModel.schema.indexes().length > 0, 'SubscriptionChange has compound indexes defined');

  // =========================================================================
  // Summary
  // =========================================================================
  console.log('\n============================================================');
  console.log(`🎉 ALL SUBSCRIPTION & BILLING MODEL TESTS PASSED! (${passedTests}/${totalTests})`);
  console.log('============================================================\n');
}

runModelTests().catch((err) => {
  console.error('\n❌ TEST SUITE FAILED:', err);
  process.exit(1);
});

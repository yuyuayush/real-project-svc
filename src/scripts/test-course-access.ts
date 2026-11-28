import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { subscriptionPlanService } from '../services/subscription-plan.service.js';
import {
  SubscriptionModel,
  SubscriptionPlanModel,
  SubscriptionPriceModel,
  BillingCustomerModel,
} from '../models/index.js';
import { SubscriptionStatus, BillingInterval } from '../constants/subscription-enums.js';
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

async function runAccessTests() {
  console.log('\n============================================================');
  console.log('🧪 TESTING COURSE ACCESS GATING SERVICE');
  console.log('============================================================\n');

  if (mongoose.connection.readyState !== 1) {
    await mongoose.connect(env.MONGODB_URI);
  }

  const unsubscribedUserId = `usr_unsub_${uuidv4().slice(0, 8)}`;
  const subscribedUserId = `usr_sub_${uuidv4().slice(0, 8)}`;
  const subscriberEmail = `vip_${uuidv4().slice(0, 6)}@example.com`;
  const subId = `sub_access_${uuidv4().slice(0, 10)}`;

  // Test 1: User without subscription -> hasAccess should be FALSE
  console.log('1. Checking user without subscription...');
  const resNoSub = await subscriptionPlanService.checkUserSubscriptionAccess({
    userId: unsubscribedUserId,
    email: 'random@example.com',
  });
  assert(resNoSub.hasAccess === false, 'Non-subscriber receives hasAccess = false');
  assert(resNoSub.subscription === null, 'subscription payload is null');

  // Test 2: Create an active subscription in MongoDB for subscribedUserId
  console.log('\n2. Creating active subscription for test subscriber...');
  await SubscriptionModel.create({
    id: subId,
    userId: subscribedUserId,
    billingCustomerId: `bc_${subscribedUserId}`,
    stripeCustomerId: `cus_${subscribedUserId}`,
    stripeSubscriptionId: subId,
    stripeProductId: 'prod_Vhq7Qrudepq5kU',
    stripePriceId: 'price_1UgQQvGdqBtoBW9N2ii11VT6',
    planId: 'prod_Vhq7Qrudepq5kU',
    priceId: 'price_1UgQQvGdqBtoBW9N2ii11VT6',
    status: SubscriptionStatus.ACTIVE,
    quantity: 1,
    currency: 'INR',
    unitAmount: 89900,
    billingInterval: BillingInterval.MONTH,
    intervalCount: 1,
    currentPeriodStart: new Date(),
    currentPeriodEnd: new Date(Date.now() + 30 * 24 * 3600 * 1000),
    cancelAtPeriodEnd: false,
    syncedAt: new Date(),
  });

  // Test 3: Check access by userId -> hasAccess should be TRUE
  console.log('\n3. Checking access for subscribed user by userId...');
  const resSub = await subscriptionPlanService.checkUserSubscriptionAccess({
    userId: subscribedUserId,
  });
  assert(resSub.hasAccess === true, 'Subscriber receives hasAccess = true');
  assert(Boolean(resSub.subscription), 'Active subscription payload is returned');
  assert(resSub.subscription?.status === 'active', 'Subscription status is active');
  assert(resSub.subscription?.currency === 'INR', 'Currency matches INR');

  // Test 4: Check access via BillingCustomer email link
  console.log('\n4. Checking access through BillingCustomer email mapping...');
  await BillingCustomerModel.create({
    id: `bc_${subscribedUserId}`,
    userId: subscribedUserId,
    stripeCustomerId: `cus_${subscribedUserId}`,
    email: subscriberEmail.toLowerCase(),
    currency: 'INR',
  });

  const resEmail = await subscriptionPlanService.checkUserSubscriptionAccess({
    email: subscriberEmail,
  });
  assert(resEmail.hasAccess === true, 'Subscriber recognized via email mapping hasAccess = true');
  assert(resEmail.subscription?.stripeSubscriptionId === subId, 'Linked to correct Stripe subscription ID');

  console.log('\n============================================================');
  console.log(`🎉 ALL COURSE ACCESS TESTS PASSED! (${passedTests}/${totalTests})`);
  console.log('============================================================\n');

  // Cleanup
  await SubscriptionModel.deleteMany({ stripeSubscriptionId: subId });
  await BillingCustomerModel.deleteMany({ stripeCustomerId: `cus_${subscribedUserId}` });

  await mongoose.disconnect();
}

runAccessTests().catch((err) => {
  console.error('\n❌ TEST FAILED:', err);
  process.exit(1);
});

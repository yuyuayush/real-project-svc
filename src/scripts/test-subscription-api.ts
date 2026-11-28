/**
 * Verification Test: Subscription Service Layer & Pricing Catalog API
 *
 * Verifies:
 * - Public Pricing resolution for Language Learning courses
 * - Admin plan retrieval & Stripe product/price references
 * - Dynamic Status toggling (Active / Public)
 * - Stripe Catalog reconciliation
 * - Subscription Checkout Session generation
 */
import { subscriptionPlanService } from '../services/subscription-plan.service.js';
import { BillingInterval } from '../constants/subscription-enums.js';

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

async function runServiceTests() {
  console.log('\n============================================================');
  console.log('🧪 VERIFYING SUBSCRIPTION SERVICE & LANGUAGE PRICING API');
  console.log('============================================================\n');

  // Test 1: Fetch Public Pricing Plans for Language Courses
  console.log('1. Verifying getPublicPlansWithPricing()...');
  const publicPlans = await subscriptionPlanService.getPublicPlansWithPricing();
  assert(Array.isArray(publicPlans), 'Returns an array of plans');
  assert(publicPlans.length >= 3, `Seeded at least 3 plans (found ${publicPlans.length})`);

  const starterPlan = publicPlans.find((p) => p.code === 'STARTER');
  assert(Boolean(starterPlan), 'Starter "Language Explorer" plan exists');
  assert(starterPlan?.monthlyPrice?.unitAmount === 1900, 'Starter monthly price is $19.00');
  assert(starterPlan?.annualPrice?.unitAmount === 16800, 'Starter annual price is $168.00 ($14/mo)');
  assert(starterPlan?.features.length! >= 4, 'Starter plan includes learning features checklist');

  const proPlan = publicPlans.find((p) => p.code === 'PRO');
  assert(Boolean(proPlan), 'Pro "Fluency Immersion Pro" plan exists');
  assert(proPlan?.monthlyPrice?.unitAmount === 4900, 'Pro monthly price is $49.00');
  assert(proPlan?.annualSavingsPercent! >= 20, `Pro annual tier has >= 20% discount (got ${proPlan?.annualSavingsPercent}%)`);

  const masterPlan = publicPlans.find((p) => p.code === 'MASTER');
  assert(Boolean(masterPlan), 'Master "Global Polyglot Master" plan exists');
  assert(masterPlan?.monthlyPrice?.unitAmount === 9900, 'Master monthly price is $99.00');

  // Test 2: Admin Plan Retrieval
  console.log('\n2. Verifying getAllPlansForAdmin()...');
  const adminPlans = await subscriptionPlanService.getAllPlansForAdmin();
  assert(adminPlans.length >= 3, 'Admin plans list retrieved');
  assert(Boolean(adminPlans[0].prices[0].stripeProductId), 'Prices contain stripeProductId reference');
  assert(Boolean(adminPlans[0].prices[0].stripePriceId), 'Prices contain stripePriceId reference');

  // Test 3: Plan Lookup by ID or Code
  console.log('\n3. Verifying getPlanByIdOrCode()...');
  const foundByCode = await subscriptionPlanService.getPlanByIdOrCode('PRO');
  assert(foundByCode.code === 'PRO', 'Resolved plan by uppercase code "PRO"');
  const foundById = await subscriptionPlanService.getPlanByIdOrCode(starterPlan!.id);
  assert(foundById.id === starterPlan!.id, 'Resolved plan by ID');

  // Test 4: Toggle Plan Status
  console.log('\n4. Verifying togglePlanStatus()...');
  const toggled = await subscriptionPlanService.togglePlanStatus(starterPlan!.id, { isPublic: false });
  assert(toggled.isPublic === false, 'Successfully updated isPublic to false');
  const restored = await subscriptionPlanService.togglePlanStatus(starterPlan!.id, { isPublic: true });
  assert(restored.isPublic === true, 'Successfully restored isPublic to true');

  // Test 5: Reconcile / Sync Catalog with Stripe
  console.log('\n5. Verifying syncCatalogWithStripe()...');
  const syncResult = await subscriptionPlanService.syncCatalogWithStripe();
  assert(syncResult.syncedPlans >= 3, `Synced ${syncResult.syncedPlans} plans with Stripe`);
  assert(syncResult.syncedPrices >= 6, `Synced ${syncResult.syncedPrices} recurring prices with Stripe`);

  // Test 6: Subscription Checkout Session Generation
  console.log('\n6. Verifying createSubscriptionCheckout()...');
  const checkout = await subscriptionPlanService.createSubscriptionCheckout({
    planCodeOrId: 'PRO',
    billingInterval: BillingInterval.MONTH,
    customerEmail: 'student@example.com',
  });
  assert(Boolean(checkout.sessionId), 'Checkout generated valid sessionId');
  assert(Boolean(checkout.sessionUrl), 'Checkout generated sessionUrl');
  assert(checkout.amount === 4900, 'Checkout amount matches Pro monthly price (4900 cents)');

  console.log('\n============================================================');
  console.log(`🎉 ALL SUBSCRIPTION API TESTS PASSED! (${passedTests}/${totalTests})`);
  console.log('============================================================\n');
}

runServiceTests().catch((err) => {
  console.error('\n❌ TEST FAILED:', err);
  process.exit(1);
});

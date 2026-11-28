import mongoose from 'mongoose';
import { subscriptionPlanService } from '../services/subscription-plan.service.js';
import { env } from '../config/env.js';

async function main() {
  console.log('\n============================================================');
  console.log('🔄 RUNNING LIVE STRIPE CATALOG SYNC');
  console.log('============================================================\n');

  try {
    if (mongoose.connection.readyState !== 1) {
      console.log('Connecting to MongoDB:', env.MONGODB_URI);
      await mongoose.connect(env.MONGODB_URI);
      console.log('MongoDB connected.');
    }

    const result = await subscriptionPlanService.syncCatalogWithStripe();
    console.log(`\n🎉 SYNC SUCCESSFUL!`);
    console.log(`Synced Plans from Stripe: ${result.syncedPlans}`);
    console.log(`Synced Prices from Stripe: ${result.syncedPrices}`);
    console.log('\nCatalog Details:');
    for (const d of result.details) {
      console.log(`- [${d.code}] "${d.name}" (Stripe Product: ${d.stripeProductId}) with ${d.priceCount} prices`);
    }

    const publicPlans = await subscriptionPlanService.getPublicPlansWithPricing();
    console.log(`\nActive Public Plans for Pricing Page (${publicPlans.length}):`);
    for (const p of publicPlans) {
      console.log(`\n• Course: "${p.name}" (Code: ${p.code})`);
      console.log(`  Description: ${p.description}`);
      console.log(`  Features (${p.features.length}):`, p.features);
      console.log(`  Prices (${p.prices.length}):`);
      for (const pr of p.prices) {
        console.log(`    - [${pr.stripePriceId}] ${pr.unitAmount / 100} ${pr.currency} (${pr.billingInterval}) "${pr.nickname}"`);
      }
    }
  } catch (err: any) {
    console.error('Sync failed:', err);
  } finally {
    await mongoose.disconnect();
    process.exit(0);
  }
}

main();

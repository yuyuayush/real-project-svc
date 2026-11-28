import { stripeService } from '../services/stripe.service.js';
import { env } from '../config/env.js';

async function checkStripeCatalog() {
  console.log('Connecting to Stripe with key:', env.STRIPE_SECRET_KEY.slice(0, 14) + '...');
  try {
    const products = await stripeService.listProducts({ limit: 100 });
    console.log(`\n📦 FOUND ${products.length} PRODUCTS IN STRIPE ACCOUNT:`);
    for (const p of products) {
      console.log(`\n• Product ID: ${p.id}`);
      console.log(`  Name: ${p.name}`);
      console.log(`  Description: ${p.description || 'N/A'}`);
      console.log(`  Active: ${p.active}`);
      console.log(`  Metadata:`, p.metadata);
    }

    const prices = await stripeService.listPrices({ limit: 100 });
    console.log(`\n💳 FOUND ${prices.length} PRICES IN STRIPE ACCOUNT:`);
    for (const pr of prices) {
      console.log(`\n• Price ID: ${pr.id}`);
      console.log(`  Product: ${pr.product}`);
      console.log(`  Unit Amount: ${pr.unit_amount} ${pr.currency}`);
      console.log(`  Recurring:`, pr.recurring ? `${pr.recurring.interval_count || 1} ${pr.recurring.interval}` : 'one-time');
      console.log(`  Nickname: ${pr.nickname || 'N/A'}`);
      console.log(`  Active: ${pr.active}`);
    }
  } catch (err: any) {
    console.error('Error contacting Stripe:', err.message);
  }
}

checkStripeCatalog();

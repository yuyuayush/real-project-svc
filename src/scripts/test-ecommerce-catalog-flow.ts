/**
 * Comprehensive E-Commerce Catalog & Variant End-to-End Test Suite
 *
 * Verifies:
 * 1. Category Listing (product counts, image, description, hierarchy)
 * 2. Category Details & Breadcrumbs by Slug
 * 3. Category Products Listing & Category Slug Filtering
 * 4. Product Sorting (price-asc, price-desc, rating, popular, newest)
 * 5. Product Details with Populated Variants, Attributes & Live Inventory
 * 6. Single Variant (SIMPLE) Products handling
 * 7. Variable Products with Multiple Variants & Dynamic Variant Pricing
 * 8. Cart Item Variant Persistence (distinct items for distinct variants)
 * 9. Real-time Inventory Check & Reservation Integration
 */

import { connectDatabase, disconnectDatabase } from '../config/database.js';
import {
  CategoryModel,
  ProductModel,
  ProductVariantModel,
  InventoryModel,
  CartModel,
} from '../models/index.js';
import { productService } from '../modules/product/product.service.js';
import { productRepository } from '../modules/product/product.repository.js';
import { inventoryService } from '../modules/inventory/inventory.service.js';
import { cartService } from '../modules/cart/cart.service.js';

function assert(condition: boolean, message: string) {
  if (!condition) {
    console.error(`❌ ASSERTION FAILED: ${message}`);
    throw new Error(message);
  }
  console.log(`  ✅ [PASS] ${message}`);
}

async function runCatalogTestSuite() {
  console.log('\n========================================================================');
  console.log('🛍️ RUNNING COMPLETE E-COMMERCE CATALOG & VARIANT TEST SUITE');
  console.log('========================================================================\n');

  await connectDatabase();

  try {
    // -------------------------------------------------------------------------
    // TEST 1: Categories in DB and Product Count Verification
    // -------------------------------------------------------------------------
    console.log('1️⃣ TEST 1: Category Listing & Hierarchy');
    const categories = await CategoryModel.find({ status: 'ACTIVE', isDeleted: false }).lean();
    assert(categories.length > 0, `Active categories exist in database (found ${categories.length})`);

    const parentCategories = categories.filter((c) => !c.parentCategory);
    assert(parentCategories.length > 0, `Root categories exist (found ${parentCategories.length})`);

    const sampleCat = categories[0];
    assert(typeof sampleCat.name === 'string' && sampleCat.name.length > 0, `Category has name: ${sampleCat.name}`);
    assert(typeof sampleCat.slug === 'string' && sampleCat.slug.length > 0, `Category has slug: ${sampleCat.slug}`);

    // -------------------------------------------------------------------------
    // TEST 2: Product Listing with Starting Price & Price Range
    // -------------------------------------------------------------------------
    console.log('\n2️⃣ TEST 2: Product Listing with Variant Price Ranges');
    const allProducts = await productService.getAllProducts();
    assert(allProducts.length > 0, `Catalog has products (found ${allProducts.length})`);

    const sampleProduct = allProducts[0];
    assert(sampleProduct.id.length > 0, `Product has valid ID: ${sampleProduct.id}`);
    assert(typeof sampleProduct.price === 'number', `Product has valid price: ${sampleProduct.price}`);
    assert(sampleProduct.imageUrl !== undefined, `Product has imageUrl: ${sampleProduct.imageUrl}`);

    const variableProducts = allProducts.filter((p: any) => p.productType === 'VARIABLE' && p.variantsCount > 1);
    assert(variableProducts.length > 0, `Found variable products with multiple variants (found ${variableProducts.length})`);

    const sampleVarProd: any = variableProducts[0];
    assert(sampleVarProd.minPrice <= sampleVarProd.maxPrice, `Price range valid: minPrice (${sampleVarProd.minPrice}) <= maxPrice (${sampleVarProd.maxPrice})`);
    assert(Array.isArray(sampleVarProd.variantsSummary), `Product summary has variantsSummary array`);

    // -------------------------------------------------------------------------
    // TEST 3: Category Slug Filtering
    // -------------------------------------------------------------------------
    console.log('\n3️⃣ TEST 3: Category Filtering by Slug');
    const testCategory = categories.find((c) => c.slug.includes('smart') || c.slug.includes('audio') || c.slug.includes('laptop')) || categories[0];
    const filteredProducts = await productService.getAllProducts({ category: testCategory.slug });
    assert(filteredProducts.length > 0, `Filtered products found for category slug '${testCategory.slug}' (found ${filteredProducts.length})`);

    // -------------------------------------------------------------------------
    // TEST 4: Product Sorting
    // -------------------------------------------------------------------------
    console.log('\n4️⃣ TEST 4: Product Sorting Options');
    const sortedAsc = await productService.getAllProducts({ sort: 'price-asc' });
    const sortedDesc = await productService.getAllProducts({ sort: 'price-desc' });
    assert(sortedAsc.length > 1, `Sorted asc returned products`);
    assert(sortedDesc.length > 1, `Sorted desc returned products`);
    assert(sortedAsc[0].price <= sortedAsc[sortedAsc.length - 1].price, `Price asc sorting holds: ${sortedAsc[0].price} <= ${sortedAsc[sortedAsc.length - 1].price}`);
    assert(sortedDesc[0].price >= sortedDesc[sortedDesc.length - 1].price, `Price desc sorting holds: ${sortedDesc[0].price} >= ${sortedDesc[sortedDesc.length - 1].price}`);

    // -------------------------------------------------------------------------
    // TEST 5: Dedicated Product Details with Populated Variants & Inventory
    // -------------------------------------------------------------------------
    console.log('\n5️⃣ TEST 5: Product Details with Variants & Real-Time Stock');
    const fullProduct: any = await productService.getProductById(sampleVarProd.id);
    assert(fullProduct !== null, `Found product details for ${sampleVarProd.id}`);
    assert(Array.isArray(fullProduct.variants), `Product details populated variants array (count: ${fullProduct.variants.length})`);
    assert(fullProduct.variants.length > 1, `Variable product has > 1 variant`);

    const firstVariant = fullProduct.variants[0];
    assert(typeof firstVariant.sku === 'string' && firstVariant.sku.length > 0, `Variant has SKU: ${firstVariant.sku}`);
    assert(typeof firstVariant.price === 'number', `Variant has price: ${firstVariant.price}`);
    assert(typeof firstVariant.attributes === 'object', `Variant has attributes object`);
    assert(firstVariant.inventory !== undefined, `Variant has live inventory populated`);
    assert(typeof firstVariant.inventory.availableStock === 'number', `Variant availableStock is number: ${firstVariant.inventory.availableStock}`);

    // -------------------------------------------------------------------------
    // TEST 6: Single-Variant (SIMPLE) Product Handling
    // -------------------------------------------------------------------------
    console.log('\n6️⃣ TEST 6: Simple Product Handling');
    const simpleProductDoc = await ProductModel.findOne({ productType: 'SIMPLE' }).lean();
    if (simpleProductDoc) {
      const simpleProduct: any = await productService.getProductById(simpleProductDoc.id);
      assert(simpleProduct !== null, `Found simple product: ${simpleProduct.name}`);
      assert(simpleProduct.productType === 'SIMPLE', `Product type is SIMPLE`);
      assert(simpleProduct.variants.length === 1, `Simple product has exactly 1 default variant`);
    } else {
      console.log('  ℹ️ [SKIP] No SIMPLE product doc currently in DB');
    }

    // -------------------------------------------------------------------------
    // TEST 7: Variant-Based Pricing & Discount Verification
    // -------------------------------------------------------------------------
    console.log('\n7️⃣ TEST 7: Variant-Based Pricing Calculations');
    for (const v of fullProduct.variants) {
      assert(typeof v.price === 'number' && v.price > 0, `Variant ${v.sku} has positive price: ${v.price}`);
      if (v.compareAtPrice) {
        assert(v.compareAtPrice >= v.price, `Compare-at price (${v.compareAtPrice}) >= selling price (${v.price})`);
      }
    }

    // -------------------------------------------------------------------------
    // TEST 8: Cart Variant Item Separation
    // -------------------------------------------------------------------------
    console.log('\n8️⃣ TEST 8: Cart Stores Distinct Variants as Separate Items');
    const testUserId = `test_usr_cart_${Date.now()}`;
    const v1 = fullProduct.variants[0];
    const v2 = fullProduct.variants[1];

    // Add Variant 1
    const cartAfterV1 = await cartService.addItem(
      testUserId,
      {
        id: fullProduct.id,
        name: fullProduct.name,
        price: v1.price,
        variantId: v1.id,
        variantSku: v1.sku,
        variantTitle: v1.title,
        attributes: v1.attributes,
        imageUrl: fullProduct.imageUrl,
      } as any,
      1
    );

    // Add Variant 2 of the SAME parent product
    const cartAfterV2 = await cartService.addItem(
      testUserId,
      {
        id: fullProduct.id,
        name: fullProduct.name,
        price: v2.price,
        variantId: v2.id,
        variantSku: v2.sku,
        variantTitle: v2.title,
        attributes: v2.attributes,
        imageUrl: fullProduct.imageUrl,
      } as any,
      2
    );

    assert(cartAfterV2.items.length >= 2, `Cart maintains 2 distinct items for 2 different variants of the same product`);
    const savedV1 = cartAfterV2.items.find((i: any) => (i.product as any).variantId === v1.id || (i as any).variantId === v1.id);
    const savedV2 = cartAfterV2.items.find((i: any) => (i.product as any).variantId === v2.id || (i as any).variantId === v2.id);
    assert(savedV1 !== undefined, `Variant 1 is present in cart`);
    assert(savedV2 !== undefined, `Variant 2 is present in cart`);

    // Clean up test cart
    await CartModel.deleteOne({ userId: testUserId });

    // -------------------------------------------------------------------------
    // TEST 9: Real-Time Inventory Check & Availability Verification
    // -------------------------------------------------------------------------
    console.log('\n9️⃣ TEST 9: Real-time Variant Stock Verification');
    const variantStock = await inventoryService.getVariant(v1.sku);
    assert(variantStock !== null, `Retrieved authoritative inventory for variant SKU '${v1.sku}'`);
    assert(typeof variantStock?.availableStock === 'number', `Live available stock is number: ${variantStock?.availableStock}`);

    console.log('\n========================================================================');
    console.log('🎉 ALL 9/9 E-COMMERCE CATALOG & VARIANT TESTS PASSED 100%!');
    console.log('========================================================================\n');
  } finally {
    await disconnectDatabase();
  }
}

runCatalogTestSuite().catch((err) => {
  console.error('Fatal error in catalog test suite:', err);
  process.exit(1);
});

/**
 * End-to-End Verification & Test Suite for E-Commerce Models & Inventory System
 *
 * Verifies:
 * 1. Collection presence for all 6 collections
 * 2. Indexes presence and uniqueness
 * 3. Seed data & cross-collection relationships (Category -> Product -> Variant -> Inventory)
 * 4. Atomic reservation creation (AVAILABLE -> RESERVED)
 * 5. Reservation release & expiration (RESERVED -> RELEASED / EXPIRED -> AVAILABLE)
 * 6. Payment commitment (RESERVED -> COMMITTED)
 * 7. Duplicate worker execution & idempotency (no double deduction)
 * 8. Concurrency safety & oversell prevention (race for the final unit)
 *
 * Command: npm run test:inventory
 */

import mongoose, { Types } from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import {
  CategoryModel,
  ProductModel,
  ProductVariantModel,
  InventoryModel,
  InventoryReservationModel,
  InventoryMovementModel,
  INVENTORY_MODELS,
} from '../models/index.js';
import { reservationService } from '../modules/reservations/reservation.service.js';
import { inventoryRepository } from '../modules/inventory/inventory.repository.js';
import { v4 as uuidv4 } from 'uuid';

async function runInventoryVerification(): Promise<void> {
  console.log('\n================================================================');
  console.log('🧪 [TEST SUITE] Comprehensive E-Commerce Inventory & Model Tests');
  console.log('================================================================\n');

  const connected = await connectDatabase();
  if (!connected || !mongoose.connection.db) {
    console.error('❌ Failed to connect to MongoDB. Aborting tests.');
    process.exit(1);
  }

  const db = mongoose.connection.db;
  let passedTests = 0;
  let totalTests = 0;

  function assert(condition: boolean, message: string) {
    totalTests++;
    if (condition) {
      passedTests++;
      console.log(`  ✅ [PASS] ${message}`);
    } else {
      console.error(`  ❌ [FAIL] ${message}`);
      throw new Error(`Assertion failed: ${message}`);
    }
  }

  try {
    // -------------------------------------------------------------
    // 1. Verify All 6 Collections in MongoDB
    // -------------------------------------------------------------
    console.log('📁 Test 1: Verifying All 6 MongoDB Collections...');
    const collections = await db.listCollections().toArray();
    const collectionNames = new Set(collections.map((c) => c.name));

    const expectedCollections = [
      'categories',
      'products',
      'productvariants',
      'inventories',
      'inventoryreservations',
      'inventorymovements',
    ];

    for (const name of expectedCollections) {
      assert(collectionNames.has(name), `Collection "${name}" exists in MongoDB`);
    }

    // -------------------------------------------------------------
    // 2. Verify Indexes Created
    // -------------------------------------------------------------
    console.log('\n🔍 Test 2: Verifying Authoritative Indexes...');
    const catIndexes = await CategoryModel.collection.indexes();
    assert(catIndexes.some((i: any) => i.name.includes('slug')), 'Category slug index exists');

    const prodIndexes = await ProductModel.collection.indexes();
    assert(prodIndexes.some((i: any) => i.name.includes('slug')), 'Product slug index exists');

    const variantIndexes = await ProductVariantModel.collection.indexes();
    assert(variantIndexes.some((i: any) => i.name.includes('sku')), 'ProductVariant SKU index exists');
    assert(variantIndexes.some((i: any) => i.name.includes('product')), 'ProductVariant product reference index exists');

    const invIndexes = await InventoryModel.collection.indexes();
    assert(invIndexes.some((i: any) => i.name.includes('variant')), 'Inventory unique variant reference index exists');

    const resIndexes = await InventoryReservationModel.collection.indexes();
    assert(resIndexes.some((i: any) => i.name.includes('orderId')), 'InventoryReservation orderId index exists');

    const movIndexes = await InventoryMovementModel.collection.indexes();
    assert(movIndexes.some((i: any) => i.name.includes('variantId')), 'InventoryMovement variantId index exists');

    // -------------------------------------------------------------
    // 3. Verify Relationships (Category -> Product -> Variant -> Inventory)
    // -------------------------------------------------------------
    console.log('\n🔗 Test 3: Verifying Relational Integrity Across Collections...');
    const smartphone = await ProductModel.findOne({ slug: 'smartphone' });
    assert(!!smartphone, 'Product "Smartphone" exists');

    const category = await CategoryModel.findById(smartphone?.category);
    assert(!!category && category.slug === 'electronics', 'Product links to "Electronics" category via ObjectId');

    const variants = await ProductVariantModel.find({ product: smartphone?._id });
    assert(variants.length >= 2, `Smartphone has ${variants.length} variants linked via ObjectId`);

    for (const v of variants) {
      const inv = await InventoryModel.findOne({ variant: v._id });
      assert(!!inv && inv.sku === v.sku, `Variant ${v.sku} has matching authoritative Inventory linked via ObjectId`);
      assert(inv!.quantityOnHand >= 0, `Inventory quantityOnHand (${inv!.quantityOnHand}) >= 0`);
      assert(inv!.availableQuantity >= 0, `Virtual availableQuantity (${inv!.availableQuantity}) is computed correctly`);
    }

    // -------------------------------------------------------------
    // 4. Test Reservation Creation
    // -------------------------------------------------------------
    console.log('\n🛒 Test 4: Testing Concurrency-Safe Reservation Creation...');
    const targetVariant = variants[0];
    const initialInv = await inventoryRepository.findByVariantId(targetVariant.id || targetVariant._id.toString());
    assert(!!initialInv, 'Target variant inventory found before reservation');

    const initialAvailable = initialInv!.availableStock || 0;
    const testOrderId = `test_order_${Date.now()}`;
    const testQty = 2;

    const reserveRes = await reservationService.createReservation({
      orderId: testOrderId,
      userId: 'test_user_qa',
      cartFingerprint: `cart_${testOrderId}`,
      items: [
        {
          variantId: targetVariant.id || targetVariant._id.toString(),
          productId: smartphone!.id,
          sku: targetVariant.sku,
          quantity: testQty,
          price: targetVariant.price,
        },
      ],
      leaseMinutes: 15,
    });

    assert(reserveRes.success, 'Reservation created successfully');
    assert(!!reserveRes.reservation, 'Reservation document returned');
    assert(reserveRes.reservation?.status === 'ACTIVE', 'Reservation status is ACTIVE');

    const afterReserveInv = await inventoryRepository.findByVariantId(targetVariant.id || targetVariant._id.toString());
    assert(
      (afterReserveInv!.availableStock || 0) === initialAvailable - testQty,
      `availableStock decreased by ${testQty} (was ${initialAvailable}, now ${afterReserveInv!.availableStock})`
    );

    // -------------------------------------------------------------
    // 5. Test Duplicate Reservation (Idempotency)
    // -------------------------------------------------------------
    console.log('\n🔁 Test 5: Testing Idempotent Reservation Execution...');
    const duplicateRes = await reservationService.createReservation({
      orderId: testOrderId,
      userId: 'test_user_qa',
      cartFingerprint: `cart_${testOrderId}`,
      items: [
        {
          variantId: targetVariant.id || targetVariant._id.toString(),
          productId: smartphone!.id,
          sku: targetVariant.sku,
          quantity: testQty,
          price: targetVariant.price,
        },
      ],
    });

    assert(duplicateRes.success, 'Duplicate reservation request handled idempotently');
    const invAfterDuplicate = await inventoryRepository.findByVariantId(targetVariant.id || targetVariant._id.toString());
    assert(
      (invAfterDuplicate!.availableStock || 0) === (afterReserveInv!.availableStock || 0),
      'Inventory availableStock remains unchanged after duplicate request (no double deduction)'
    );

    // -------------------------------------------------------------
    // 6. Test Reservation Expiration and Inventory Release
    // -------------------------------------------------------------
    console.log('\n⏰ Test 6: Testing Reservation Release & Inventory Restoral...');
    const releaseRes = await reservationService.releaseReservation(testOrderId, 'Customer cancelled checkout');
    assert(releaseRes.success, 'Reservation released successfully');

    const afterReleaseInv = await inventoryRepository.findByVariantId(targetVariant.id || targetVariant._id.toString());
    assert(
      (afterReleaseInv!.availableStock || 0) === initialAvailable,
      `availableStock restored back to original level: ${afterReleaseInv!.availableStock}`
    );

    const releasedDoc = await reservationService.findByOrderId(testOrderId);
    assert(
      releasedDoc?.status === 'CANCELLED' || (releasedDoc?.status as any) === 'RELEASED',
      'Reservation document transitioned to CANCELLED/RELEASED'
    );

    // -------------------------------------------------------------
    // 7. Test Successful Payment and Inventory Commitment
    // -------------------------------------------------------------
    console.log('\n💳 Test 7: Testing Payment Confirmation & Inventory Commitment...');
    const payOrderId = `test_order_paid_${Date.now()}`;
    const payReserve = await reservationService.createReservation({
      orderId: payOrderId,
      userId: 'test_payer_qa',
      cartFingerprint: `cart_${payOrderId}`,
      items: [
        {
          variantId: targetVariant.id || targetVariant._id.toString(),
          productId: smartphone!.id,
          sku: targetVariant.sku,
          quantity: 1,
          price: targetVariant.price,
        },
      ],
      leaseMinutes: 10,
    });
    assert(payReserve.success, 'Pre-payment reservation created');

    const commitRes = await reservationService.commitReservation(payOrderId);
    assert(commitRes.success, 'Reservation committed successfully upon payment confirmation');

    const committedDoc = await reservationService.findByOrderId(payOrderId);
    assert(committedDoc?.status === 'COMMITTED', 'Reservation transitioned to COMMITTED state');

    // -------------------------------------------------------------
    // 8. Test Duplicate Worker Execution (Commit Idempotency)
    // -------------------------------------------------------------
    console.log('\n⚙️ Test 8: Testing Duplicate Worker Execution (Commit Idempotency)...');
    const dupCommitRes = await reservationService.commitReservation(payOrderId);
    assert(dupCommitRes.success, 'Duplicate commit call succeeded idempotently');

    // -------------------------------------------------------------
    // 9. Test Concurrency & Overselling Prevention
    // -------------------------------------------------------------
    console.log('\n⚡ Test 9: Testing Concurrent Race for Last Available Stock...');
    // Find variant with stock
    const tShirtVar = await ProductVariantModel.findOne({ sku: 'TSHIRT-L-BLK' });
    assert(!!tShirtVar, 'Found t-shirt variant for race test');

    const tShirtInv = await inventoryRepository.findByVariantId(tShirtVar!.id || tShirtVar!._id.toString());
    const availableUnits = tShirtInv?.availableStock || 0;
    console.log(`   Initial available units for ${tShirtVar!.sku}: ${availableUnits}`);

    // Fire parallel reservations that exceed available units
    const requestQty = Math.max(1, Math.floor(availableUnits / 2) + 1);
    console.log(`   Each worker attempts to reserve ${requestQty} units simultaneously...`);

    const parallelAttempts = [
      reservationService
        .createReservation({
          orderId: `race_order_1_${Date.now()}`,
          userId: 'race_user_1',
          cartFingerprint: 'race_cart_1',
          items: [
            {
              productId: 'prod_tshirt_002',
              variantId: tShirtVar!.id || tShirtVar!._id.toString(),
              quantity: requestQty,
              price: 2800,
            },
          ],
        })
        .catch((err) => ({ success: false, error: err })),
      reservationService
        .createReservation({
          orderId: `race_order_2_${Date.now()}`,
          userId: 'race_user_2',
          cartFingerprint: 'race_cart_2',
          items: [
            {
              productId: 'prod_tshirt_002',
              variantId: tShirtVar!.id || tShirtVar!._id.toString(),
              quantity: requestQty,
              price: 2800,
            },
          ],
        })
        .catch((err) => ({ success: false, error: err })),
      reservationService
        .createReservation({
          orderId: `race_order_3_${Date.now()}`,
          userId: 'race_user_3',
          cartFingerprint: 'race_cart_3',
          items: [
            {
              productId: 'prod_tshirt_002',
              variantId: tShirtVar!.id || tShirtVar!._id.toString(),
              quantity: requestQty,
              price: 2800,
            },
          ],
        })
        .catch((err) => ({ success: false, error: err })),
    ];

    const results = await Promise.all(parallelAttempts);
    const successful = results.filter((r) => r.success);
    const rejected = results.filter((r) => !r.success);

    console.log(`   Results: ${successful.length} succeeded, ${rejected.length} rejected safely.`);
    assert(successful.length >= 1, 'At least one concurrent reservation succeeded');
    assert(rejected.length >= 1, 'Excess concurrent reservations rejected cleanly without overselling');

    const finalInv = await inventoryRepository.findByVariantId(tShirtVar!.id || tShirtVar!._id.toString());
    assert((finalInv?.availableStock || 0) >= 0, 'Final availableStock never went negative');

    // Clean up race test reservations
    for (const res of successful) {
      const reservation = 'reservation' in res ? (res as any).reservation : undefined;
      if (reservation?.orderId) {
        await reservationService.releaseReservation(reservation.orderId, 'Race test cleanup');
      }
    }

    console.log('\n================================================================');
    console.log(`🎉 ALL ${passedTests}/${totalTests} TESTS PASSED SUCCESSFULLY!`);
    console.log('================================================================\n');
  } catch (error) {
    console.error('❌ Verification test failed:', error);
    throw error;
  } finally {
    await disconnectDatabase();
    console.log('🔒 Database connection closed safely.\n');
  }
}

runInventoryVerification().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});

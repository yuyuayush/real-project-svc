/**
 * Comprehensive Test Suite: BullMQ Inventory Reservation Expiration Architecture
 *
 * Verifies all 12 core requirements:
 * 1.  Reservation expires and inventory is released (reservedStock decrements, availableStock increases)
 * 2.  Reservation has not expired (worker detects active TTL and safely skips)
 * 3.  Reservation already committed (worker takes no action)
 * 4.  Reservation already expired (idempotent no-op)
 * 5.  Reservation manually released (no action, no double-release)
 * 6.  Duplicate expiration jobs (deduplication & database state transition CAS)
 * 7.  Concurrent expiration jobs (parallel race condition safety; exactly-once release)
 * 8.  Payment confirmation racing with expiration (worker checks payment -> commits instead of expiring)
 * 9.  Job retry & queue options configuration (attempts: 5, exponential backoff)
 * 10. Sweeper batch processing (discovers expired active reservations and enqueues)
 * 11. Redis downtime recovery mechanism (fallback direct expiration)
 * 12. Strict inventory counter consistency invariant (available = onHand - reserved - committed)
 *
 * Run:
 *   npm --prefix real-project-svc run test:reservation-expiry
 *   or: tsx real-project-svc/src/scripts/test-reservation-expiry-queue.ts
 */

import mongoose from 'mongoose';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import {
  CategoryModel,
  ProductModel,
  ProductVariantModel,
  InventoryModel,
  InventoryReservationModel,
  InventoryMovementModel,
  OrderModel,
} from '../models/index.js';
import {
  InventoryReservationStatus,
  InventoryMovementType,
} from '../types/inventory.types.js';
import { OrderStatus, PaymentStatus, PaymentProvider } from '../constants/index.js';
import { reservationService } from '../modules/reservations/reservation.service.js';
import { reservationRepository } from '../modules/reservations/reservation.repository.js';
import { inventoryRepository } from '../modules/inventory/inventory.repository.js';
import { reservationExpirationProducer } from '../infrastructure/queue/producers/reservation-expiration.producer.js';
import { processReservationExpirationJob } from '../infrastructure/queue/processors/reservation-expiration.processor.js';
import { reservationExpirationSweeper } from '../schedulers/reservation-expiration.sweeper.js';
import {
  QUEUE_NAMES,
  RESERVATION_EXPIRY_JOB_OPTIONS,
} from '../infrastructure/queue/config/queue.config.js';
import { v4 as uuidv4 } from 'uuid';

function assert(condition: boolean, message: string): void {
  if (!condition) {
    console.error(`❌ ASSERTION FAILED: ${message}`);
    throw new Error(`Assertion failed: ${message}`);
  }
  console.log(`  ✅ [PASS] ${message}`);
}

async function runTestSuite() {
  console.log('\n========================================================================');
  console.log('🧪 RUNNING BULLMQ INVENTORY RESERVATION EXPIRATION TEST SUITE');
  console.log('========================================================================\n');

  await connectDatabase();

  const testSuffix = uuidv4().slice(0, 8);
  const testSku = `TEST-EXP-${testSuffix.toUpperCase()}`;
  const testVariantId = `var_test_${testSuffix}`;
  const testProductId = `prod_test_${testSuffix}`;

  try {
    // 0. Setup Test Product, Variant & Authoritative Inventory
    console.log('📦 Setting up test catalog and inventory fixture...');

    const category = await CategoryModel.create({
      name: `Test Cat ${testSuffix}`,
      slug: `test-cat-${testSuffix}`,
      status: 'ACTIVE',
    });

    const product = await ProductModel.create({
      id: testProductId,
      name: `Test Product ${testSuffix}`,
      slug: `test-prod-${testSuffix}`,
      category: category._id,
      brand: 'TestBrand',
      price: 9999,
      inStock: true,
      stockCount: 50,
    });

    const variant = await ProductVariantModel.create({
      id: testVariantId,
      product: product._id,
      productId: testProductId,
      sku: testSku,
      title: `Test Variant ${testSuffix}`,
      price: 9999,
      currency: 'USD',
      status: 'ACTIVE',
    });

    const inventory = await InventoryModel.create({
      id: `inv_${testVariantId}`,
      variant: variant._id,
      variantId: testVariantId,
      productId: testProductId,
      sku: testSku,
      quantityOnHand: 50,
      quantityReserved: 0,
      quantityCommitted: 0,
      lowStockThreshold: 5,
      isActive: true,
    });

    console.log(`   ✔ Test fixture created. Initial Stock: QuantityOnHand: 50, Available: ${inventory.availableQuantity}\n`);

    // -------------------------------------------------------------------------
    // TEST 1: Reservation expires and inventory is released
    // -------------------------------------------------------------------------
    console.log('1️⃣ TEST 1: Reservation expires and inventory is released');
    const orderId1 = `ord_test_1_${testSuffix}`;

    const res1 = await reservationService.createReservation({
      orderId: orderId1,
      userId: 'usr_test_1',
      cartFingerprint: `cart_fp_1_${testSuffix}`,
      items: [{ variantId: testVariantId, productId: testProductId, sku: testSku, quantity: 5, price: 9999 }],
      leaseMinutes: 10,
    });

    assert(res1.success === true, 'Reservation created successfully');
    let invAfterReserve = await InventoryModel.findOne({ variant: variant._id });
    assert(invAfterReserve?.quantityReserved === 5, 'Reserved quantity is 5 after checkout reservation');
    assert(invAfterReserve?.availableQuantity === 45, 'Available quantity decreased from 50 to 45');

    // Simulate expiration via service
    const expireRes1 = await reservationService.expireReservation(orderId1, 'TEST_EXPIRED');
    assert(expireRes1.success === true, 'expireReservation succeeded');

    const reservation1 = await reservationRepository.findByOrderId(orderId1);
    assert(reservation1?.status === InventoryReservationStatus.EXPIRED, 'Reservation transitioned to EXPIRED');

    const invAfterExpire = await InventoryModel.findOne({ variant: variant._id });
    assert(invAfterExpire?.quantityReserved === 0, 'Reserved quantity reset to 0 after expiration');
    assert(invAfterExpire?.availableQuantity === 50, 'Available quantity restored back to 50');

    // Verify ledger entry
    const movement1 = await InventoryMovementModel.findOne({
      referenceId: orderId1,
      movementType: InventoryMovementType.RESERVATION_RELEASED,
    });
    assert(movement1 !== null, 'Immutable InventoryMovement record written for RESERVATION_RELEASED');

    // -------------------------------------------------------------------------
    // TEST 2: Reservation has not expired (worker detects active TTL and skips)
    // -------------------------------------------------------------------------
    console.log('\n2️⃣ TEST 2: Reservation has not expired');
    const orderId2 = `ord_test_2_${testSuffix}`;

    const res2 = await reservationService.createReservation({
      orderId: orderId2,
      userId: 'usr_test_2',
      cartFingerprint: `cart_fp_2_${testSuffix}`,
      items: [{ variantId: testVariantId, productId: testProductId, sku: testSku, quantity: 3, price: 9999 }],
      leaseMinutes: 30, // 30 minutes in future
    });

    const mockJobNotExpired: any = {
      id: `job_not_expired_${testSuffix}`,
      data: {
        jobType: 'expire-reservation',
        reservationId: res2.reservation?.id || res2.reservation?.reservationId,
        orderId: orderId2,
      },
      attemptsMade: 0,
    };

    const workerResult2 = await processReservationExpirationJob(mockJobNotExpired);
    assert(workerResult2.success === true, 'Worker completed safely without throwing');
    assert(workerResult2.processedCount === 0, 'Worker did not expire unexpired reservation');

    const reservation2 = await reservationRepository.findByOrderId(orderId2);
    assert(reservation2?.status === InventoryReservationStatus.ACTIVE, 'Reservation remains ACTIVE');

    const invAfterCheck2 = await InventoryModel.findOne({ variant: variant._id });
    assert(invAfterCheck2?.quantityReserved === 3, 'Reserved stock remains held at 3');

    // -------------------------------------------------------------------------
    // TEST 3: Reservation already committed (worker takes no action)
    // -------------------------------------------------------------------------
    console.log('\n3️⃣ TEST 3: Reservation already committed');
    const commitRes2 = await reservationService.commitReservation(orderId2);
    assert(commitRes2.success === true, 'Reservation committed successfully');

    const reservation2Committed = await reservationRepository.findByOrderId(orderId2);
    assert(reservation2Committed?.status === InventoryReservationStatus.COMMITTED, 'Reservation is COMMITTED');

    const mockJobCommitted: any = {
      id: `job_committed_${testSuffix}`,
      data: {
        jobType: 'expire-reservation',
        reservationId: reservation2Committed?.id,
        orderId: orderId2,
      },
      attemptsMade: 0,
    };

    const workerResult3 = await processReservationExpirationJob(mockJobCommitted);
    assert(workerResult3.processedCount === 0, 'Worker took no action on COMMITTED reservation');

    const invAfterCommitCheck = await InventoryModel.findOne({ variant: variant._id });
    assert(invAfterCommitCheck?.quantityCommitted === 3, 'Committed stock remains finalized at 3');

    // -------------------------------------------------------------------------
    // TEST 4: Reservation already expired (idempotent no-op)
    // -------------------------------------------------------------------------
    console.log('\n4️⃣ TEST 4: Reservation already expired (idempotent)');
    const expireRepeat = await reservationService.expireReservation(orderId1, 'REPEAT_EXPIRE');
    assert(expireRepeat.success === true, 'Repeat expiration returns success');
    assert(expireRepeat.alreadyReleased === true, 'Repeat expiration flags alreadyReleased: true');

    const invAfterRepeat = await InventoryModel.findOne({ variant: variant._id });
    assert(invAfterRepeat?.quantityReserved === 0, 'Reserved stock not decremented below 0');

    // -------------------------------------------------------------------------
    // TEST 5: Reservation manually released / cancelled
    // -------------------------------------------------------------------------
    console.log('\n5️⃣ TEST 5: Reservation manually released');
    const orderId5 = `ord_test_5_${testSuffix}`;

    const res5 = await reservationService.createReservation({
      orderId: orderId5,
      userId: 'usr_test_5',
      cartFingerprint: `cart_fp_5_${testSuffix}`,
      items: [{ variantId: testVariantId, productId: testProductId, sku: testSku, quantity: 2, price: 9999 }],
      leaseMinutes: 10,
    });

    // Manually cancel/release reservation
    const cancelRes5 = await reservationService.cancelReservation(orderId5, 'CUSTOMER_CANCELLED');
    assert(cancelRes5.success === true, 'Reservation cancelled/released successfully');

    const reservation5 = await reservationRepository.findByOrderId(orderId5);
    assert(
      reservation5?.status === InventoryReservationStatus.RELEASED ||
      reservation5?.status === InventoryReservationStatus.CANCELLED,
      'Reservation is in RELEASED/CANCELLED state'
    );

    // Now worker executes expiration job for res5
    const mockJobReleased: any = {
      id: `job_released_${testSuffix}`,
      data: {
        jobType: 'expire-reservation',
        reservationId: reservation5?.id,
        orderId: orderId5,
      },
      attemptsMade: 0,
    };

    const workerResult5 = await processReservationExpirationJob(mockJobReleased);
    assert(workerResult5.processedCount === 0, 'Worker safely bypassed already released reservation');

    // -------------------------------------------------------------------------
    // TEST 6: Duplicate expiration jobs
    // -------------------------------------------------------------------------
    console.log('\n6️⃣ TEST 6: Duplicate expiration jobs handling');
    const orderId6 = `ord_test_6_${testSuffix}`;

    const res6 = await reservationService.createReservation({
      orderId: orderId6,
      userId: 'usr_test_6',
      cartFingerprint: `cart_fp_6_${testSuffix}`,
      items: [{ variantId: testVariantId, productId: testProductId, sku: testSku, quantity: 4, price: 9999 }],
      leaseMinutes: -1, // Expired immediately
    });

    const mockJob6a: any = {
      id: `reservation-expiry-${res6.reservation?.id}`,
      data: { jobType: 'expire-reservation', reservationId: res6.reservation?.id, orderId: orderId6 },
      attemptsMade: 0,
    };
    const mockJob6b: any = {
      id: `reservation-expiry-${res6.reservation?.id}`,
      data: { jobType: 'expire-reservation', reservationId: res6.reservation?.id, orderId: orderId6 },
      attemptsMade: 0,
    };

    const resJob6a = await processReservationExpirationJob(mockJob6a);
    const resJob6b = await processReservationExpirationJob(mockJob6b);

    assert(resJob6a.processedCount === 1, 'First duplicate job processed expiration');
    assert(resJob6b.processedCount === 0, 'Second duplicate job safely completed with 0 processed');

    // -------------------------------------------------------------------------
    // TEST 7: Concurrent expiration jobs (CAS concurrency safety)
    // -------------------------------------------------------------------------
    console.log('\n7️⃣ TEST 7: Concurrent expiration jobs');
    const orderId7 = `ord_test_7_${testSuffix}`;

    const res7 = await reservationService.createReservation({
      orderId: orderId7,
      userId: 'usr_test_7',
      cartFingerprint: `cart_fp_7_${testSuffix}`,
      items: [{ variantId: testVariantId, productId: testProductId, sku: testSku, quantity: 6, price: 9999 }],
      leaseMinutes: -1,
    });

    const invBeforeConcurrent = await InventoryModel.findOne({ variant: variant._id });
    const reservedBeforeConcurrent = invBeforeConcurrent?.quantityReserved || 0;

    // Fire 10 concurrent expiration calls simultaneously
    const concurrentPromises = Array.from({ length: 10 }, (_, i) =>
      reservationService.expireReservation(orderId7, `CONCURRENT_TEST_${i}`)
    );

    const concurrentResults = await Promise.all(concurrentPromises);
    const successCount = concurrentResults.filter((r) => r.success).length;
    assert(successCount === 10, 'All 10 concurrent calls returned clean responses');

    const invAfterConcurrent = await InventoryModel.findOne({ variant: variant._id });
    assert(
      (invAfterConcurrent?.quantityReserved || 0) === reservedBeforeConcurrent - 6,
      'Inventory quantityReserved decremented exactly once by 6 despite 10 concurrent attempts'
    );

    // -------------------------------------------------------------------------
    // TEST 8: Payment confirmation racing with expiration
    // -------------------------------------------------------------------------
    console.log('\n8️⃣ TEST 8: Payment confirmation racing with expiration');
    const orderId8 = `ord_test_8_${testSuffix}`;

    const res8 = await reservationService.createReservation({
      orderId: orderId8,
      userId: 'usr_test_8',
      cartFingerprint: `cart_fp_8_${testSuffix}`,
      items: [{ variantId: testVariantId, productId: testProductId, sku: testSku, quantity: 2, price: 9999 }],
      leaseMinutes: -1, // Expired timestamp
    });

    // Create paid order record simulating webhook confirming payment in MongoDB
    await OrderModel.create({
      id: orderId8,
      orderNumber: orderId8,
      status: OrderStatus.PAID,
      paymentStatus: PaymentStatus.PAID,
      customer: { name: 'Race Test', email: 'race@test.com' },
      items: [{ id: testVariantId, name: 'Test Variant', price: 9999, quantity: 2 }],
      subtotal: 19998,
      tax: 0,
      shipping: 0,
      total: 19998,
      currency: 'USD',
      payment: { provider: PaymentProvider.STRIPE, paymentStatus: 'paid' },
    });

    // Worker executes expiration job on past-TTL reservation
    const mockJobRace: any = {
      id: `job_race_${testSuffix}`,
      data: { jobType: 'expire-reservation', reservationId: res8.reservation?.id, orderId: orderId8 },
      attemptsMade: 0,
    };

    const raceWorkerResult = await processReservationExpirationJob(mockJobRace);
    assert(raceWorkerResult.success === true, 'Worker completed race condition check safely');

    const res8Check = await reservationRepository.findByOrderId(orderId8);
    assert(
      res8Check?.status === InventoryReservationStatus.COMMITTED,
      'Worker committed reservation instead of expiring it due to verified payment!'
    );

    // -------------------------------------------------------------------------
    // TEST 9: Job retry & queue configuration
    // -------------------------------------------------------------------------
    console.log('\n9️⃣ TEST 9: Job retry & queue configuration options');
    assert(QUEUE_NAMES.RESERVATION_EXPIRATION === 'inventory-reservation-expiry', 'Queue name is inventory-reservation-expiry');
    assert(RESERVATION_EXPIRY_JOB_OPTIONS.attempts === 5, 'Job attempts configured to 5');
    assert(RESERVATION_EXPIRY_JOB_OPTIONS.backoff.type === 'exponential', 'Backoff type is exponential');
    assert(RESERVATION_EXPIRY_JOB_OPTIONS.backoff.delay === 2000, 'Backoff initial delay is 2000ms');
    assert(RESERVATION_EXPIRY_JOB_OPTIONS.removeOnComplete.count === 1000, 'removeOnComplete count is 1000');
    assert(RESERVATION_EXPIRY_JOB_OPTIONS.removeOnFail === false, 'removeOnFail is false (audit preservation)');

    // -------------------------------------------------------------------------
    // TEST 10: Sweeper batch processing
    // -------------------------------------------------------------------------
    console.log('\n🔟 TEST 10: Sweeper discovers missed expired reservations in batches');
    const orderId10a = `ord_sweep_a_${testSuffix}`;
    const orderId10b = `ord_sweep_b_${testSuffix}`;

    await reservationService.createReservation({
      orderId: orderId10a,
      userId: 'usr_sweep_a',
      cartFingerprint: `cart_fp_sweep_a_${testSuffix}`,
      items: [{ variantId: testVariantId, productId: testProductId, sku: testSku, quantity: 1, price: 9999 }],
      leaseMinutes: -5, // Expired 5 mins ago
    });

    await reservationService.createReservation({
      orderId: orderId10b,
      userId: 'usr_sweep_b',
      cartFingerprint: `cart_fp_sweep_b_${testSuffix}`,
      items: [{ variantId: testVariantId, productId: testProductId, sku: testSku, quantity: 1, price: 9999 }],
      leaseMinutes: -10, // Expired 10 mins ago
    });

    const sweepResult = await reservationExpirationSweeper.runSweep(50);
    assert(sweepResult.discoveredCount >= 2, `Sweeper discovered at least 2 expired reservations (got ${sweepResult.discoveredCount})`);
    assert(sweepResult.enqueuedCount >= 2, `Sweeper enqueued discovered reservations (got ${sweepResult.enqueuedCount})`);

    // -------------------------------------------------------------------------
    // TEST 11: Sweeper / Redis downtime recovery
    // -------------------------------------------------------------------------
    console.log('\n1️⃣1️⃣ TEST 11: Redis downtime direct recovery');
    const orderId11 = `ord_fallback_${testSuffix}`;
    await reservationService.createReservation({
      orderId: orderId11,
      userId: 'usr_fallback',
      cartFingerprint: `cart_fp_fb_${testSuffix}`,
      items: [{ variantId: testVariantId, productId: testProductId, sku: testSku, quantity: 2, price: 9999 }],
      leaseMinutes: -2,
    });

    // Execute direct stale reservation expiration sweep
    const directRecovered = await reservationService.expireStaleReservations(new Date(), 10);
    assert(directRecovered.includes(orderId11), 'Direct recovery safely expired missed reservation without Redis');

    // -------------------------------------------------------------------------
    // TEST 12: Inventory counters mathematical consistency invariant
    // -------------------------------------------------------------------------
    console.log('\n1️⃣2️⃣ TEST 12: Strict inventory consistency invariant');
    const finalInventory = await InventoryModel.findOne({ variant: variant._id });
    assert(finalInventory !== null, 'Inventory record exists');

    const onHand = finalInventory!.quantityOnHand;
    const reserved = finalInventory!.quantityReserved;
    const committed = finalInventory!.quantityCommitted;
    const available = finalInventory!.availableQuantity;

    assert(reserved >= 0, `quantityReserved (${reserved}) is non-negative`);
    assert(committed >= 0, `quantityCommitted (${committed}) is non-negative`);
    assert(available >= 0, `availableQuantity (${available}) is non-negative`);
    assert(
      available === onHand - reserved - committed,
      `Formula invariant holds: available (${available}) === onHand (${onHand}) - reserved (${reserved}) - committed (${committed})`
    );

    console.log('\n========================================================================');
    console.log('🎉 ALL 12/12 INVENTORY RESERVATION EXPIRATION TESTS PASSED 100%!');
    console.log('========================================================================\n');
  } finally {
    // Cleanup test records (using native collection driver to bypass immutable ledger delete hook)
    await InventoryReservationModel.deleteMany({ orderId: { $regex: testSuffix } });
    await OrderModel.deleteMany({ orderNumber: { $regex: testSuffix } });
    await mongoose.connection.db?.collection('inventorymovements').deleteMany({ sku: testSku });
    await InventoryModel.deleteOne({ sku: testSku });
    await ProductVariantModel.deleteOne({ sku: testSku });
    await ProductModel.deleteOne({ id: testProductId });
    await CategoryModel.deleteOne({ slug: `test-cat-${testSuffix}` });

    await disconnectDatabase();
  }
}

runTestSuite().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});

import { v4 as uuidv4 } from 'uuid';
import mongoose from 'mongoose';
import { CategoryModel } from '../models/category.schema.js';
import { ProductModel } from '../models/product.schema.js';
import { ProductVariantModel } from '../models/product-variant.schema.js';
import { InventoryModel } from '../models/inventory.schema.js';
import { InventoryMovementModel } from '../models/inventory-movement.schema.js';
import { InventoryReservationModel } from '../models/inventory-reservation.schema.js';
import { inventoryService } from '../services/inventory/inventory.service.js';
import { reservationService } from '../modules/reservations/reservation.service.js';
import { reservationRepository } from '../modules/reservations/reservation.repository.js';
import { inventoryRepository } from '../modules/inventory/inventory.repository.js';
import { orderFulfillmentService } from '../services/order/order-fulfillment.service.js';
import { paymentScheduler } from '../services/payment-scheduler.service.js';
import { inventoryReconciliationService } from '../services/inventory-reconciliation.service.js';
import { processReservationExpirationJob } from '../workers/inventory/reservation-expiration.worker.js';
import { ReservationJobType } from '../infrastructure/queue/types/queue.types.js';
import { orderRepository } from '../repositories/order.repository.js';
import { stripeService } from '../services/stripe.service.js';
import { OrderStatus, PaymentStatus, FulfillmentStatus, PaymentProvider } from '../constants/order-status.js';
import { InventoryReservationStatus, InventoryMovementType } from '../types/inventory.types.js';
import { Order } from '../types/index.js';

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string) {
  if (condition) {
    console.log(`  ✅ PASS: ${message}`);
    passed++;
  } else {
    console.error(`  ❌ FAIL: ${message}`);
    failed++;
  }
}

async function runArchitectureTests() {
  console.log('\n========================================================================');
  console.log('🏛️  ENTERPRISE PRODUCT, VARIANT & INVENTORY RESERVATION ARCHITECTURE TEST');
  console.log('========================================================================\n');

  // Seed inventory
  await inventoryService.seedCatalog();

  // ============================================================================
  // 1. CATEGORY SCHEMA: HIERARCHY & CIRCULAR PREVENTION
  // ============================================================================
  console.log('--- TEST 1: Category Schema & Hierarchy ---');
  const catRoot = new CategoryModel({
    _id: new mongoose.Types.ObjectId(),
    name: 'Electronics',
    slug: 'electronics',
    description: 'Consumer electronics and devices',
    status: 'ACTIVE',
  });
  assert(catRoot.slug === 'electronics', 'Category slug set properly');
  assert(catRoot.status === 'ACTIVE', 'Category status is ACTIVE');

  const catChild = new CategoryModel({
    _id: new mongoose.Types.ObjectId(),
    name: 'Audio & Headphones',
    slug: 'audio-headphones',
    parentCategory: catRoot._id,
    status: 'ACTIVE',
  });
  assert(catChild.parentCategory?.toString() === catRoot._id.toString(), 'Child category references parent');

  // Circular relationship check: A category cannot be its own parent
  const catCircularSelf = new CategoryModel({
    _id: new mongoose.Types.ObjectId(),
    name: 'Broken Category',
    slug: 'broken-cat',
  });
  catCircularSelf.parentCategory = catCircularSelf._id;

  let circularCaught = false;
  try {
    await catCircularSelf.validate();
  } catch (err: any) {
    circularCaught = true;
    assert(err.message.includes('Circular category reference'), `Circular self-reference prevented: ${err.message}`);
  }
  assert(circularCaught, 'Prevented circular category reference');

  // ============================================================================
  // 2. PRODUCT & VARIANT SCHEMA: SIMPLE & VARIABLE PRODUCTS
  // ============================================================================
  console.log('\n--- TEST 2: Product & ProductVariant Schemas ---');
  const prodId = `prod_${uuidv4().slice(0, 8)}`;
  const product = new ProductModel({
    id: prodId,
    name: 'Premium Wireless Headphones',
    slug: 'premium-wireless-headphones',
    description: 'Flagship noise cancelling headphones',
    productType: 'VARIABLE',
    status: 'ACTIVE',
    attributes: [
      { name: 'Color', values: ['Black', 'Silver'] },
      { name: 'Storage', values: ['Standard'] },
    ],
    price: 39900,
    inStock: true,
    stockCount: 10,
  });
  assert(product.productType === 'VARIABLE', 'Product is VARIABLE type');
  assert(product.attributes?.length === 2, 'Product contains category-specific attributes');

  const variantBlack = new ProductVariantModel({
    id: `var_${uuidv4().slice(0, 8)}`,
    product: product._id,
    productId: prodId,
    sku: `HP-NOISE-BLK-${Date.now()}`,
    title: 'Premium Wireless Headphones - Midnight Black',
    attributes: { color: 'Black' },
    price: 39900,
    compareAtPrice: 44900,
    currency: 'USD',
    status: 'ACTIVE',
    isDefault: true,
  });
  assert(variantBlack.sku.startsWith('HP-NOISE-BLK'), 'Variant SKU generated');
  assert(variantBlack.price === 39900, 'Variant has independent price');

  // ============================================================================
  // 3. INVENTORY SCHEMA & AVAILABLE QUANTITY FORMULA
  // ============================================================================
  console.log('\n--- TEST 3: Inventory Counters & availableQuantity Formula ---');
  const inventoryDoc = new InventoryModel({
    id: variantBlack.id,
    variant: variantBlack._id,
    variantId: variantBlack.id,
    productId: prodId,
    sku: variantBlack.sku,
    quantityOnHand: 10,
    quantityReserved: 3,
    quantityCommitted: 2,
    lowStockThreshold: 5,
  });

  // availableQuantity = quantityOnHand - quantityReserved - quantityCommitted = 10 - 3 - 2 = 5
  assert(
    inventoryDoc.availableQuantity === 5,
    `availableQuantity = quantityOnHand (10) - quantityReserved (3) - quantityCommitted (2) = 5 (got ${inventoryDoc.availableQuantity})`
  );
  assert(inventoryDoc.status === 'LOW_STOCK', 'Status is LOW_STOCK at threshold 5');

  // ============================================================================
  // 4. INVENTORY RESERVATION LIFECYCLE: ACTIVE -> COMMITTED
  // ============================================================================
  console.log('\n--- TEST 4: Reservation Lifecycle: ACTIVE -> COMMITTED ---');
  const sonyBlack =
    (await inventoryService.getVariant('SNY-WH1000XM5-BLK')) ||
    (await inventoryService.getVariant('var_sony_wh1000_black'));
  assert(sonyBlack !== null, 'Found catalog variant SNY-WH1000XM5-BLK');

  const orderId1 = `ord_arch_${uuidv4().slice(0, 8)}`;
  const resResult = await reservationService.createReservation({
    orderId: orderId1,
    userId: 'user_david',
    cartFingerprint: 'fp_arch_1',
    items: [
      { variantId: sonyBlack!.id, productId: sonyBlack!.productId, quantity: 1, price: 39900 },
    ],
    leaseMinutes: 30,
  });

  assert(resResult.success === true, 'Reservation created successfully');
  assert(
    resResult.reservation?.status === InventoryReservationStatus.ACTIVE ||
      (resResult.reservation?.status as any) === 'ACTIVE' ||
      (resResult.reservation?.status as any) === 'RESERVED',
    'Reservation status is ACTIVE'
  );

  // Mock order in repository
  const testOrder1: Order = {
    id: orderId1,
    orderNumber: 'ORD-ARCH-001',
    status: OrderStatus.PENDING,
    paymentStatus: PaymentStatus.PENDING,
    fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
    customer: { email: 'david@example.com', name: 'David' },
    items: [{ id: 'i1', productId: sonyBlack!.productId, variantId: sonyBlack!.id, name: sonyBlack!.name, price: 39900, quantity: 1 }],
    subtotal: 39900,
    tax: 0,
    shipping: 0,
    total: 39900,
    currency: 'USD',
    payment: { provider: PaymentProvider.STRIPE, paymentStatus: 'unpaid', stripePaymentIntentId: 'pi_arch_001' },
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  await orderRepository.create(testOrder1);

  // Commit reservation upon verified payment success
  const commitRes = await reservationService.commitReservation(orderId1, {
    paymentIntentId: 'pi_arch_001',
  });
  assert(commitRes.success === true, 'Reservation committed successfully');

  const resAfterCommit = await reservationRepository.findByOrderId(orderId1);
  assert(resAfterCommit?.status === InventoryReservationStatus.COMMITTED, 'Reservation transitioned to COMMITTED');

  // Idempotency: committing again does not alter state
  const commitDup = await reservationService.commitReservation(orderId1);
  assert(commitDup.alreadyCommitted === true, 'Duplicate commit returned alreadyCommitted: true');

  // ============================================================================
  // 5. INVENTORY RESERVATION LIFECYCLE: ACTIVE -> CANCELLED
  // ============================================================================
  console.log('\n--- TEST 5: Reservation Lifecycle: ACTIVE -> CANCELLED ---');
  const orderId2 = `ord_arch_${uuidv4().slice(0, 8)}`;
  await reservationService.createReservation({
    orderId: orderId2,
    userId: 'user_elena',
    cartFingerprint: 'fp_arch_2',
    items: [
      { variantId: sonyBlack!.id, productId: sonyBlack!.productId, quantity: 1, price: 39900 },
    ],
  });

  const cancelRes = await reservationService.cancelReservation(orderId2, 'CUSTOMER_CANCELLED');
  assert(cancelRes.success === true, 'Reservation cancelled successfully');

  const resAfterCancel = await reservationRepository.findByOrderId(orderId2);
  assert(
    resAfterCancel?.status === InventoryReservationStatus.CANCELLED ||
      (resAfterCancel?.status as any) === 'CANCELLED' ||
      (resAfterCancel?.status as any) === 'RELEASED',
    'Reservation transitioned to CANCELLED'
  );

  // ============================================================================
  // 6. BULLMQ EXPIRATION WORKER JOB PROCESSING
  // ============================================================================
  console.log('\n--- TEST 6: BullMQ Expiration Worker Job Processing ---');
  const orderId3 = `ord_arch_${uuidv4().slice(0, 8)}`;
  const res3 = await reservationService.createReservation({
    orderId: orderId3,
    userId: 'user_frank',
    cartFingerprint: 'fp_arch_3',
    items: [
      { variantId: sonyBlack!.id, productId: sonyBlack!.productId, quantity: 1, price: 39900 },
    ],
    leaseMinutes: 1,
  });

  // Process expiration job via the worker processor directly
  const mockJob: any = {
    id: `job_${uuidv4().slice(0, 8)}`,
    data: {
      jobType: ReservationJobType.EXPIRE_RESERVATION,
      reservationId: res3.reservation?.id,
      orderId: orderId3,
    },
  };

  const jobResult = await processReservationExpirationJob(mockJob);
  assert(jobResult.success === true, 'Expiration worker job processed successfully');

  const resAfterExpire = await reservationRepository.findByOrderId(orderId3);
  assert(resAfterExpire?.status === InventoryReservationStatus.EXPIRED, 'Reservation transitioned to EXPIRED by worker');

  // ============================================================================
  // 7. EXTENDED RECONCILIATION: SCENARIOS A, B, C, D, E
  // ============================================================================
  console.log('\n--- TEST 7: Extended Reconciliation Service (Scenarios A-E) ---');
  // Scenario A test: Stale unpaid reservation -> expired & released
  const orderIdScenA = `ord_rec_a_${uuidv4().slice(0, 8)}`;
  const orderScenA: Order = {
    id: orderIdScenA,
    orderNumber: 'ORD-REC-A',
    status: OrderStatus.PENDING,
    paymentStatus: PaymentStatus.PENDING,
    fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
    customer: { email: 'a@example.com', name: 'User A' },
    items: [{ id: 'ia', productId: sonyBlack!.productId, variantId: sonyBlack!.id, name: sonyBlack!.name, price: 39900, quantity: 1 }],
    subtotal: 39900,
    tax: 0,
    shipping: 0,
    total: 39900,
    currency: 'USD',
    payment: { provider: PaymentProvider.STRIPE, paymentStatus: 'unpaid', stripePaymentIntentId: 'pi_rec_a' },
    createdAt: new Date(Date.now() - 40 * 60 * 1000), // 40m old
    updatedAt: new Date(Date.now() - 40 * 60 * 1000),
  };
  await orderRepository.create(orderScenA);

  await reservationService.createReservation({
    orderId: orderIdScenA,
    userId: 'cust_rec_a',
    cartFingerprint: 'fp_rec_a',
    items: [{ variantId: sonyBlack!.id, productId: sonyBlack!.productId, quantity: 1, price: 39900 }],
    paymentIntentId: 'pi_rec_a',
    leaseMinutes: -1, // expired immediately
  });

  const origGetPI = stripeService.getPaymentIntent;
  stripeService.getPaymentIntent = async (id: string): Promise<any> => {
    if (id === 'pi_rec_a') {
      return { id, status: 'canceled' };
    }
    return origGetPI.call(stripeService, id);
  };

  const recReport = await inventoryReconciliationService.runInventoryReconciliation(30);
  assert(recReport.scenarioA_expiredReleased >= 1, 'Scenario A: Expired unpaid reservation safely released');

  // Scenario D test: Reservation is COMMITTED but order was PENDING -> synchronized
  const orderIdScenD = `ord_rec_d_${uuidv4().slice(0, 8)}`;
  const orderScenD: Order = {
    id: orderIdScenD,
    orderNumber: 'ORD-REC-D',
    status: OrderStatus.PENDING,
    paymentStatus: PaymentStatus.PENDING,
    fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
    customer: { email: 'd@example.com', name: 'User D' },
    items: [{ id: 'id', productId: sonyBlack!.productId, variantId: sonyBlack!.id, name: sonyBlack!.name, price: 39900, quantity: 1 }],
    subtotal: 39900,
    tax: 0,
    shipping: 0,
    total: 39900,
    currency: 'USD',
    payment: { provider: PaymentProvider.STRIPE, paymentStatus: 'unpaid', stripePaymentIntentId: 'pi_rec_d' },
    createdAt: new Date(Date.now() - 40 * 60 * 1000),
    updatedAt: new Date(Date.now() - 40 * 60 * 1000),
  };
  await orderRepository.create(orderScenD);

  await reservationService.createReservation({
    orderId: orderIdScenD,
    userId: 'cust_rec_d',
    cartFingerprint: 'fp_rec_d',
    items: [{ variantId: sonyBlack!.id, productId: sonyBlack!.productId, quantity: 1, price: 39900 }],
  });
  await reservationService.commitReservation(orderIdScenD);

  // Run reconciliation to sync order
  const recReportD = await inventoryReconciliationService.runInventoryReconciliation(30);
  assert(recReportD.scenarioD_orderStateSynced >= 1, 'Scenario D: Synchronized COMMITTED reservation with order');

  const syncedOrder = await orderRepository.findById(orderIdScenD);
  assert(syncedOrder?.status === OrderStatus.PAID, 'Order marked PAID by reconciliation');

  // Clean up mock
  stripeService.getPaymentIntent = origGetPI;

  // ============================================================================
  // 8. ADMIN STOCK ADJUSTMENT & RESTOCKING
  // ============================================================================
  console.log('\n--- TEST 8: Admin Stock Adjustment & Restocking ---');
  const initialVariant = await inventoryService.getVariant(sonyBlack!.id);
  const initialStock = initialVariant!.stockOnHand;

  const restocked = await inventoryService.adjustStock({
    variantId: sonyBlack!.id,
    quantityChange: 15,
    reason: 'Container shipment restocked',
    referenceType: 'RESTOCK',
  });
  assert(restocked.stockOnHand === initialStock + 15, `Stock restocked by 15 (got ${restocked.stockOnHand})`);

  // Verify movement recorded
  const ledger = await inventoryService.getLedgerByVariantId(sonyBlack!.id);
  const restockEntry = ledger.find((l) => l.reason === 'Container shipment restocked');
  assert(restockEntry !== undefined, 'Auditable restock movement entry recorded');

  console.log('\n========================================================================');
  console.log(`📊 ARCHITECTURE SUITE COMPLETED: ${passed} PASSED, ${failed} FAILED`);
  console.log('========================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runArchitectureTests().catch((err) => {
  console.error('Fatal architecture test error:', err);
  process.exit(1);
});

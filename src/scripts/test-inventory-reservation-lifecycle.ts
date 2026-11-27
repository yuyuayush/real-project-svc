import { v4 as uuidv4 } from 'uuid';
import { inventoryService } from '../services/inventory/inventory.service.js';
import { inventoryRepository } from '../repositories/inventory.repository.js';
import { orderFulfillmentService } from '../services/order/order-fulfillment.service.js';
import { paymentScheduler } from '../services/payment-scheduler.service.js';
import { orderRepository } from '../repositories/order.repository.js';
import { stripeService } from '../services/stripe.service.js';
import { OrderStatus, PaymentStatus, FulfillmentStatus } from '../constants/order-status.js';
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

async function runTestSuite() {
  console.log('\n================================================================');
  console.log('🧪 COMPREHENSIVE INVENTORY RESERVATION & RECONCILIATION TEST');
  console.log('================================================================\n');

  // Seed inventory
  await inventoryService.seedCatalog();

  // Test 1: SKU/Variant inventory tracking & availableStock formula
  console.log('--- TEST 1: Variant Level Inventory Tracking & Calculations ---');
  const sonyBlack = await inventoryService.getVariant('WH1000XM5-BLK');
  assert(sonyBlack !== null, 'Found Sony WH-1000XM5 Black variant by SKU');
  assert(sonyBlack!.stockOnHand === 2, `Initial stockOnHand is 2 (got ${sonyBlack?.stockOnHand})`);
  assert(sonyBlack!.reservedStock === 0, `Initial reservedStock is 0 (got ${sonyBlack?.reservedStock})`);
  assert(sonyBlack!.availableStock === 2, `Initial availableStock = stockOnHand - reservedStock = 2 (got ${sonyBlack?.availableStock})`);
  assert(sonyBlack!.status === 'LOW_STOCK', `Initial status is LOW_STOCK (got ${sonyBlack?.status})`);

  // Test 2: Concurrency-safe atomic reservation
  console.log('\n--- TEST 2: Multi-variant Atomic Checkout Reservation ---');
  const orderId1 = `ord_test_${uuidv4().slice(0, 8)}`;
  const res1 = await inventoryService.reserveInventory({
    orderId: orderId1,
    userId: 'cust_alice',
    cartFingerprint: 'fp_123',
    items: [
      { variantId: sonyBlack!.id, productId: sonyBlack!.productId, quantity: 1, price: 39900 },
    ],
    leaseMinutes: 30,
  });

  assert(res1.success === true, 'Successfully reserved 1 unit of Sony Black');
  const sonyBlackAfterRes = await inventoryService.getVariant(sonyBlack!.id);
  assert(sonyBlackAfterRes!.stockOnHand === 2, 'stockOnHand remains 2 (physical stock not deducted yet)');
  assert(sonyBlackAfterRes!.reservedStock === 1, 'reservedStock increased to 1');
  assert(sonyBlackAfterRes!.availableStock === 1, 'availableStock reduced to 1');

  // Verify ledger entry for reservation
  const ledger1 = await inventoryService.getLedgerByVariantId(sonyBlack!.id);
  const resEntry = ledger1.find((l) => l.movementType === InventoryMovementType.RESERVATION_CREATED && l.referenceId === orderId1);
  assert(resEntry !== undefined, 'Ledger recorded RESERVATION_CREATED entry');
  assert(resEntry?.quantity === 1, 'Ledger entry quantity is 1');

  // Test 3: Idempotent duplicate reservation for same order
  console.log('\n--- TEST 3: Idempotent Duplicate Reservation Request ---');
  const res1Dup = await inventoryService.reserveInventory({
    orderId: orderId1,
    userId: 'cust_alice',
    cartFingerprint: 'fp_123',
    items: [
      { variantId: sonyBlack!.id, productId: sonyBlack!.productId, quantity: 1, price: 39900 },
    ],
  });
  assert(res1Dup.success === true, 'Duplicate reservation request succeeded idempotently');
  const sonyBlackAfterDup = await inventoryService.getVariant(sonyBlack!.id);
  assert(sonyBlackAfterDup!.reservedStock === 1, 'reservedStock was NOT incremented twice');

  // Test 4: Insufficient stock rejection & atomic rollback
  console.log('\n--- TEST 4: Insufficient Stock Rejection & All-or-Nothing Rollback ---');
  const orderIdReject = `ord_test_reject_${uuidv4().slice(0, 8)}`;
  let rejected = false;
  try {
    await inventoryService.reserveInventory({
      orderId: orderIdReject,
      userId: 'cust_bob',
      cartFingerprint: 'fp_reject',
      items: [
        { variantId: sonyBlack!.id, productId: sonyBlack!.productId, quantity: 5, price: 39900 }, // only 1 available!
      ],
    });
  } catch (err: any) {
    rejected = true;
    assert(err.message.includes('Insufficient stock'), `Correct error message: ${err.message}`);
  }
  assert(rejected, 'Reservation rejected when requestedQuantity > availableStock');

  // Test 5: Concurrency race condition protection
  console.log('\n--- TEST 5: Concurrent Checkouts Competing for Remaining Stock ---');
  const orderIdAlice = `ord_concurrent_alice_${uuidv4().slice(0, 8)}`;
  const orderIdCharlie = `ord_concurrent_charlie_${uuidv4().slice(0, 8)}`;

  // There is only 1 available unit left of Sony Black
  const results = await Promise.allSettled([
    inventoryService.reserveInventory({
      orderId: orderIdAlice,
      userId: 'cust_alice',
      cartFingerprint: 'fp_a',
      items: [{ variantId: sonyBlack!.id, productId: sonyBlack!.productId, quantity: 1, price: 39900 }],
    }),
    inventoryService.reserveInventory({
      orderId: orderIdCharlie,
      userId: 'cust_charlie',
      cartFingerprint: 'fp_c',
      items: [{ variantId: sonyBlack!.id, productId: sonyBlack!.productId, quantity: 1, price: 39900 }],
    }),
  ]);

  const fulfilled = results.filter((r) => r.status === 'fulfilled');
  const rejectedCount = results.filter((r) => r.status === 'rejected');
  assert(fulfilled.length === 1, `Exactly 1 concurrent checkout won the last unit (got ${fulfilled.length})`);
  assert(rejectedCount.length === 1, `Exactly 1 concurrent checkout was rejected (got ${rejectedCount.length})`);

  const sonyBlackAfterRace = await inventoryService.getVariant(sonyBlack!.id);
  assert(sonyBlackAfterRace!.reservedStock === 2, 'reservedStock is exactly 2 (all units reserved)');
  assert(sonyBlackAfterRace!.availableStock === 0, 'availableStock is 0');
  assert(sonyBlackAfterRace!.status === 'OUT_OF_STOCK', 'Status correctly transitioned to OUT_OF_STOCK');

  // Test 6: Payment Success & Sale Commitment
  console.log('\n--- TEST 6: Payment Success & Sale Commitment (RESERVED -> COMMITTED) ---');
  // Create mock order in repository for orderId1
  const testOrder1: Order = {
    id: orderId1,
    orderNumber: 'ORD-TEST-001',
    status: OrderStatus.PENDING,
    paymentStatus: PaymentStatus.PENDING,
    fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
    customer: { email: 'alice@example.com', name: 'Alice' },
    items: [{ id: 'i1', productId: sonyBlack!.productId, variantId: sonyBlack!.id, name: sonyBlack!.name, price: 39900, quantity: 1 }],
    subtotal: 39900,
    tax: 0,
    shipping: 0,
    total: 39900,
    currency: 'USD',
    payment: { provider: 'stripe' as any, paymentStatus: 'unpaid', stripePaymentIntentId: 'pi_test_001' },
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  await orderRepository.create(testOrder1);

  // Commit reservation via shared payment confirmation service
  const confirmedOrder = await orderFulfillmentService.handlePaymentSuccess({
    orderId: orderId1,
    stripePaymentIntentId: 'pi_test_001',
    paymentMethodType: 'card',
  });

  assert(confirmedOrder !== null, 'handlePaymentSuccess confirmed order');
  assert(confirmedOrder?.status === OrderStatus.PAID, 'Order marked PAID');

  const sonyBlackAfterCommit = await inventoryService.getVariant(sonyBlack!.id);
  assert(sonyBlackAfterCommit!.stockOnHand === 1, 'stockOnHand decremented from 2 to 1 (physical deduction)');
  assert(sonyBlackAfterCommit!.reservedStock === 1, 'reservedStock decremented from 2 to 1');
  assert(sonyBlackAfterCommit!.soldQuantity === 1, 'soldQuantity incremented to 1');

  const reservation1 = await inventoryService.findReservationByOrderId(orderId1);
  assert(reservation1?.status === InventoryReservationStatus.COMMITTED, 'Reservation status transitioned to COMMITTED');

  const ledgerAfterSale = await inventoryService.getLedgerByVariantId(sonyBlack!.id);
  const saleEntry = ledgerAfterSale.find((l) => l.movementType === InventoryMovementType.SALE_COMMITTED && l.referenceId === orderId1);
  assert(saleEntry !== undefined, 'Ledger recorded SALE_COMMITTED entry');

  // Test 7: Safe Reservation Release
  console.log('\n--- TEST 7: Safe Reservation Release on Payment Cancellation / Failure ---');
  // Identify the other order that won the race in Test 5
  const winningConcurrentOrderId = fulfilled[0].status === 'fulfilled' && (fulfilled[0] as any).value.reservation.orderId;
  assert(Boolean(winningConcurrentOrderId), `Winning order ID is ${winningConcurrentOrderId}`);

  const releaseRes = await inventoryService.releaseReservation(winningConcurrentOrderId, 'PAYMENT_CANCELLED_BY_CUSTOMER');
  assert(releaseRes.success === true, 'Reservation released successfully');

  const sonyBlackAfterRelease = await inventoryService.getVariant(sonyBlack!.id);
  assert(sonyBlackAfterRelease!.stockOnHand === 1, 'stockOnHand remains 1 (not decreased on release)');
  assert(sonyBlackAfterRelease!.reservedStock === 0, 'reservedStock reduced from 1 to 0');
  assert(sonyBlackAfterRelease!.availableStock === 1, 'availableStock naturally increased back to 1');
  assert(sonyBlackAfterRelease!.status === 'LOW_STOCK', 'Status transitioned back to LOW_STOCK');

  const ledgerAfterRelease = await inventoryService.getLedgerByVariantId(sonyBlack!.id);
  const relEntry = ledgerAfterRelease.find((l) => l.movementType === InventoryMovementType.RESERVATION_RELEASED && l.referenceId === winningConcurrentOrderId);
  assert(relEntry !== undefined, 'Ledger recorded RESERVATION_RELEASED entry');

  // Release idempotency: releasing already released reservation does nothing
  const releaseResDup = await inventoryService.releaseReservation(winningConcurrentOrderId, 'REPEAT_RELEASE');
  assert(releaseResDup.alreadyReleased === true, 'Duplicate release recognized as already released');
  const sonyBlackAfterRelDup = await inventoryService.getVariant(sonyBlack!.id);
  assert(sonyBlackAfterRelDup!.reservedStock === 0, 'reservedStock remained 0 (not decremented below 0)');

  // Cannot release a committed reservation
  const releaseCommitted = await inventoryService.releaseReservation(orderId1, 'TRY_RELEASE_COMMITTED');
  assert(releaseCommitted.success === false, 'Cannot release a COMMITTED reservation');

  // Test 8: Reconciliation Scenario A (Stripe succeeded, backend crashed -> recovered & committed)
  console.log('\n--- TEST 8: Reconciliation Scenario A (Stripe Succeeded, Backend Recovered) ---');
  const orderIdScenA = `ord_scen_a_${uuidv4().slice(0, 8)}`;
  const orderScenA: Order = {
    id: orderIdScenA,
    orderNumber: 'ORD-SCEN-A',
    status: OrderStatus.PENDING,
    paymentStatus: PaymentStatus.PENDING,
    fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
    customer: { email: 'scen_a@example.com', name: 'Scenario A' },
    items: [{ id: 'i_a', productId: sonyBlack!.productId, variantId: sonyBlack!.id, name: sonyBlack!.name, price: 39900, quantity: 1 }],
    subtotal: 39900,
    tax: 0,
    shipping: 0,
    total: 39900,
    currency: 'USD',
    payment: { provider: 'stripe' as any, paymentStatus: 'unpaid', stripePaymentIntentId: 'pi_scen_a_mock' },
    createdAt: new Date(Date.now() - 40 * 60 * 1000), // 40 minutes old
    updatedAt: new Date(Date.now() - 40 * 60 * 1000),
  };
  await orderRepository.create(orderScenA);

  await inventoryService.reserveInventory({
    orderId: orderIdScenA,
    userId: 'cust_scen_a',
    cartFingerprint: 'fp_scen_a',
    items: [{ variantId: sonyBlack!.id, productId: sonyBlack!.productId, quantity: 1, price: 39900 }],
    paymentIntentId: 'pi_scen_a_mock',
  });

  // Mock Stripe returning 'succeeded' for this PaymentIntent
  const origGetPI = stripeService.getPaymentIntent;
  stripeService.getPaymentIntent = async (id: string): Promise<any> => {
    if (id === 'pi_scen_a_mock') {
      return { id, status: 'succeeded', customer: 'cus_scen_a' };
    }
    return origGetPI.call(stripeService, id);
  };

  // Run reconciliation
  const recSummaryA = await paymentScheduler.runReconciliation(true);
  const scenADetail = recSummaryA.details.find((d) => d.orderId === orderIdScenA);
  assert(scenADetail !== undefined && scenADetail.action === 'recovered_paid', 'Reconciliation recovered Scenario A order to PAID');

  const resScenA = await inventoryService.findReservationByOrderId(orderIdScenA);
  assert(resScenA?.status === InventoryReservationStatus.COMMITTED, 'Scenario A reservation was COMMITTED by reconciliation');

  // Test 9: Reconciliation Scenario B (Stripe Payment Canceled/Failed -> Reservation Safely Released)
  console.log('\n--- TEST 9: Reconciliation Scenario B (Stripe Canceled -> Reservation Safely Released) ---');
  const orderIdScenB = `ord_scen_b_${uuidv4().slice(0, 8)}`;
  // Let's restock 2 units first to test with
  await inventoryService.adjustStock({
    variantId: sonyBlack!.id,
    quantityChange: 2,
    reason: 'Restocking test units',
  });

  const orderScenB: Order = {
    id: orderIdScenB,
    orderNumber: 'ORD-SCEN-B',
    status: OrderStatus.PENDING,
    paymentStatus: PaymentStatus.PENDING,
    fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
    customer: { email: 'scen_b@example.com', name: 'Scenario B' },
    items: [{ id: 'i_b', productId: sonyBlack!.productId, variantId: sonyBlack!.id, name: sonyBlack!.name, price: 39900, quantity: 1 }],
    subtotal: 39900,
    tax: 0,
    shipping: 0,
    total: 39900,
    currency: 'USD',
    payment: { provider: 'stripe' as any, paymentStatus: 'unpaid', stripePaymentIntentId: 'pi_scen_b_canceled' },
    createdAt: new Date(Date.now() - 40 * 60 * 1000),
    updatedAt: new Date(Date.now() - 40 * 60 * 1000),
  };
  await orderRepository.create(orderScenB);

  await inventoryService.reserveInventory({
    orderId: orderIdScenB,
    userId: 'cust_scen_b',
    cartFingerprint: 'fp_scen_b',
    items: [{ variantId: sonyBlack!.id, productId: sonyBlack!.productId, quantity: 1, price: 39900 }],
    paymentIntentId: 'pi_scen_b_canceled',
    leaseMinutes: 1, // Expired
  });

  stripeService.getPaymentIntent = async (id: string): Promise<any> => {
    if (id === 'pi_scen_b_canceled') {
      return { id, status: 'canceled' };
    }
    return origGetPI.call(stripeService, id);
  };

  const recSummaryB = await paymentScheduler.runReconciliation(true);
  const resScenB = await inventoryService.findReservationByOrderId(orderIdScenB);
  assert(resScenB?.status === InventoryReservationStatus.RELEASED, 'Scenario B reservation safely transitioned to RELEASED');

  // Test 10: Reconciliation Scenario C (Stripe Status Uncertain / Processing -> Keep Reservation Active)
  console.log('\n--- TEST 10: Reconciliation Scenario C (Payment Processing -> Keep Reservation Active) ---');
  const orderIdScenC = `ord_scen_c_${uuidv4().slice(0, 8)}`;
  const orderScenC: Order = {
    id: orderIdScenC,
    orderNumber: 'ORD-SCEN-C',
    status: OrderStatus.PENDING,
    paymentStatus: PaymentStatus.PENDING,
    fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
    customer: { email: 'scen_c@example.com', name: 'Scenario C' },
    items: [{ id: 'i_c', productId: sonyBlack!.productId, variantId: sonyBlack!.id, name: sonyBlack!.name, price: 39900, quantity: 1 }],
    subtotal: 39900,
    tax: 0,
    shipping: 0,
    total: 39900,
    currency: 'USD',
    payment: { provider: 'stripe' as any, paymentStatus: 'unpaid', stripePaymentIntentId: 'pi_scen_c_processing' },
    createdAt: new Date(Date.now() - 40 * 60 * 1000),
    updatedAt: new Date(Date.now() - 40 * 60 * 1000),
  };
  await orderRepository.create(orderScenC);

  await inventoryService.reserveInventory({
    orderId: orderIdScenC,
    userId: 'cust_scen_c',
    cartFingerprint: 'fp_scen_c',
    items: [{ variantId: sonyBlack!.id, productId: sonyBlack!.productId, quantity: 1, price: 39900 }],
    paymentIntentId: 'pi_scen_c_processing',
    leaseMinutes: 1,
  });

  stripeService.getPaymentIntent = async (id: string): Promise<any> => {
    if (id === 'pi_scen_c_processing') {
      return { id, status: 'processing' };
    }
    return origGetPI.call(stripeService, id);
  };

  await paymentScheduler.runReconciliation(true);
  const resScenC = await inventoryService.findReservationByOrderId(orderIdScenC);
  assert(resScenC?.status === InventoryReservationStatus.RESERVED, 'Scenario C: Reservation was NOT released because status is processing');

  // Clean up mock
  stripeService.getPaymentIntent = origGetPI;

  // Test 11: Reconciliation Scenario D (Delayed Payment Confirmation after Release)
  console.log('\n--- TEST 11: Scenario D (Delayed Payment Confirmation after Release) ---');
  // Scenario D1: Physical inventory available -> Recover & complete sale
  const orderIdScenD1 = `ord_scen_d1_${uuidv4().slice(0, 8)}`;
  const orderScenD1: Order = {
    id: orderIdScenD1,
    orderNumber: 'ORD-SCEN-D1',
    status: OrderStatus.PENDING,
    paymentStatus: PaymentStatus.PENDING,
    fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
    customer: { email: 'scen_d1@example.com', name: 'Scenario D1' },
    items: [{ id: 'i_d1', productId: sonyBlack!.productId, variantId: sonyBlack!.id, name: sonyBlack!.name, price: 39900, quantity: 1 }],
    subtotal: 39900,
    tax: 0,
    shipping: 0,
    total: 39900,
    currency: 'USD',
    payment: { provider: 'stripe' as any, paymentStatus: 'unpaid', stripePaymentIntentId: 'pi_scen_d1' },
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  await orderRepository.create(orderScenD1);

  // Reserve and immediately release to simulate premature expiration
  await inventoryService.reserveInventory({
    orderId: orderIdScenD1,
    userId: 'cust_scen_d1',
    cartFingerprint: 'fp_scen_d1',
    items: [{ variantId: sonyBlack!.id, productId: sonyBlack!.productId, quantity: 1, price: 39900 }],
  });
  await inventoryService.releaseReservation(orderIdScenD1, 'PREMATURE_EXPIRATION');

  const resD1Before = await inventoryService.findReservationByOrderId(orderIdScenD1);
  assert(resD1Before?.status === InventoryReservationStatus.RELEASED, 'Reservation is currently RELEASED');

  // Now delayed Stripe payment confirms success
  const confirmedD1 = await orderFulfillmentService.handlePaymentSuccess({
    orderId: orderIdScenD1,
    stripePaymentIntentId: 'pi_scen_d1',
  });
  assert(confirmedD1?.status === OrderStatus.PAID, 'Order marked PAID despite prior reservation release');
  const resD1After = await inventoryService.findReservationByOrderId(orderIdScenD1);
  assert(resD1After?.status === InventoryReservationStatus.COMMITTED, 'Reservation recovered and COMMITTED');
  assert(resD1After?.metadata?.recoveredFromReleased === true, 'Reservation metadata reflects recoveredFromReleased');

  // Scenario D2: Physical inventory depleted -> Flag exception without crashing or negative stock
  console.log('\n--- TEST 12: Scenario D2 (Delayed Payment when Stock Depleted) ---');
  const orderIdScenD2 = `ord_scen_d2_${uuidv4().slice(0, 8)}`;
  const orderScenD2: Order = {
    id: orderIdScenD2,
    orderNumber: 'ORD-SCEN-D2',
    status: OrderStatus.PENDING,
    paymentStatus: PaymentStatus.PENDING,
    fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
    customer: { email: 'scen_d2@example.com', name: 'Scenario D2' },
    items: [{ id: 'i_d2', productId: sonyBlack!.productId, variantId: sonyBlack!.id, name: sonyBlack!.name, price: 39900, quantity: 100 }], // 100 units!
    subtotal: 3990000,
    tax: 0,
    shipping: 0,
    total: 3990000,
    currency: 'USD',
    payment: { provider: 'stripe' as any, paymentStatus: 'unpaid', stripePaymentIntentId: 'pi_scen_d2' },
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  await orderRepository.create(orderScenD2);

  // Directly set a released reservation for 100 units
  const resD2Obj = {
    id: uuidv4(),
    orderId: orderIdScenD2,
    userId: 'cust_scen_d2',
    cartFingerprint: 'fp_d2',
    status: InventoryReservationStatus.RELEASED,
    items: [{ productId: sonyBlack!.productId, variantId: sonyBlack!.id, sku: sonyBlack!.sku, name: sonyBlack!.name, quantity: 100, unitPrice: 39900 }],
    expiresAt: new Date(),
    releasedAt: new Date(),
    releaseReason: 'TIMEOUT',
    createdAt: new Date(),
    updatedAt: new Date(),
  };
  (inventoryService as any).fallbackReservations.set(orderIdScenD2, resD2Obj);

  const confirmedD2 = await orderFulfillmentService.handlePaymentSuccess({
    orderId: orderIdScenD2,
    stripePaymentIntentId: 'pi_scen_d2',
  });
  assert(confirmedD2 !== null, 'handlePaymentSuccess handled delayed confirmation');
  assert(confirmedD2?.metadata?.inventoryShortageOnPayment === 'true' || (confirmedD2?.metadata as any)?.inventoryShortageOnPayment === true, 'Order flagged with inventoryShortageOnPayment');

  const sonyBlackAfterD2 = await inventoryService.getVariant(sonyBlack!.id);
  assert(sonyBlackAfterD2!.stockOnHand >= 0, `stockOnHand remained non-negative (${sonyBlackAfterD2?.stockOnHand})`);

  // Test 13: Admin Stock Adjustment & Invariant Enforcement
  console.log('\n--- TEST 13: Admin Stock Adjustment & Invariant Validation ---');
  // 1. Restock 10 units
  const restocked = await inventoryService.adjustStock({
    variantId: sonyBlack!.id,
    quantityChange: 10,
    reason: 'New warehouse shipment received',
  });
  assert(restocked.stockOnHand >= 10, 'stockOnHand increased after restock');

  // 2. Reserve 3 units
  const orderIdAdj = `ord_adj_${uuidv4().slice(0, 8)}`;
  await inventoryService.reserveInventory({
    orderId: orderIdAdj,
    userId: 'cust_adj',
    cartFingerprint: 'fp_adj',
    items: [{ variantId: sonyBlack!.id, productId: sonyBlack!.productId, quantity: 3, price: 39900 }],
  });

  const variantWithRes = await inventoryService.getVariant(sonyBlack!.id);
  assert(variantWithRes!.reservedStock === 3, 'reservedStock is 3');

  // 3. Attempt to reduce stock below reservedStock -> should be rejected!
  let adjRejected = false;
  try {
    // Attempting to reduce stock to below 3 (e.g. subtracting stockOnHand - 1)
    await inventoryService.adjustStock({
      variantId: sonyBlack!.id,
      quantityChange: -(variantWithRes!.stockOnHand - 1),
      reason: 'Illegal reduction below reservedStock',
    });
  } catch (err: any) {
    adjRejected = true;
    assert(err.message.includes('below currently reserved stock'), `Error prevented illegal adjustment: ${err.message}`);
  }
  assert(adjRejected, 'Rejected adjustment that would violate stockOnHand >= reservedStock');

  console.log('\n================================================================');
  console.log(`📊 TEST RESULTS: ${passed} PASSED, ${failed} FAILED`);
  console.log('================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runTestSuite().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});

import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import assert from 'assert';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { orderRepository } from '../repositories/order.repository.js';
import { OrderModel } from '../models/order.schema.js';
import { inventoryRepository } from '../modules/inventory/inventory.repository.js';
import { reservationRepository } from '../modules/reservations/reservation.repository.js';
import { reservationService } from '../modules/reservations/reservation.service.js';
import { inventoryReconciliationService } from '../services/inventory-reconciliation.service.js';
import { stripeService } from '../services/stripe.service.js';
import { ProductModel } from '../models/product.schema.js';
import { ProductVariantModel } from '../models/product-variant.schema.js';
import { InventoryModel } from '../models/inventory.schema.js';
import { InventoryReservationModel } from '../models/inventory-reservation.schema.js';
import { OrderStatus, PaymentStatus, FulfillmentStatus } from '../constants/order-status.js';
import { PaymentProvider } from '../constants/enums.js';

async function runTest() {
  console.log('\n========================================================================');
  console.log('🧪 TESTING INVENTORY RECONCILIATION: EXPIRED-BUT-PAID AUDIT TRACE');
  console.log('========================================================================\n');

  await connectDatabase();

  const testSuffix = uuidv4().slice(0, 8);
  const testCategory = new mongoose.Types.ObjectId();
  const testProductId = `prod_${testSuffix}`;
  const testVariantId = `var_${testSuffix}`;
  const testSku = `TRC-${testSuffix}`;

  // Create Product & Variant
  const product = await ProductModel.create({
    id: testProductId,
    name: `Trace Test Product ${testSuffix}`,
    slug: `trace-test-${testSuffix}`,
    category: testCategory,
    price: 4999,
    status: 'ACTIVE',
  });

  const variant = await ProductVariantModel.create({
    id: testVariantId,
    product: product._id,
    productId: testProductId,
    sku: testSku,
    title: 'Default Variant',
    price: 4999,
    currency: 'USD',
    status: 'ACTIVE',
  });

  // Create Inventory: onHand: 10, reserved: 0
  await InventoryModel.create({
    id: `inv_${testSuffix}`,
    variant: variant._id,
    variantId: testVariantId,
    productId: testProductId,
    sku: testSku,
    quantityOnHand: 10,
    quantityReserved: 0,
    quantityCommitted: 0,
    lowStockThreshold: 2,
    isActive: true,
  });

  console.log('📦 Setup test fixture: 10 units onHand, 0 reserved.');

  // ========================================================================
  // SUB-TEST 1: Order & Reservation Expired -> Late Payment Succeeded -> Full Recovery & Trace
  // ========================================================================
  console.log('\n1️⃣ SUB-TEST 1: Expired reservation with successful Stripe payment');

  const orderId1 = `ord_trc_late_${testSuffix}`;
  const piId1 = `pi_late_paid_${testSuffix}`;

  await orderRepository.create({
    id: orderId1,
    orderNumber: `ORD-TRC-1-${testSuffix}`,
    status: OrderStatus.PENDING,
    paymentStatus: PaymentStatus.PENDING,
    fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
    customer: { email: 'latebuyer@example.com', name: 'Late Buyer' },
    items: [
      {
        id: `item_1_${testSuffix}`,
        productId: testProductId,
        variantId: testVariantId,
        sku: testSku,
        name: 'Default Variant',
        price: 4999,
        quantity: 2,
      },
    ],
    subtotal: 9998,
    tax: 0,
    shipping: 0,
    total: 9998,
    currency: 'USD',
    payment: {
      provider: PaymentProvider.STRIPE,
      paymentStatus: 'unpaid',
      stripePaymentIntentId: piId1,
    },
    createdAt: new Date(Date.now() - 45 * 60 * 1000), // 45 mins ago
    updatedAt: new Date(Date.now() - 45 * 60 * 1000),
  });

  // Create reservation for 2 items
  await reservationService.createReservation({
    orderId: orderId1,
    userId: 'usr_trc_1',
    cartFingerprint: `fp_1_${testSuffix}`,
    items: [
      {
        variantId: testVariantId,
        productId: testProductId,
        sku: testSku,
        quantity: 2,
        price: 4999,
      },
    ],
    paymentIntentId: piId1,
    leaseMinutes: 10,
  });

  // Verify reserved
  let inv1 = await InventoryModel.findOne({ variant: variant._id });
  assert.strictEqual(inv1?.quantityReserved, 2, 'Stock was reserved');
  assert.strictEqual(inv1?.availableQuantity, 8, 'Available stock is 8');

  // Now simulate expiration: reservation expires, stock is released, order marked EXPIRED
  const expireResult = await reservationService.expireReservation(orderId1, 'TIMEOUT_EXPIRED');
  assert.strictEqual(expireResult.success, true, 'Reservation expired successfully');

  await orderRepository.updateStatus(orderId1, OrderStatus.EXPIRED, {
    sessionStatus: 'expired',
    paymentStatus: 'unpaid',
  });

  // Stock is released back
  inv1 = await InventoryModel.findOne({ variant: variant._id });
  assert.strictEqual(inv1?.quantityReserved, 0, 'Reserved stock released back to 0');
  assert.strictEqual(inv1?.availableQuantity, 10, 'Available stock restored to 10');

  const expiredOrder = await orderRepository.findById(orderId1);
  assert.strictEqual(expiredOrder?.status, OrderStatus.EXPIRED, 'Order is currently EXPIRED');

  // Mock Stripe returning "succeeded" for this late payment
  const origGetPI = stripeService.getPaymentIntent;
  const origCancelPI = stripeService.cancelPaymentIntent;
  stripeService.cancelPaymentIntent = async (id: string): Promise<any> => {
    return { id, status: 'canceled' };
  };
  stripeService.getPaymentIntent = async (id: string): Promise<any> => {
    if (id === piId1) {
      return {
        id: piId1,
        status: 'succeeded',
        amount: 9998,
        currency: 'usd',
      };
    }
    return origGetPI.call(stripeService, id);
  };

  // Run reconciliation
  console.log('🔄 Running Inventory & Payment Reconciliation...');
  const report = await inventoryReconciliationService.runInventoryReconciliation(30);

  // Assertions on report
  assert(report.scenarioC_latePaymentHandled >= 1, 'Scenario C handled late payment');
  assert(report.scenarioC_expiredButPaidTraces.length >= 1, 'ExpiredButPaid audit trace created in report');

  const trace1 = report.scenarioC_expiredButPaidTraces.find((t) => t.orderId === orderId1);
  assert(trace1, 'Trace found for orderId1');
  assert.strictEqual(trace1?.actionTaken, 'STOCK_RECOVERED_AND_COMMITTED', 'Action is STOCK_RECOVERED_AND_COMMITTED');
  assert.strictEqual(trace1?.recovered, true, 'Recovered flag is true');
  assert.strictEqual(trace1?.shortage, false, 'Shortage flag is false');
  assert.strictEqual(trace1?.previousOrderStatus, OrderStatus.EXPIRED, 'Previous status was EXPIRED');
  console.log('  ✅ [PASS] Reconciliation report contains ExpiredButPaid trace:', trace1);

  // Assertions on Order in database
  const reconciledOrder = await orderRepository.findById(orderId1);
  assert.strictEqual(reconciledOrder?.status, OrderStatus.PAID, 'Order transitioned to PAID');
  assert(reconciledOrder?.metadata?.reconciliationTrace, 'Order has persistent reconciliationTrace in metadata');
  assert.strictEqual(
    reconciledOrder?.metadata?.reconciliationTrace?.actionTaken,
    'STOCK_RECOVERED_AND_COMMITTED',
    'Order metadata trace specifies STOCK_RECOVERED_AND_COMMITTED'
  );
  console.log('  ✅ [PASS] Order in MongoDB contains persistent reconciliationTrace');

  // Assertions on Reservation in database
  const reconciledReservation = await reservationRepository.findByOrderId(orderId1);
  assert(reconciledReservation?.metadata?.reconciliationTrace, 'Reservation has persistent reconciliationTrace');
  console.log('  ✅ [PASS] Reservation in MongoDB contains persistent reconciliationTrace');

  // Assertions on Inventory stock: onHand is 10, committed is 2, available is 8
  inv1 = await InventoryModel.findOne({ variant: variant._id });
  assert.strictEqual(inv1?.quantityOnHand, 10, 'Physical stock is 10 on hand');
  assert.strictEqual(inv1?.quantityReserved, 0, 'Reserved stock is 0');
  assert.strictEqual(inv1?.quantityCommitted, 2, 'Committed stock is 2');
  assert.strictEqual(inv1?.availableQuantity, 8, 'Available stock is 8 (10 onHand - 2 committed)');
  console.log('  ✅ [PASS] Stock accurately committed after late payment recovery');

  // ========================================================================
  // SUB-TEST 2: Critical Shortage Detection (Stock depleted while expired)
  // ========================================================================
  console.log('\n2️⃣ SUB-TEST 2: Critical inventory shortage detection when stock is depleted');

  const orderId2 = `ord_trc_shortage_${testSuffix}`;
  const piId2 = `pi_shortage_${testSuffix}`;

  await orderRepository.create({
    id: orderId2,
    orderNumber: `ORD-TRC-2-${testSuffix}`,
    status: OrderStatus.EXPIRED,
    paymentStatus: PaymentStatus.PENDING,
    fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
    customer: { email: 'shortagebuyer@example.com', name: 'Shortage Buyer' },
    items: [
      {
        id: `item_2_${testSuffix}`,
        productId: testProductId,
        variantId: testVariantId,
        sku: testSku,
        name: 'Default Variant',
        price: 4999,
        quantity: 8, // wants remaining 8 units
      },
    ],
    subtotal: 39992,
    tax: 0,
    shipping: 0,
    total: 39992,
    currency: 'USD',
    payment: {
      provider: PaymentProvider.STRIPE,
      paymentStatus: 'unpaid',
      stripePaymentIntentId: piId2,
    },
    createdAt: new Date(Date.now() - 45 * 60 * 1000),
    updatedAt: new Date(Date.now() - 45 * 60 * 1000),
  });

  // Create expired reservation
  await reservationRepository.createReservation({
    id: `res_shortage_${testSuffix}`,
    reservationId: `res_shortage_${testSuffix}`,
    orderId: orderId2,
    userId: 'usr_trc_2',
    cartFingerprint: `fp_2_${testSuffix}`,
    paymentIntentId: piId2,
    status: 'EXPIRED' as any,
    items: [
      {
        variantId: testVariantId,
        productId: testProductId,
        sku: testSku,
        name: 'Default Variant',
        quantity: 8,
        unitPrice: 4999,
      },
    ],
    expiresAt: new Date(Date.now() - 30 * 60 * 1000),
    createdAt: new Date(Date.now() - 45 * 60 * 1000),
    updatedAt: new Date(Date.now() - 30 * 60 * 1000),
  });

  // Deplete inventory to 0 by other orders/adjustments
  await InventoryModel.updateOne(
    { variant: variant._id },
    { $set: { quantityOnHand: 0, quantityReserved: 0, quantityCommitted: 2 } }
  );

  // Mock Stripe returning succeeded for piId2
  stripeService.getPaymentIntent = async (id: string): Promise<any> => {
    if (id === piId2) {
      return {
        id: piId2,
        status: 'succeeded',
        amount: 39992,
        currency: 'usd',
      };
    }
    return origGetPI.call(stripeService, id);
  };

  console.log('🔄 Running reconciliation on depleted stock order...');
  const report2 = await inventoryReconciliationService.runInventoryReconciliation(30);

  const trace2 = report2.scenarioC_expiredButPaidTraces.find((t) => t.orderId === orderId2);
  assert(trace2, 'Trace found for shortage order');
  assert.strictEqual(trace2?.shortage, true, 'Shortage flag is TRUE');
  assert.strictEqual(
    trace2?.actionTaken,
    'CRITICAL_SHORTAGE_REFUND_REQUIRED',
    'Action is CRITICAL_SHORTAGE_REFUND_REQUIRED'
  );
  console.log('  ✅ [PASS] Shortage detected and flagged for refund:', trace2);

  // Verify order metadata has shortage trace
  const shortageOrder = await orderRepository.findById(orderId2);
  assert.strictEqual(
    shortageOrder?.metadata?.reconciliationTrace?.actionTaken,
    'CRITICAL_SHORTAGE_REFUND_REQUIRED',
    'Order metadata records CRITICAL_SHORTAGE_REFUND_REQUIRED'
  );
  console.log('  ✅ [PASS] Shortage trace successfully saved in order metadata');

  // Restore mock
  stripeService.getPaymentIntent = origGetPI;
  stripeService.cancelPaymentIntent = origCancelPI;

  // Cleanup fixture
  await ProductModel.deleteOne({ _id: product._id });
  await ProductVariantModel.deleteOne({ _id: variant._id });
  await InventoryModel.deleteOne({ variant: variant._id });
  await InventoryReservationModel.deleteMany({ orderId: { $in: [orderId1, orderId2] } });
  await OrderModel.deleteMany({ id: { $in: [orderId1, orderId2] } });

  console.log('\n========================================================================');
  console.log('🎉 ALL EXPIRED-BUT-PAID RECONCILIATION TRACE TESTS PASSED 100%!');
  console.log('========================================================================\n');

  await disconnectDatabase();
}

runTest().catch(async (err) => {
  console.error('Fatal test error:', err);
  try {
    await disconnectDatabase();
  } catch {}
  process.exit(1);
});

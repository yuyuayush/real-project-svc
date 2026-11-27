import assert from 'assert';
import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import {
  QUEUE_NAMES,
  REFUND_JOB_OPTIONS,
  REFUND_JOB_NAMES,
  getRefundQueue,
  closeRefundQueue,
  refundProducer,
  RefundJobType,
  getRefundQueueHealth,
  initRefundQueueEvents,
  closeRefundQueueEvents,
} from '../infrastructure/queue/index.js';
import { OrderModel } from '../models/order.schema.js';
import { orderRepository } from '../repositories/order.repository.js';
import { inventoryRepository } from '../modules/inventory/inventory.repository.js';
import { reservationRepository } from '../modules/reservations/reservation.repository.js';
import { inventoryReconciliationService } from '../services/inventory-reconciliation.service.js';
import { stripeService } from '../services/stripe.service.js';
import { ProductModel } from '../models/product.schema.js';
import { ProductVariantModel } from '../models/product-variant.schema.js';
import { InventoryModel } from '../models/inventory.schema.js';
import { InventoryReservationModel } from '../models/inventory-reservation.schema.js';
import {
  OrderStatus,
  PaymentStatus,
  FulfillmentStatus,
  PaymentProvider,
  ORDER_STATUS_TRANSITIONS,
  PAYMENT_STATUS_TRANSITIONS,
} from '../constants/index.js';

async function runPhase5Tests() {
  console.log('\n========================================================================');
  console.log('🧪 TESTING PHASE 5.1: ASYNCHRONOUS REFUND QUEUE ARCHITECTURE');
  console.log('========================================================================\n');

  await connectDatabase();

  // ========================================================================
  // TEST 1: Refund Queue Configuration & Identity
  // ========================================================================
  console.log('1️⃣ TEST 1: Refund Queue Configuration & Identity');
  assert.strictEqual(QUEUE_NAMES.REFUND, 'payment-refund', 'Queue name is payment-refund');
  assert.strictEqual(REFUND_JOB_OPTIONS.attempts, 5, 'Configured with 5 retry attempts');
  assert.strictEqual(REFUND_JOB_OPTIONS.backoff.type, 'exponential', 'Backoff type is exponential');
  assert.strictEqual(REFUND_JOB_OPTIONS.backoff.delay, 3000, 'Backoff initial delay is 3000ms');
  assert.strictEqual(REFUND_JOB_OPTIONS.removeOnFail, false, 'Failed jobs kept permanently for financial audit');
  assert.strictEqual(REFUND_JOB_NAMES.LATE_PAYMENT_REFUND, 'refund:late-payment-shortage');
  console.log('  ✅ [PASS] Queue naming, retry policies, and retention options match enterprise specification');

  // ========================================================================
  // TEST 2: Queue Initialization & Singleton Access
  // ========================================================================
  console.log('\n2️⃣ TEST 2: Queue Initialization & Singleton Access');
  const queue1 = getRefundQueue();
  const queue2 = getRefundQueue();
  assert.strictEqual(queue1, queue2, 'getRefundQueue returns singleton instance');
  assert.strictEqual(queue1.name, 'payment-refund', 'Queue name matches');
  console.log('  ✅ [PASS] Refund queue singleton initialized with dedicated Redis connection');

  // ========================================================================
  // TEST 3: Domain Enums & State Transition Validation
  // ========================================================================
  console.log('\n3️⃣ TEST 3: Domain Enums & State Transition Validation');
  assert.strictEqual(OrderStatus.REFUND_PENDING, 'REFUND_PENDING', 'OrderStatus.REFUND_PENDING exists');
  assert.strictEqual(PaymentStatus.REFUND_PENDING, 'REFUND_PENDING', 'PaymentStatus.REFUND_PENDING exists');

  // Verify permissible transitions
  const expiredTransitions = ORDER_STATUS_TRANSITIONS[OrderStatus.EXPIRED];
  assert(
    expiredTransitions.includes(OrderStatus.REFUND_PENDING),
    'EXPIRED order can transition to REFUND_PENDING'
  );

  const pendingRefundTransitions = ORDER_STATUS_TRANSITIONS[OrderStatus.REFUND_PENDING];
  assert(
    pendingRefundTransitions.includes(OrderStatus.REFUNDED),
    'REFUND_PENDING can transition to REFUNDED'
  );
  assert(
    !pendingRefundTransitions.includes(OrderStatus.PROCESSING),
    'REFUND_PENDING CANNOT transition to PROCESSING (strictly prevented)'
  );

  const paymentPendingTransitions = PAYMENT_STATUS_TRANSITIONS[PaymentStatus.REFUND_PENDING];
  assert(
    paymentPendingTransitions.includes(PaymentStatus.REFUNDED),
    'PaymentStatus.REFUND_PENDING can transition to REFUNDED'
  );
  console.log('  ✅ [PASS] REFUND_PENDING domain states and finite state machine transition rules verified');

  // ========================================================================
  // TEST 4: RefundProducer & Deterministic Job IDs
  // ========================================================================
  console.log('\n4️⃣ TEST 4: RefundProducer & Deterministic Job ID Generation');
  const mockOrderId = `ord_test_${uuidv4().slice(0, 8)}`;
  const mockPiId = `pi_test_${uuidv4().slice(0, 8)}`;

  // Mock queue.add and queue.getJob to test deterministic job creation
  const mockQueue = getRefundQueue();
  const originalAdd = mockQueue.add.bind(mockQueue);
  const originalGetJob = mockQueue.getJob.bind(mockQueue);

  let capturedJobName = '';
  let capturedJobData: any = null;
  let capturedJobOpts: any = null;
  const inMemoryJobs = new Map<string, any>();

  mockQueue.add = async (name: string, data: any, opts: any): Promise<any> => {
    capturedJobName = name;
    capturedJobData = data;
    capturedJobOpts = opts;
    inMemoryJobs.set(opts.jobId, { id: opts.jobId, data, opts, getState: async () => 'waiting' });
    return { id: opts.jobId };
  };

  mockQueue.getJob = async (jobId: string): Promise<any> => {
    return inMemoryJobs.get(jobId) || null;
  };

  const dummyOrder: any = {
    id: mockOrderId,
    orderNumber: 'ORD-TEST-442',
    total: 8999,
    currency: 'USD',
    customer: { email: 'testbuyer@example.com' },
    payment: { stripeChargeId: 'ch_test_123' },
  };

  // First enqueue call
  const enqueueResult1 = await refundProducer.enqueueLatePaymentRefund({
    order: dummyOrder,
    paymentIntentId: mockPiId,
    reason: 'Shortage test',
    correlationId: 'test_corr_001',
  });

  const expectedDeterministicJobId = `refund_late_${mockOrderId}_${mockPiId}`;
  assert.strictEqual(enqueueResult1.jobId, expectedDeterministicJobId, 'Job ID is deterministic');
  assert.strictEqual(enqueueResult1.enqueued, true, 'First attempt enqueued successfully');
  assert.strictEqual(capturedJobName, REFUND_JOB_NAMES.LATE_PAYMENT_REFUND);
  assert.strictEqual(capturedJobData.jobType, RefundJobType.LATE_PAYMENT_EXPIRED_ORDER);
  assert.strictEqual(capturedJobData.orderId, mockOrderId);
  assert.strictEqual(capturedJobData.paymentIntentId, mockPiId);
  assert.strictEqual(capturedJobData.amount, 8999);
  assert.strictEqual(capturedJobOpts.jobId, expectedDeterministicJobId);

  // Second enqueue call with IDENTICAL parameters (e.g. repeated reconciliation sweep)
  const enqueueResult2 = await refundProducer.enqueueLatePaymentRefund({
    order: dummyOrder,
    paymentIntentId: mockPiId,
    reason: 'Shortage test duplicate',
  });

  assert.strictEqual(enqueueResult2.jobId, expectedDeterministicJobId, 'Job ID matches');
  assert.strictEqual(enqueueResult2.enqueued, false, 'Duplicate job NOT enqueued again');
  assert.strictEqual(enqueueResult2.alreadyQueued, true, 'Flagged as already queued');
  console.log('  ✅ [PASS] Deterministic job ID prevents duplicate refund jobs across repeated calls');

  // Restore mock
  mockQueue.add = originalAdd;
  mockQueue.getJob = originalGetJob;

  // ========================================================================
  // TEST 5: Reconciliation Scenario C Integration (Shortage -> REFUND_PENDING)
  // ========================================================================
  console.log('\n5️⃣ TEST 5: Reconciliation Scenario C Integration (Shortage -> REFUND_PENDING)');

  const testSuffix = uuidv4().slice(0, 8);
  const testCategory = new mongoose.Types.ObjectId();
  const testProductId = `prod_rf_${testSuffix}`;
  const testVariantId = `var_rf_${testSuffix}`;
  const testSku = `RF-${testSuffix}`;
  const orderId = `ord_rf_${testSuffix}`;
  const piId = `pi_rf_${testSuffix}`;

  // Create Product & Variant
  const product = await ProductModel.create({
    id: testProductId,
    name: `Refund Test Product ${testSuffix}`,
    slug: `refund-test-${testSuffix}`,
    category: testCategory,
    price: 5000,
    status: 'ACTIVE',
  });

  const variant = await ProductVariantModel.create({
    id: testVariantId,
    product: product._id,
    productId: testProductId,
    sku: testSku,
    title: 'Default Variant',
    price: 5000,
    currency: 'USD',
    status: 'ACTIVE',
  });

  // Create Inventory with 0 quantity (physical stock depleted)
  await InventoryModel.create({
    id: `inv_rf_${testSuffix}`,
    variant: variant._id,
    variantId: testVariantId,
    productId: testProductId,
    sku: testSku,
    quantityOnHand: 0, // Depleted!
    quantityReserved: 0,
    quantityCommitted: 0,
    lowStockThreshold: 2,
    isActive: true,
  });

  // Create EXPIRED order
  await orderRepository.create({
    id: orderId,
    orderNumber: `ORD-RF-${testSuffix}`,
    status: OrderStatus.EXPIRED,
    paymentStatus: PaymentStatus.PENDING,
    fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
    customer: { email: 'refund_target@example.com', name: 'Refund Target' },
    items: [
      {
        id: `item_rf_${testSuffix}`,
        productId: testProductId,
        variantId: testVariantId,
        sku: testSku,
        name: 'Default Variant',
        price: 5000,
        quantity: 2,
      },
    ],
    subtotal: 10000,
    tax: 0,
    shipping: 0,
    total: 10000,
    currency: 'USD',
    payment: {
      provider: PaymentProvider.STRIPE,
      paymentStatus: 'unpaid',
      stripePaymentIntentId: piId,
    },
    createdAt: new Date(Date.now() - 40 * 60 * 1000),
    updatedAt: new Date(Date.now() - 40 * 60 * 1000),
  });

  // Create EXPIRED reservation
  await reservationRepository.createReservation({
    id: `res_rf_${testSuffix}`,
    reservationId: `res_rf_${testSuffix}`,
    orderId,
    userId: 'usr_rf_test',
    cartFingerprint: `fp_rf_${testSuffix}`,
    paymentIntentId: piId,
    status: 'EXPIRED' as any,
    items: [
      {
        variantId: testVariantId,
        productId: testProductId,
        sku: testSku,
        name: 'Default Variant',
        quantity: 2,
        unitPrice: 5000,
      },
    ],
    expiresAt: new Date(Date.now() - 30 * 60 * 1000),
    createdAt: new Date(Date.now() - 40 * 60 * 1000),
    updatedAt: new Date(Date.now() - 30 * 60 * 1000),
  });

  // Mock Stripe getPaymentIntent returning succeeded
  const origGetPI = stripeService.getPaymentIntent;
  let stripeRefundApiCalled = false;
  const origCreateRefund = (stripeService as any).createRefund;
  if ((stripeService as any).createRefund) {
    (stripeService as any).createRefund = async () => {
      stripeRefundApiCalled = true;
      throw new Error('DIRECT STRIPE REFUND CALL FORBIDDEN IN RECONCILIATION');
    };
  }

  stripeService.getPaymentIntent = async (id: string): Promise<any> => {
    if (id === piId) {
      return {
        id: piId,
        status: 'succeeded',
        amount: 10000,
        currency: 'usd',
      };
    }
    return origGetPI.call(stripeService, id);
  };

  // Mock refundProducer.enqueueLatePaymentRefund to spy on call
  let capturedProducerParams: any = null;
  const origEnqueue = refundProducer.enqueueLatePaymentRefund.bind(refundProducer);
  refundProducer.enqueueLatePaymentRefund = async (params: any) => {
    capturedProducerParams = params;
    return { jobId: `refund_late_${params.order.id}_${params.paymentIntentId}`, enqueued: true };
  };

  console.log('🔄 Executing reconciliation cycle on depleted expired order...');
  const report = await inventoryReconciliationService.runInventoryReconciliation(30);

  // Assertions
  assert.strictEqual(stripeRefundApiCalled, false, 'Never called Stripe refund API directly');
  assert(capturedProducerParams !== null, 'refundProducer.enqueueLatePaymentRefund was called');
  assert.strictEqual(capturedProducerParams.order.id, orderId);
  assert.strictEqual(capturedProducerParams.paymentIntentId, piId);

  const updatedOrder = await orderRepository.findById(orderId);
  assert(updatedOrder !== null, 'Order found in DB');
  assert.strictEqual(
    updatedOrder?.status,
    OrderStatus.REFUND_PENDING,
    'Order status updated to REFUND_PENDING (NOT PROCESSING and NOT REFUNDED)'
  );
  assert.strictEqual(
    updatedOrder?.paymentStatus,
    PaymentStatus.REFUND_PENDING,
    'PaymentStatus updated to REFUND_PENDING (NOT REFUNDED)'
  );
  assert.strictEqual(
    updatedOrder?.metadata?.inventoryShortageOnPayment,
    'true',
    'Metadata flags inventory shortage'
  );
  assert.strictEqual(
    updatedOrder?.metadata?.refundPending,
    true,
    'Metadata flags refundPending'
  );
  assert.strictEqual(
    updatedOrder?.metadata?.refundJobId,
    `refund_late_${orderId}_${piId}`,
    'Metadata records deterministic refundJobId'
  );

  const trace = report.scenarioC_expiredButPaidTraces.find((t) => t.orderId === orderId);
  assert(trace !== null, 'Scenario C audit trace generated');
  assert.strictEqual(trace?.shortage, true, 'Trace records shortage: true');
  assert.strictEqual(trace?.recovered, false, 'Trace records recovered: false');
  assert.strictEqual(trace?.stockAllocated, false, 'Trace records stockAllocated: false');
  assert.strictEqual(
    trace?.actionTaken,
    'CRITICAL_SHORTAGE_REFUND_REQUIRED',
    'Trace actionTaken is CRITICAL_SHORTAGE_REFUND_REQUIRED'
  );
  console.log('  ✅ [PASS] Scenario C accurately enqueued refund job and updated lifecycle to REFUND_PENDING');

  // ========================================================================
  // TEST 6: Repeated Reconciliation Runs Idempotency
  // ========================================================================
  console.log('\n6️⃣ TEST 6: Repeated Reconciliation Runs Idempotency');
  capturedProducerParams = null; // reset spy

  // Second run: order is already in REFUND_PENDING
  const reportSecondRun = await inventoryReconciliationService.runInventoryReconciliation(30);
  assert.strictEqual(
    capturedProducerParams,
    null,
    'Skipped duplicate enqueue because order is already in REFUND_PENDING'
  );
  console.log('  ✅ [PASS] Repeated reconciliation cycle skips duplicate processing for REFUND_PENDING orders');

  // Restore mocks
  stripeService.getPaymentIntent = origGetPI;
  if (origCreateRefund) (stripeService as any).createRefund = origCreateRefund;
  refundProducer.enqueueLatePaymentRefund = origEnqueue;

  // Cleanup test fixtures
  await ProductModel.deleteOne({ _id: product._id });
  await ProductVariantModel.deleteOne({ _id: variant._id });
  await InventoryModel.deleteOne({ id: `inv_rf_${testSuffix}` });
  await InventoryReservationModel.deleteOne({ orderId });
  await OrderModel.deleteOne({ id: orderId });

  // ========================================================================
  // TEST 7: Queue Events and Health Monitoring
  // ========================================================================
  console.log('\n7️⃣ TEST 7: Queue Events and Health Monitoring');
  const events = initRefundQueueEvents();
  assert(events !== null, 'initRefundQueueEvents returns QueueEvents instance');

  const health = await getRefundQueueHealth();
  assert.strictEqual(health.queueName, 'payment-refund', 'Health reports payment-refund');
  assert(typeof health.isPaused === 'boolean', 'isPaused is boolean');
  assert(typeof health.waiting === 'number', 'waiting count is number');

  await closeRefundQueueEvents();
  await closeRefundQueue();
  console.log('  ✅ [PASS] Refund QueueEvents and health statistics monitored and closed cleanly');

  await disconnectDatabase();

  console.log('\n========================================================================');
  console.log('🎉 ALL PHASE 5.1 REFUND QUEUE ARCHITECTURE TESTS PASSED 100%!');
  console.log('========================================================================\n');
}

runPhase5Tests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});

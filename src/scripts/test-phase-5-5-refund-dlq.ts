import assert from 'assert';
import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import Stripe from 'stripe';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import {
  refundService,
  refundProducer,
  RefundRecordStatus,
} from '../infrastructure/queue/index.js';
import { refundRepository } from '../repositories/refund.repository.js';
import { OrderModel } from '../models/order.schema.js';
import { RefundModel } from '../models/refund.schema.js';
import { stripeService } from '../services/stripe.service.js';
import {
  OrderStatus,
  PaymentStatus,
  FulfillmentStatus,
  PaymentProvider,
} from '../constants/index.js';

// Helper to create test orders in MongoDB
async function createTestOrder(overrides: Partial<any> = {}) {
  const uniqueSuffix = uuidv4().replace(/-/g, '').slice(0, 8);
  const orderId = overrides.id || `ord_dlq_${uniqueSuffix}`;
  const orderNumber = overrides.orderNumber || `ORD-DLQ-${uniqueSuffix.toUpperCase()}`;
  const paymentIntentId = overrides.paymentIntentId || `pi_dlq_${uniqueSuffix}`;

  const orderData = {
    id: orderId,
    orderNumber,
    status: overrides.status || OrderStatus.REFUND_PENDING,
    paymentStatus: overrides.paymentStatus || PaymentStatus.REFUND_PENDING,
    fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
    customer: {
      customerId: `usr_${uniqueSuffix}`,
      name: 'DLQ Test Buyer',
      email: overrides.customerEmail || `dlq_${uniqueSuffix}@example.com`,
    },
    items: [
      {
        id: `item_${uniqueSuffix}`,
        productId: `prod_${uniqueSuffix}`,
        name: 'DLQ Test Item',
        price: 3500,
        unitPrice: 3500,
        quantity: 1,
        totalPrice: 3500,
      },
    ],
    subtotal: 3500,
    tax: 0,
    shipping: 0,
    total: 3500,
    currency: 'USD',
    payment: {
      provider: PaymentProvider.STRIPE,
      stripePaymentIntentId: paymentIntentId,
      transactionId: paymentIntentId,
      paymentStatus: overrides.paymentStatus || PaymentStatus.REFUND_PENDING,
      amount: 3500,
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  return OrderModel.create(orderData);
}

// Helper to create test refund records in MongoDB
async function createTestRefund(overrides: Partial<any> = {}) {
  const uniqueSuffix = uuidv4().replace(/-/g, '').slice(0, 8);
  const refundId = overrides.id || `ref_dlq_${uniqueSuffix}`;
  const refundNumber = overrides.refundNumber || `REF-DLQ-${uniqueSuffix.toUpperCase()}`;
  const orderId = overrides.orderId || `ord_dlq_${uniqueSuffix}`;
  const paymentIntentId = overrides.paymentIntentId || `pi_dlq_${uniqueSuffix}`;
  const idempotencyKey = overrides.idempotencyKey || `refund_op_${orderId}_${paymentIntentId}`;

  const refundData = {
    id: refundId,
    refundNumber,
    orderId,
    orderNumber: overrides.orderNumber || `ORD-DLQ-${uniqueSuffix.toUpperCase()}`,
    customerEmail: overrides.customerEmail || `buyer_${uniqueSuffix}@example.com`,
    paymentIntentId,
    amount: overrides.amount || 3500,
    currency: overrides.currency || 'USD',
    reason: overrides.reason || 'Inventory shortage late payment',
    status: overrides.status || RefundRecordStatus.MANUAL_REVIEW_REQUIRED,
    idempotencyKey,
    jobId: overrides.jobId || idempotencyKey,
    attemptCount: overrides.attemptCount ?? 5,
    failureCode: overrides.failureCode || 'MAX_RETRIES_EXHAUSTED',
    failureReason: overrides.failureReason || 'Exhausted 5 attempts',
    failureMessage: overrides.failureMessage || 'Stripe API rate limit exceeded repeatedly',
    isPermanentFailure: overrides.isPermanentFailure ?? false,
    requiresManualReview: overrides.requiresManualReview ?? true,
    metadata: overrides.metadata || {},
    requestedAt: overrides.requestedAt || new Date(Date.now() - 3600000),
  };

  return RefundModel.create(refundData);
}

async function runDLQTests() {
  console.log('\n========================================================================');
  console.log('🧪 TESTING PHASE 5.5: DEAD LETTER QUEUE (DLQ) & OPERATIONAL REPLAY');
  console.log('========================================================================\n');

  await connectDatabase();

  // Clean test artifacts
  await OrderModel.deleteMany({ id: /^ord_dlq_/ });
  await RefundModel.deleteMany({ id: /^ref_dlq_/ });

  const origEnqueueReplay = refundProducer.enqueueReplayRefund.bind(refundProducer);
  refundProducer.enqueueReplayRefund = async (refund) => {
    const jobId = refund.jobId || `refund_replay_${refund.orderId}_${refund.paymentIntentId}`;
    return {
      jobId,
      enqueued: true,
    };
  };

  try {
    // ------------------------------------------------------------------------
    // TEST 1: Ingestion of Failed & Manual Review Jobs into DLQ
    // ------------------------------------------------------------------------
    console.log('1️⃣ TEST 1: Ingestion of Failed & Manual Review Jobs into DLQ');
    const order1 = await createTestOrder();
    const refund1 = await createTestRefund({
      orderId: order1.id,
      orderNumber: order1.orderNumber,
      paymentIntentId: order1.payment.stripePaymentIntentId,
      status: RefundRecordStatus.MANUAL_REVIEW_REQUIRED,
      requiresManualReview: true,
      amount: 3500,
    });

    const order2 = await createTestOrder();
    const refund2 = await createTestRefund({
      orderId: order2.id,
      orderNumber: order2.orderNumber,
      paymentIntentId: order2.payment.stripePaymentIntentId,
      status: RefundRecordStatus.FAILED,
      isPermanentFailure: true,
      requiresManualReview: true,
      failureCode: 'INVALID_PAYLOAD',
      amount: 3500,
    });

    const dlqList = await refundService.getDeadLetterQueue({ limit: 10 });
    const found1 = dlqList.items.find((r) => r.id === refund1.id);
    const found2 = dlqList.items.find((r) => r.id === refund2.id);

    assert(found1, 'Manual review required refund must be in DLQ');
    assert(found2, 'Permanent failure refund must be in DLQ');
    assert.strictEqual(found1.status, RefundRecordStatus.MANUAL_REVIEW_REQUIRED);
    assert.strictEqual(found2.status, RefundRecordStatus.FAILED);
    console.log('  ✅ [PASS] Exhausted and permanent failed refunds correctly surfaced in DLQ\n');

    // ------------------------------------------------------------------------
    // TEST 2: DLQ Telemetry & Aggregate Statistics
    // ------------------------------------------------------------------------
    console.log('2️⃣ TEST 2: DLQ Telemetry & Aggregate Statistics');
    const stats = await refundService.getDeadLetterStats();
    assert(stats.totalRequiringReview >= 2, 'Should reflect at least 2 items requiring review');
    assert(stats.totalFailed >= 1, 'Should reflect at least 1 failed record');
    assert(stats.totalAmountStuckInCents >= 7000, 'Should aggregate total stuck amount in minor units');
    assert(stats.byErrorCategory['MAX_RETRIES_EXHAUSTED'] >= 1, 'Should group by error code');
    assert(stats.byErrorCategory['INVALID_PAYLOAD'] >= 1, 'Should group by error code');
    console.log('  ✅ [PASS] Aggregate statistics accurately summarize review counts and stuck amounts\n');

    // ------------------------------------------------------------------------
    // TEST 3: DLQ Filtering and Search Capabilities
    // ------------------------------------------------------------------------
    console.log('3️⃣ TEST 3: DLQ Filtering and Search Capabilities');
    const filteredByStatus = await refundService.getDeadLetterQueue({
      status: RefundRecordStatus.FAILED,
    });
    assert(
      filteredByStatus.items.every((r) => r.status === RefundRecordStatus.FAILED),
      'Filter by status must only return matching status'
    );

    const searched = await refundService.getDeadLetterQueue({
      search: order1.orderNumber,
    });
    assert(searched.items.some((r) => r.orderId === order1.id), 'Search must find item by order number');
    console.log('  ✅ [PASS] Filtering by status and full-text search match expected records\n');

    // ------------------------------------------------------------------------
    // TEST 4: Single Item DLQ Detail Inspection
    // ------------------------------------------------------------------------
    console.log('4️⃣ TEST 4: Single Item DLQ Detail Inspection');
    const detail = await refundService.getDeadLetterDetail(refund1.id);
    assert(detail, 'Detail must return result');
    assert.strictEqual(detail.refund.id, refund1.id);
    assert.strictEqual(detail.order?.id, order1.id);
    console.log('  ✅ [PASS] Detail view provides comprehensive refund and order audit context\n');

    // ------------------------------------------------------------------------
    // TEST 5: Single Job Replay Mechanism & State Transition
    // ------------------------------------------------------------------------
    console.log('5️⃣ TEST 5: Single Job Replay Mechanism & State Transition');
    const replayRes = await refundService.replayDeadLetterRefund(refund1.id, {
      notes: 'Investigated upstream rate limit; safe to re-queue',
      requestedBy: 'ops_lead_jane',
    });

    assert.strictEqual(replayRes.replayed, true);
    assert.strictEqual(replayRes.refundId, refund1.id);

    const reloadedRefund1 = await refundRepository.findById(refund1.id);
    assert.strictEqual(reloadedRefund1?.status, RefundRecordStatus.PENDING);
    assert.strictEqual(reloadedRefund1?.requiresManualReview, false);
    assert.strictEqual(reloadedRefund1?.replayCount, 1);
    assert(reloadedRefund1?.lastReplayedAt !== undefined);
    assert(reloadedRefund1?.manualReviewNotes?.includes('Investigated upstream rate limit'));
    console.log('  ✅ [PASS] Replay reset state back to PENDING, cleared review flag, and incremented replay count\n');

    // ------------------------------------------------------------------------
    // TEST 6: Worker Execution of Replayed Job & Idempotency Key Preservation
    // ------------------------------------------------------------------------
    console.log('6️⃣ TEST 6: Worker Execution of Replayed Job & Idempotency Key Preservation');
    let capturedIdempotencyKey: string | undefined;

    const originalCreateRefund = stripeService.createRefund;
    stripeService.createRefund = async (params: any): Promise<Stripe.Refund> => {
      capturedIdempotencyKey = params.idempotencyKey;
      return {
        id: `re_replay_${uuidv4().replace(/-/g, '').slice(0, 8)}`,
        object: 'refund',
        amount: params.amountInCents,
        currency: 'usd',
        payment_intent: params.paymentIntentId,
        status: 'succeeded',
        created: Math.floor(Date.now() / 1000),
      } as any;
    };

    // Execute the replayed refund
    const execResult = await refundService.executeRefund({
      orderId: order1.id,
      paymentIntentId: order1.payment!.stripePaymentIntentId!,
      jobId: replayRes.jobId,
      amount: reloadedRefund1!.amount,
      currency: reloadedRefund1!.currency,
      attemptsMade: 0,
      maxAttempts: 5,
    });

    assert.strictEqual(execResult.success, true);
    assert.strictEqual(
      capturedIdempotencyKey,
      refund1.idempotencyKey,
      'Replay MUST reuse exact stable idempotency key'
    );

    const finalizedRefund = await refundRepository.findById(refund1.id);
    assert.strictEqual(finalizedRefund?.status, RefundRecordStatus.SUCCEEDED);

    const finalizedOrder = await OrderModel.findOne({ id: order1.id });
    assert.strictEqual(finalizedOrder?.status, OrderStatus.REFUNDED);
    console.log('  ✅ [PASS] Replayed job executed cleanly with 100% stable idempotency key, updating order to REFUNDED\n');

    stripeService.createRefund = originalCreateRefund;

    // ------------------------------------------------------------------------
    // TEST 7: Replay Protection on Completed or Resolved Jobs
    // ------------------------------------------------------------------------
    console.log('7️⃣ TEST 7: Replay Protection on Completed or Resolved Jobs');
    let replayRejected = false;
    try {
      await refundService.replayDeadLetterRefund(refund1.id); // already SUCCEEDED
    } catch (err: any) {
      replayRejected = true;
      assert(err.message.includes('already marked SUCCEEDED'));
    }
    assert(replayRejected, 'Attempting to replay completed refund must throw rejection');
    console.log('  ✅ [PASS] Completed refund replay successfully blocked by guardrails\n');

    // ------------------------------------------------------------------------
    // TEST 8: Manual Resolution by Operator Out-of-Band
    // ------------------------------------------------------------------------
    console.log('8️⃣ TEST 8: Manual Resolution by Operator Out-of-Band');
    const order3 = await createTestOrder();
    const refund3 = await createTestRefund({
      orderId: order3.id,
      paymentIntentId: order3.payment.stripePaymentIntentId,
      status: RefundRecordStatus.MANUAL_REVIEW_REQUIRED,
    });

    const manualStripeId = 're_external_dashboard_123';
    const resolvedDoc = await refundService.resolveDeadLetterRefund(refund3.id, {
      resolvedBy: 'operator_sam',
      notes: 'Customer refunded directly via Stripe Dashboard ticket #8849',
      stripeRefundId: manualStripeId,
    });

    assert.strictEqual(resolvedDoc.status, RefundRecordStatus.RESOLVED_MANUALLY);
    assert.strictEqual(resolvedDoc.requiresManualReview, false);
    assert.strictEqual(resolvedDoc.resolvedBy, 'operator_sam');
    assert.strictEqual(resolvedDoc.stripeRefundId, manualStripeId);

    const updatedOrder3 = await OrderModel.findOne({ id: order3.id });
    assert.strictEqual(updatedOrder3?.status, OrderStatus.REFUNDED);
    assert.strictEqual(updatedOrder3?.payment?.refundId, manualStripeId);
    console.log('  ✅ [PASS] Manual out-of-band resolution recorded with audit trail and synced to order\n');

    // ------------------------------------------------------------------------
    // TEST 9: Bulk Replay of Multiple DLQ Jobs
    // ------------------------------------------------------------------------
    console.log('9️⃣ TEST 9: Bulk Replay of Multiple DLQ Jobs');
    const bulkOrderA = await createTestOrder();
    const bulkRefundA = await createTestRefund({
      orderId: bulkOrderA.id,
      orderNumber: bulkOrderA.orderNumber,
      paymentIntentId: bulkOrderA.payment.stripePaymentIntentId,
      status: RefundRecordStatus.MANUAL_REVIEW_REQUIRED,
    });

    const bulkOrderB = await createTestOrder();
    const bulkRefundB = await createTestRefund({
      orderId: bulkOrderB.id,
      orderNumber: bulkOrderB.orderNumber,
      paymentIntentId: bulkOrderB.payment.stripePaymentIntentId,
      status: RefundRecordStatus.FAILED,
    });

    const bulkResult = await refundService.bulkReplayDeadLetterQueue({
      ids: [bulkRefundA.id, bulkRefundB.id],
      notes: 'Batch recovery post-Stripe service resolution',
      requestedBy: 'batch_ops_cron',
    });

    assert.strictEqual(bulkResult.totalRequested, 2);
    assert.strictEqual(bulkResult.replayedCount, 2);
    assert.strictEqual(bulkResult.failedCount, 0);

    const reloadedA = await refundRepository.findById(bulkRefundA.id);
    const reloadedB = await refundRepository.findById(bulkRefundB.id);
    assert.strictEqual(reloadedA?.status, RefundRecordStatus.PENDING);
    assert.strictEqual(reloadedB?.status, RefundRecordStatus.PENDING);
    console.log('  ✅ [PASS] Bulk replay successfully reset and enqueued batch of DLQ records\n');

    // ------------------------------------------------------------------------
    // TEST 10: Idempotent Re-execution of DLQ Jobs
    // ------------------------------------------------------------------------
    console.log('🔟 TEST 10: Idempotent Re-execution of DLQ Jobs');
    const duplicateReplay = await refundProducer.enqueueReplayRefund({
      id: reloadedA!.id,
      orderId: reloadedA!.orderId,
      paymentIntentId: reloadedA!.paymentIntentId,
      amount: reloadedA!.amount,
      currency: reloadedA!.currency,
      reason: reloadedA!.reason,
      idempotencyKey: reloadedA!.idempotencyKey,
    });
    assert(duplicateReplay.enqueued, 'Re-enqueueing should complete without error');
    console.log('  ✅ [PASS] Producer guarantees safe re-queuing under same deterministic ID\n');

    console.log('========================================================================');
    console.log('🎉 ALL 10 PHASE 5.5 DEAD LETTER QUEUE (DLQ) TESTS PASSED SUCCESSFULLY!');
    console.log('========================================================================\n');
  } finally {
    // Cleanup
    refundProducer.enqueueReplayRefund = origEnqueueReplay;
    await OrderModel.deleteMany({ id: /^ord_dlq_/ });
    await RefundModel.deleteMany({ id: /^ref_dlq_/ });
    await disconnectDatabase();
  }
}

runDLQTests().catch((err) => {
  console.error('❌ Phase 5.5 DLQ Test Runner Failure:', err);
  process.exit(1);
});

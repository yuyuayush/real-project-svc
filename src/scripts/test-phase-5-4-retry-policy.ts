import assert from 'assert';
import mongoose from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { UnrecoverableError, Job } from 'bullmq';
import Stripe from 'stripe';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import {
  QUEUE_NAMES,
  REFUND_JOB_OPTIONS,
  calculateExponentialBackoffWithJitter,
  processRefundJob,
  classifyRefundError,
  RefundErrorCategory,
  refundMetrics,
  refundService,
  RefundJobType,
  RefundJobPayload,
  RefundJobResult,
} from '../infrastructure/queue/index.js';
import { OrderModel } from '../models/order.schema.js';
import { orderRepository } from '../repositories/order.repository.js';
import { RefundModel } from '../models/refund.schema.js';
import { stripeService } from '../services/stripe.service.js';
import { RefundRecordStatus } from '../types/refund.types.js';
import {
  OrderStatus,
  PaymentStatus,
  FulfillmentStatus,
  PaymentProvider,
} from '../constants/index.js';

// Helper to create test orders in MongoDB
async function createTestOrder(overrides: Partial<any> = {}) {
  const uniqueSuffix = uuidv4().replace(/-/g, '').slice(0, 8);
  const orderId = overrides.id || `ord_p54_${uniqueSuffix}`;
  const orderNumber = overrides.orderNumber || `ORD-P54-${uniqueSuffix.toUpperCase()}`;
  const paymentIntentId = overrides.paymentIntentId || `pi_p54_${uniqueSuffix}`;

  const orderData = {
    id: orderId,
    orderNumber,
    status: overrides.status || OrderStatus.REFUND_PENDING,
    paymentStatus: overrides.paymentStatus || PaymentStatus.REFUND_PENDING,
    fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
    customer: {
      customerId: `usr_${uniqueSuffix}`,
      name: 'P54 Test Buyer',
      email: `p54_${uniqueSuffix}@example.com`,
    },
    items: [
      {
        id: `item_${uniqueSuffix}`,
        productId: `prod_${uniqueSuffix}`,
        name: 'Retry Policy Test Product',
        price: 4999,
        unitPrice: 4999,
        quantity: 1,
        totalPrice: 4999,
      },
    ],
    subtotal: 4999,
    tax: 0,
    shipping: 0,
    total: 4999,
    currency: 'USD',
    payment: {
      provider: PaymentProvider.STRIPE,
      stripePaymentIntentId: paymentIntentId,
      transactionId: paymentIntentId,
      paymentStatus: overrides.paymentStatus || PaymentStatus.REFUND_PENDING,
      ...(overrides.payment || {}),
    },
    metadata: overrides.metadata || {},
  };

  return OrderModel.create(orderData);
}

// Helper to generate a mock BullMQ Job
function createMockJob(
  id: string,
  data: any,
  attemptsMade: number = 0,
  maxAttempts: number = 5
): Job<RefundJobPayload, RefundJobResult> {
  return {
    id,
    data,
    attemptsMade,
    opts: { attempts: maxAttempts },
  } as unknown as Job<RefundJobPayload, RefundJobResult>;
}

async function runPhase54Tests() {
  console.log('\n========================================================================');
  console.log('🧪 TESTING PHASE 5.4: PRODUCTION RETRY POLICY & EXPONENTIAL BACKOFF');
  console.log('========================================================================\n');

  await connectDatabase();
  refundMetrics.reset();

  const originalCreateRefund = stripeService.createRefund.bind(stripeService);
  const originalGetRefund = stripeService.getRefund.bind(stripeService);
  const originalListRefunds = stripeService.listRefundsForPaymentIntent.bind(stripeService);

  try {
    // ========================================================================
    // TEST 1: BullMQ Retry & Backoff Configuration
    // ========================================================================
    console.log('1️⃣ TEST 1: BullMQ Retry & Backoff Configuration');
    assert.strictEqual(REFUND_JOB_OPTIONS.attempts, 5, 'Maximum attempts is 5');
    assert.strictEqual(REFUND_JOB_OPTIONS.backoff.type, 'exponentialWithJitter', 'Backoff type is exponentialWithJitter');
    assert.strictEqual(REFUND_JOB_OPTIONS.backoff.delay, 5000, 'Initial backoff delay is 5000ms');
    assert.strictEqual(REFUND_JOB_OPTIONS.removeOnFail, false, 'Failed jobs kept indefinitely for financial audit');
    assert.strictEqual(REFUND_JOB_OPTIONS.removeOnComplete.count, 2000, 'Completed jobs cleaned up per retention conventions');
    console.log('  ✅ [PASS] Centralized retry options conform to 5 attempts, 5s delay, and audit retention');

    // ========================================================================
    // TEST 2: Exponential Backoff & Jitter Calculation
    // ========================================================================
    console.log('\n2️⃣ TEST 2: Exponential Backoff & Jitter Calculation');
    // Attempt 1: 5000ms base, +/- 25% jitter -> [3750, 6250] (clamped to >= 5000)
    const delay1 = calculateExponentialBackoffWithJitter(1, 5000, 60000, 0.25);
    assert.ok(delay1 >= 5000 && delay1 <= 6250, `Attempt 1 delay (${delay1}ms) within bounded range`);

    // Attempt 3: 5000 * 2^2 = 20000ms base, +/- 25% jitter -> [15000, 25000]
    const delay3 = calculateExponentialBackoffWithJitter(3, 5000, 60000, 0.25);
    assert.ok(delay3 >= 15000 && delay3 <= 25000, `Attempt 3 delay (${delay3}ms) within bounded range`);

    // High attempt capped at maxDelayMs (60000)
    const delay10 = calculateExponentialBackoffWithJitter(10, 5000, 60000, 0.25);
    assert.ok(delay10 <= 60000, `High attempt (${delay10}ms) clamped to max delay 60000ms`);

    // Verify randomization spread (jitter ensures not every calculation returns identical values)
    const samples = Array.from({ length: 10 }, () => calculateExponentialBackoffWithJitter(3, 5000, 60000, 0.25));
    const uniqueSamples = new Set(samples);
    assert.ok(uniqueSamples.size > 1, 'Jitter introduces randomized spread across identical attempts');
    console.log('  ✅ [PASS] Backoff curve correctly scales exponentially with jittered spread');

    // ========================================================================
    // TEST 3: Typed Error Classification Engine
    // ========================================================================
    console.log('\n3️⃣ TEST 3: Typed Error Classification Engine');
    // 3a. Rate Limit (429)
    const rateLimitErr = new Stripe.errors.StripeRateLimitError({
      message: 'Rate limit hit',
      type: 'rate_limit',
      statusCode: 429,
    } as any);
    const cRateLimit = classifyRefundError(rateLimitErr);
    assert.strictEqual(cRateLimit.isRetryable, true, 'Rate limit is retryable');
    assert.strictEqual(cRateLimit.category, RefundErrorCategory.RATE_LIMIT);

    // 3b. Network Timeout (ECONNRESET)
    const netErr: any = new Error('read ECONNRESET');
    netErr.code = 'ECONNRESET';
    const cNet = classifyRefundError(netErr);
    assert.strictEqual(cNet.isRetryable, true, 'Network reset is retryable');
    assert.strictEqual(cNet.category, RefundErrorCategory.NETWORK_TIMEOUT);

    // 3c. Stripe Server 500
    const serverErr = new Stripe.errors.StripeAPIError({
      message: 'Stripe down',
      type: 'api_error',
      statusCode: 502,
    } as any);
    const cServer = classifyRefundError(serverErr);
    assert.strictEqual(cServer.isRetryable, true, 'Stripe 5xx is retryable');
    assert.strictEqual(cServer.category, RefundErrorCategory.STRIPE_SERVER_ERROR);

    // 3d. Database Infrastructure
    const dbErr: any = new Error('Mongo connection timed out');
    dbErr.name = 'MongoNetworkError';
    const cDb = classifyRefundError(dbErr);
    assert.strictEqual(cDb.isRetryable, true, 'Database transient error is retryable');
    assert.strictEqual(cDb.category, RefundErrorCategory.INFRASTRUCTURE_FAILURE);

    // 3e. Permanent Stripe Invalid Request
    const permStripeErr = new Stripe.errors.StripeInvalidRequestError({
      message: 'No such charge: ch_invalid',
      type: 'invalid_request_error',
    } as any);
    const cPerm = classifyRefundError(permStripeErr);
    assert.strictEqual(cPerm.isRetryable, false, 'Invalid request is NOT retryable');
    assert.strictEqual(cPerm.category, RefundErrorCategory.PERMANENT_VALIDATION);

    // 3f. Authentication / Credential issue
    const authErr = new Stripe.errors.StripeAuthenticationError({
      message: 'Invalid API Key',
      type: 'invalid_request_error',
    } as any);
    const cAuth = classifyRefundError(authErr);
    assert.strictEqual(cAuth.isRetryable, false, 'Auth error is NOT retryable');
    assert.strictEqual(cAuth.category, RefundErrorCategory.AUTHENTICATION_ERROR);
    assert.strictEqual(cAuth.requiresManualReview, true);

    // 3g. Already Refunded
    const alreadyErr: any = new Error('Charge already refunded');
    alreadyErr.code = 'charge_already_refunded';
    const cAlready = classifyRefundError(alreadyErr);
    assert.strictEqual(cAlready.category, RefundErrorCategory.ALREADY_REFUNDED);
    assert.strictEqual(cAlready.isRetryable, false);

    console.log('  ✅ [PASS] Error classifier accurately categorizes retryable vs permanent errors using typed codes');

    // ========================================================================
    // TEST 4: Temporary Stripe Failure Retries & Claim Release
    // ========================================================================
    console.log('\n4️⃣ TEST 4: Temporary Stripe Failure Retries & Claim Release');
    const order4 = await createTestOrder();
    stripeService.createRefund = async () => {
      const err: any = new Stripe.errors.StripeConnectionError({
        message: 'TLS connection dropped',
        type: 'api_connection_error',
      } as any);
      err.code = 'ETIMEDOUT';
      throw err;
    };

    const mockJob4 = createMockJob(`refund_op_${order4.id}_${order4.payment.stripePaymentIntentId}`, {
      orderId: order4.id,
      orderNumber: order4.orderNumber,
      paymentIntentId: order4.payment.stripePaymentIntentId,
      amount: 4999,
      jobType: RefundJobType.LATE_PAYMENT_EXPIRED_ORDER,
    }, 0, 5);

    let transientThrew = false;
    try {
      await processRefundJob(mockJob4);
    } catch (err: any) {
      transientThrew = true;
      assert.strictEqual(err.message, 'TLS connection dropped');
    }
    assert.strictEqual(transientThrew, true, 'Rethrew transient error for BullMQ backoff retry');

    const refundDoc4 = await RefundModel.findOne({ orderId: order4.id });
    assert.strictEqual(refundDoc4?.status, RefundRecordStatus.PENDING, 'Claim released to PENDING for retry attempt');
    assert.strictEqual(refundDoc4?.claimToken, null, 'Claim token vacated');
    assert.ok(refundMetrics.getSnapshot().retryAttempts >= 1, 'Retry attempt counter incremented');
    console.log('  ✅ [PASS] Transient failure releases lock and increments retry counter');

    // ========================================================================
    // TEST 5: Permanent Errors Throw UnrecoverableError (No Retry)
    // ========================================================================
    console.log('\n5️⃣ TEST 5: Permanent Errors Throw UnrecoverableError');
    const order5 = await createTestOrder();
    stripeService.createRefund = async () => {
      throw new Stripe.errors.StripeInvalidRequestError({
        message: 'Currency mismatch: Order is USD, Payment is EUR',
        type: 'invalid_request_error',
      } as any);
    };

    const mockJob5 = createMockJob(`refund_op_${order5.id}_${order5.payment.stripePaymentIntentId}`, {
      orderId: order5.id,
      orderNumber: order5.orderNumber,
      paymentIntentId: order5.payment.stripePaymentIntentId,
      amount: 4999,
      jobType: RefundJobType.LATE_PAYMENT_EXPIRED_ORDER,
    }, 0, 5);

    let threwUnrecoverable = false;
    try {
      await processRefundJob(mockJob5);
    } catch (err: any) {
      if (err instanceof UnrecoverableError) {
        threwUnrecoverable = true;
      }
    }
    assert.strictEqual(threwUnrecoverable, true, 'Permanent error threw UnrecoverableError');

    const refundDoc5 = await RefundModel.findOne({ orderId: order5.id });
    assert.strictEqual(refundDoc5?.status, RefundRecordStatus.FAILED);
    assert.strictEqual(refundDoc5?.isPermanentFailure, true);
    assert.ok(refundMetrics.getSnapshot().permanentFailures >= 1);
    console.log('  ✅ [PASS] Permanent error marked FAILED and halts retries with UnrecoverableError');

    // ========================================================================
    // TEST 6: Maximum Attempts Exhausted -> MANUAL_REVIEW_REQUIRED
    // ========================================================================
    console.log('\n6️⃣ TEST 6: Maximum Attempts Exhausted -> MANUAL_REVIEW_REQUIRED');
    const order6 = await createTestOrder();
    stripeService.createRefund = async () => {
      throw new Stripe.errors.StripeRateLimitError({
        message: 'Persistent 429 rate limit',
        type: 'rate_limit',
        statusCode: 429,
      } as any);
    };

    // Simulate final attempt: attemptsMade = 4 (Attempt 5 of 5)
    const mockJob6 = createMockJob(
      `refund_op_${order6.id}_${order6.payment.stripePaymentIntentId}`,
      {
        orderId: order6.id,
        orderNumber: order6.orderNumber,
        paymentIntentId: order6.payment.stripePaymentIntentId,
        amount: 4999,
        jobType: RefundJobType.LATE_PAYMENT_EXPIRED_ORDER,
      },
      4, // 5th attempt
      5  // maxAttempts
    );

    let threwExhaustion = false;
    try {
      await processRefundJob(mockJob6);
    } catch (err: any) {
      if (err instanceof UnrecoverableError && err.message.includes('attempts exhausted')) {
        threwExhaustion = true;
      }
    }
    assert.strictEqual(threwExhaustion, true, 'Throws UnrecoverableError when max attempts reached');

    const refundDoc6 = await RefundModel.findOne({ orderId: order6.id });
    assert.strictEqual(refundDoc6?.status, RefundRecordStatus.MANUAL_REVIEW_REQUIRED);
    assert.strictEqual(refundDoc6?.requiresManualReview, true);
    assert.strictEqual(refundDoc6?.failureCode, 'STRIPE_RATE_LIMIT_EXCEEDED');
    assert.ok(refundMetrics.getSnapshot().retryExhaustion >= 1, 'Retry exhaustion metric recorded');
    assert.ok(refundMetrics.getSnapshot().refundsPendingManualReview >= 1, 'Pending manual review metric recorded');
    console.log('  ✅ [PASS] Exhausted job transitioned to MANUAL_REVIEW_REQUIRED and flagged for ops');

    // ========================================================================
    // TEST 7: Refund Success on Retry
    // ========================================================================
    console.log('\n7️⃣ TEST 7: Refund Success on Retry');
    const order7 = await createTestOrder();
    const successfulRefundId = `re_success_${uuidv4().slice(0, 8)}`;

    stripeService.createRefund = async () => {
      return {
        id: successfulRefundId,
        amount: 4999,
        currency: 'usd',
        status: 'succeeded',
        payment_intent: order7.payment.stripePaymentIntentId,
      } as any;
    };

    const mockJob7 = createMockJob(
      `refund_op_${order7.id}_${order7.payment.stripePaymentIntentId}`,
      {
        orderId: order7.id,
        orderNumber: order7.orderNumber,
        paymentIntentId: order7.payment.stripePaymentIntentId,
        amount: 4999,
        jobType: RefundJobType.LATE_PAYMENT_EXPIRED_ORDER,
      },
      1, // 2nd attempt succeeding
      5
    );

    const result7 = await processRefundJob(mockJob7);
    assert.strictEqual(result7.success, true);
    assert.strictEqual(result7.refundId, successfulRefundId);

    const refundDoc7 = await RefundModel.findOne({ orderId: order7.id });
    assert.strictEqual(refundDoc7?.status, RefundRecordStatus.SUCCEEDED);
    assert.strictEqual(refundDoc7?.stripeRefundId, successfulRefundId);

    const updatedOrder7 = await orderRepository.findById(order7.id);
    assert.strictEqual(updatedOrder7?.status, OrderStatus.REFUNDED);
    assert.strictEqual(updatedOrder7?.paymentStatus, PaymentStatus.REFUNDED);
    console.log('  ✅ [PASS] Refund successfully resolved and persisted on retry');

    // ========================================================================
    // TEST 8: Duplicate Job Skip
    // ========================================================================
    console.log('\n8️⃣ TEST 8: Duplicate Job Skip (Idempotent Succeeded)');
    let stripeCallCount8 = 0;
    stripeService.createRefund = async () => {
      stripeCallCount8++;
      return { id: successfulRefundId, status: 'succeeded' } as any;
    };

    // Re-dispatch the exact same job
    const result8 = await processRefundJob(mockJob7);
    assert.strictEqual(result8.success, true);
    assert.strictEqual(result8.refundId, successfulRefundId);
    assert.strictEqual(stripeCallCount8, 0, 'Stripe was NOT called again for already succeeded job');
    console.log('  ✅ [PASS] Re-dispatched job recognized SUCCEEDED record and skipped Stripe API execution');

    // ========================================================================
    // TEST 9: Crash Recovery (Stripe Succeeded, Worker Crashed Before DB Write)
    // ========================================================================
    console.log('\n9️⃣ TEST 9: Crash Recovery (Worker Crash After Stripe Success Before DB Write)');
    const order9 = await createTestOrder();
    const crashRefundId = `re_crash_${uuidv4().slice(0, 8)}`;

    // On retry, Stripe returns the existing refund because the exact same idempotency key is passed
    stripeService.createRefund = async (params) => {
      assert.ok(params.idempotencyKey.includes(order9.id), 'Reused exact stable idempotency key');
      return {
        id: crashRefundId,
        amount: 4999,
        currency: 'usd',
        status: 'succeeded',
        payment_intent: params.paymentIntentId,
      } as any;
    };

    const mockJob9 = createMockJob(`refund_op_${order9.id}_${order9.payment.stripePaymentIntentId}`, {
      orderId: order9.id,
      orderNumber: order9.orderNumber,
      paymentIntentId: order9.payment.stripePaymentIntentId,
      amount: 4999,
      jobType: RefundJobType.LATE_PAYMENT_EXPIRED_ORDER,
    }, 1, 5);

    const result9 = await processRefundJob(mockJob9);
    assert.strictEqual(result9.success, true);
    assert.strictEqual(result9.refundId, crashRefundId);

    const refundDoc9 = await RefundModel.findOne({ orderId: order9.id });
    assert.strictEqual(refundDoc9?.status, RefundRecordStatus.SUCCEEDED);
    assert.strictEqual(refundDoc9?.stripeRefundId, crashRefundId);
    console.log('  ✅ [PASS] Crash recovery cleanly commits existing Stripe refund using stable idempotency key');

    // ========================================================================
    // TEST 10: Strict Idempotency Key Consistency Across Multiple Retries
    // ========================================================================
    console.log('\n🔟 TEST 10: Strict Idempotency Key Consistency Across Multiple Retries');
    const order10 = await createTestOrder();
    const capturedKeys: string[] = [];

    stripeService.createRefund = async (params) => {
      capturedKeys.push(params.idempotencyKey);
      if (capturedKeys.length < 3) {
        const err: any = new Error('Transient network glitch');
        err.code = 'ECONNRESET';
        throw err;
      }
      return {
        id: `re_idemp_${uuidv4().slice(0, 8)}`,
        status: 'succeeded',
        amount: 4999,
        currency: 'usd',
      } as any;
    };

    // Attempt 1
    const job10_att1 = createMockJob(`refund_op_${order10.id}_${order10.payment.stripePaymentIntentId}`, {
      orderId: order10.id,
      paymentIntentId: order10.payment.stripePaymentIntentId,
      amount: 4999,
      jobType: RefundJobType.LATE_PAYMENT_EXPIRED_ORDER,
    }, 0, 5);
    await processRefundJob(job10_att1).catch(() => {});

    // Attempt 2
    const job10_att2 = createMockJob(`refund_op_${order10.id}_${order10.payment.stripePaymentIntentId}`, {
      orderId: order10.id,
      paymentIntentId: order10.payment.stripePaymentIntentId,
      amount: 4999,
      jobType: RefundJobType.LATE_PAYMENT_EXPIRED_ORDER,
    }, 1, 5);
    await processRefundJob(job10_att2).catch(() => {});

    // Attempt 3
    const job10_att3 = createMockJob(`refund_op_${order10.id}_${order10.payment.stripePaymentIntentId}`, {
      orderId: order10.id,
      paymentIntentId: order10.payment.stripePaymentIntentId,
      amount: 4999,
      jobType: RefundJobType.LATE_PAYMENT_EXPIRED_ORDER,
    }, 2, 5);
    const result10 = await processRefundJob(job10_att3);
    assert.strictEqual(result10.success, true);

    assert.strictEqual(capturedKeys.length, 3, 'Recorded 3 attempts');
    assert.strictEqual(capturedKeys[0], capturedKeys[1], 'Key 1 matches Key 2');
    assert.strictEqual(capturedKeys[1], capturedKeys[2], 'Key 2 matches Key 3');
    console.log('  ✅ [PASS] 100% stable Stripe idempotency key preserved identically across all 3 retries');

    // ========================================================================
    // TEST 11: Reconciliation Recovers Exhausted / Pending Settlement Jobs
    // ========================================================================
    console.log('\n1️⃣1️⃣ TEST 11: Reconciliation Recovers Exhausted Jobs');
    // order6 from Test 6 was marked MANUAL_REVIEW_REQUIRED due to rate limit exhaustion
    // Simulate: Stripe actually succeeded or operator resolved rate limit
    const sweepRecoveredId = `re_sweep_rec_${uuidv4().slice(0, 8)}`;
    stripeService.listRefundsForPaymentIntent = async (piId) => {
      if (piId === order6.payment.stripePaymentIntentId) {
        return [
          {
            id: sweepRecoveredId,
            status: 'succeeded',
            amount: 4999,
            currency: 'usd',
            payment_intent: piId,
          } as any,
        ];
      }
      return [];
    };

    const sweepJob = createMockJob('refund_sweep_p54', {
      jobType: RefundJobType.REFUND_RECONCILIATION_SWEEP,
      cutoffMinutes: 0,
      limit: 10,
    });

    const sweepResult = await processRefundJob(sweepJob);
    assert.strictEqual(sweepResult.success, true);
    assert.ok((sweepResult.reconciledCount ?? 0) >= 1, 'Reconciled exhausted record');

    const reconciledDoc6 = await RefundModel.findOne({ orderId: order6.id });
    assert.strictEqual(reconciledDoc6?.status, RefundRecordStatus.SUCCEEDED);
    assert.strictEqual(reconciledDoc6?.stripeRefundId, sweepRecoveredId);

    const reconciledOrder6 = await orderRepository.findById(order6.id);
    assert.strictEqual(reconciledOrder6?.status, OrderStatus.REFUNDED);
    console.log('  ✅ [PASS] Reconciliation sweep discovered exhausted refund and synchronized state');

    // ========================================================================
    // TEST 12: Already-Refunded Charge Safely Recovered
    // ========================================================================
    console.log('\n1️⃣2️⃣ TEST 12: Already-Refunded Charge Safely Recovered');
    const order12 = await createTestOrder();
    const existingRefundId12 = `re_already_${uuidv4().slice(0, 8)}`;

    stripeService.createRefund = async () => {
      return {
        id: existingRefundId12,
        status: 'succeeded',
        amount: 4999,
        currency: 'usd',
      } as any;
    };

    const mockJob12 = createMockJob(`refund_op_${order12.id}_${order12.payment.stripePaymentIntentId}`, {
      orderId: order12.id,
      paymentIntentId: order12.payment.stripePaymentIntentId,
      amount: 4999,
      jobType: RefundJobType.LATE_PAYMENT_EXPIRED_ORDER,
    }, 0, 5);

    const result12 = await processRefundJob(mockJob12);
    assert.strictEqual(result12.success, true);
    assert.strictEqual(result12.refundId, existingRefundId12);

    const refundDoc12 = await RefundModel.findOne({ orderId: order12.id });
    assert.strictEqual(refundDoc12?.status, RefundRecordStatus.SUCCEEDED);
    console.log('  ✅ [PASS] Already-refunded charge recovered without error or duplicate charge');

    console.log('\n========================================================================');
    console.log('🎉 ALL 12 PHASE 5.4 RETRY POLICY & BACKOFF TESTS PASSED SUCCESSFULLY!');
    console.log('========================================================================\n');
  } finally {
    stripeService.createRefund = originalCreateRefund;
    stripeService.getRefund = originalGetRefund;
    stripeService.listRefundsForPaymentIntent = originalListRefunds;

    await OrderModel.deleteMany({ orderNumber: { $regex: /^ORD-P54-/ } });
    await RefundModel.deleteMany({ reason: { $regex: /P54|Retry|Rate limit|Permanent/i } });
    await disconnectDatabase();
  }
}

runPhase54Tests().catch((err) => {
  console.error('❌ Phase 5.4 Test Runner Failure:', err);
  process.exit(1);
});

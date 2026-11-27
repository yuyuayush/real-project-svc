import assert from 'assert';
import { v4 as uuidv4 } from 'uuid';
import Stripe from 'stripe';
import { connectDatabase, disconnectDatabase } from '../config/database.js';
import { deadLetterService } from '../services/dead-letter.service.js';
import { deadLetterJobRepository } from '../repositories/dead-letter-job.repository.js';
import { DeadLetterJobModel } from '../models/dead-letter-job.schema.js';
import { OrderModel } from '../models/order.schema.js';
import { RefundModel } from '../models/refund.schema.js';
import { stripeService } from '../services/stripe.service.js';
import { refundProducer } from '../infrastructure/queue/producers/refund.producer.js';
import {
  DeadLetterStatus,
  DLQFailureCategory,
  DLQEntityType,
  DLQAdminUser,
} from '../types/dlq.types.js';
import {
  QUEUE_NAMES,
} from '../infrastructure/queue/config/queue.config.js';
import {
  OrderStatus,
  PaymentStatus,
  PaymentProvider,
  FulfillmentStatus,
} from '../constants/index.js';
import { RefundRecordStatus } from '../types/refund.types.js';

const mockAdmin: DLQAdminUser = {
  id: 'usr_admin_ops_1',
  email: 'ops_lead@payflow.io',
  name: 'Senior Ops Engineer',
  role: 'admin',
};

async function createTestOrder(overrides: Partial<any> = {}) {
  const uniqueSuffix = uuidv4().replace(/-/g, '').slice(0, 8);
  const orderId = overrides.id || `ord_dlq_${uniqueSuffix}`;
  const orderNumber = overrides.orderNumber || `ORD-${uniqueSuffix.toUpperCase()}`;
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
        price: 5000,
        unitPrice: 5000,
        quantity: 1,
        totalPrice: 5000,
      },
    ],
    subtotal: 5000,
    tax: 0,
    shipping: 0,
    total: 5000,
    currency: 'USD',
    payment: {
      provider: PaymentProvider.STRIPE,
      stripePaymentIntentId: paymentIntentId,
      transactionId: paymentIntentId,
      paymentStatus: overrides.paymentStatus || PaymentStatus.REFUND_PENDING,
      amount: 5000,
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  return OrderModel.create(orderData);
}

async function runDLQEnterpriseTests() {
  console.log('\n========================================================================');
  console.log('🧪 TESTING PRODUCTION DEAD LETTER QUEUE (DLQ) ARCHITECTURE & RECOVERY');
  console.log('========================================================================\n');

  await connectDatabase();

  // Clean test artifacts
  await DeadLetterJobModel.deleteMany({ queueName: /^test_/ });
  await DeadLetterJobModel.deleteMany({ jobId: /^job_test_/ });
  await OrderModel.deleteMany({ id: /^ord_dlq_/ });
  await RefundModel.deleteMany({ id: /^ref_dlq_/ });

  // Mock queue re-enqueueing for isolated test execution
  const origEnqueueReplay = refundProducer.enqueueReplayRefund.bind(refundProducer);
  refundProducer.enqueueReplayRefund = async (refund) => {
    return {
      jobId: refund.jobId || `job_replay_${refund.orderId}`,
      enqueued: true,
    };
  };

  try {
    // ------------------------------------------------------------------------
    // TEST 1: Idempotent Ingestion & Deduplication Across Multiple Queues
    // ------------------------------------------------------------------------
    console.log('1️⃣ TEST 1: Idempotent Ingestion & Deduplication Across Multiple Queues');
    const jobId1 = `job_test_refund_${uuidv4().slice(0, 8)}`;
    const doc1A = await deadLetterService.recordJobFailure({
      jobId: jobId1,
      queueName: QUEUE_NAMES.REFUND,
      jobType: 'refund-late-payment-expired-order',
      orderId: 'ord_dlq_001',
      orderNumber: 'ORD-001',
      paymentIntentId: 'pi_test_001',
      rawPayload: { orderId: 'ord_dlq_001', amount: 5000 },
      error: new Error('Stripe rate limit exceeded (HTTP 429)'),
      attemptsMade: 5,
      maxAttempts: 5,
    });

    assert.strictEqual(doc1A.jobId, jobId1);
    assert.strictEqual(doc1A.status, DeadLetterStatus.PENDING);
    assert.strictEqual(doc1A.retryHistory.length, 1);

    // Recording the same job failure again must update and append history, not duplicate
    const doc1B = await deadLetterService.recordJobFailure({
      jobId: jobId1,
      queueName: QUEUE_NAMES.REFUND,
      jobType: 'refund-late-payment-expired-order',
      orderId: 'ord_dlq_001',
      rawPayload: { orderId: 'ord_dlq_001', amount: 5000 },
      error: new Error('Stripe rate limit exceeded on second pass'),
      attemptsMade: 5,
      maxAttempts: 5,
    });

    assert.strictEqual(doc1B.id, doc1A.id, 'Must reuse identical DLQ document ID');
    assert.strictEqual(doc1B.retryHistory.length, 2, 'Must append to retryHistory');

    const totalCountForJob = await DeadLetterJobModel.countDocuments({
      queueName: QUEUE_NAMES.REFUND,
      jobId: jobId1,
    });
    assert.strictEqual(totalCountForJob, 1, 'Compound unique index prevents duplicate records');
    console.log('  ✅ [PASS] Deduplication verified: subsequent failures update history without record duplication\n');

    // ------------------------------------------------------------------------
    // TEST 2: Strict Sensitive Data & Stack Trace Sanitization
    // ------------------------------------------------------------------------
    console.log('2️⃣ TEST 2: Strict Sensitive Data & Stack Trace Sanitization');
    const jobId2 = `job_test_security_${uuidv4().slice(0, 8)}`;
    const leakAttempt = {
      password: 'super_secret_password_123',
      apiKey: 'sk_live_1234567890abcdef',
      cardNumber: '4242-4242-4242-4242',
      cvv: '999',
      customer: {
        name: 'Jane Doe',
        auth: { token: 'Bearer eyJhbGciOiJIUzI1Ni...' },
      },
    };

    const dummyError = new Error('Database query failure with sk_live_1234567890abcdef');
    dummyError.stack = 'Error: at Query (/app/src/db.ts) Bearer eyJhbGciOiJIUzI1Ni...';

    const sanitizedDoc = await deadLetterService.recordJobFailure({
      jobId: jobId2,
      queueName: QUEUE_NAMES.EMAIL,
      rawPayload: leakAttempt,
      error: dummyError,
    });

    assert.strictEqual(sanitizedDoc.safePayload.password, '[REDACTED]');
    assert.strictEqual(sanitizedDoc.safePayload.apiKey, '[REDACTED]');
    assert.strictEqual(sanitizedDoc.safePayload.cardNumber, '[REDACTED]');
    assert.strictEqual(sanitizedDoc.safePayload.cvv, '[REDACTED]');
    assert.strictEqual(sanitizedDoc.safePayload.customer.auth, '[REDACTED]');
    assert(!sanitizedDoc.errorStack?.includes('sk_live_1234567890abcdef'), 'Secrets in stack trace redacted');
    console.log('  ✅ [PASS] All passwords, API keys, card numbers, and tokens stripped before persistence\n');

    // ------------------------------------------------------------------------
    // TEST 3: Typed Error Categorization Engine
    // ------------------------------------------------------------------------
    console.log('3️⃣ TEST 3: Typed Error Categorization Engine');
    const err429: any = new Error('Too Many Requests');
    err429.statusCode = 429;

    const errTimeout: any = new Error('Connection reset');
    errTimeout.code = 'ECONNRESET';

    const errValidation: any = new Error('Missing customer recipient email');
    errValidation.statusCode = 400;

    const [doc429, docTimeout, docVal] = await Promise.all([
      deadLetterService.recordJobFailure({
        jobId: `job_test_cat_1_${uuidv4().slice(0, 6)}`,
        queueName: QUEUE_NAMES.REFUND,
        rawPayload: {},
        error: err429,
      }),
      deadLetterService.recordJobFailure({
        jobId: `job_test_cat_2_${uuidv4().slice(0, 6)}`,
        queueName: QUEUE_NAMES.INVOICE,
        rawPayload: {},
        error: errTimeout,
      }),
      deadLetterService.recordJobFailure({
        jobId: `job_test_cat_3_${uuidv4().slice(0, 6)}`,
        queueName: QUEUE_NAMES.EMAIL,
        rawPayload: {},
        error: errValidation,
      }),
    ]);

    assert.strictEqual(doc429.failureCategory, DLQFailureCategory.RATE_LIMIT);
    assert.strictEqual(docTimeout.failureCategory, DLQFailureCategory.NETWORK_TIMEOUT);
    assert.strictEqual(docVal.failureCategory, DLQFailureCategory.PERMANENT_VALIDATION);
    console.log('  ✅ [PASS] Accurately classified RATE_LIMIT, NETWORK_TIMEOUT, and PERMANENT_VALIDATION\n');

    // ------------------------------------------------------------------------
    // TEST 4: Telemetry & Aggregate Dashboard Counters
    // ------------------------------------------------------------------------
    console.log('4️⃣ TEST 4: Telemetry & Aggregate Dashboard Counters');
    const stats = await deadLetterService.getDashboardStats();
    assert(stats.totalUnresolved >= 4, 'Must count unresolved records');
    assert(stats.totalRecords >= 4, 'Must count total records');
    assert(stats.byQueue[QUEUE_NAMES.REFUND] >= 1, 'Must group by queue');
    assert(stats.byCategory[DLQFailureCategory.RATE_LIMIT] >= 1, 'Must group by category');
    console.log('  ✅ [PASS] Telemetry counters accurately aggregate queue breakdown and status counts\n');

    // ------------------------------------------------------------------------
    // TEST 5: Search, Filtering & Server-Side Pagination
    // ------------------------------------------------------------------------
    console.log('5️⃣ TEST 5: Search, Filtering & Server-Side Pagination');
    const filterByQueue = await deadLetterService.listFailedJobs({
      queueName: QUEUE_NAMES.INVOICE,
    });
    assert(filterByQueue.items.every((j) => j.queueName === QUEUE_NAMES.INVOICE));

    const searchResult = await deadLetterService.listFailedJobs({
      search: 'ord_dlq_001',
    });
    assert(searchResult.items.some((j) => j.orderId === 'ord_dlq_001'));
    console.log('  ✅ [PASS] Query filters and full-text search match expected dataset\n');

    // ------------------------------------------------------------------------
    // TEST 6: Atomic Concurrency Lock on Recovery
    // ------------------------------------------------------------------------
    console.log('6️⃣ TEST 6: Atomic Concurrency Lock on Recovery');
    const tokenA = 'token_worker_A';
    const tokenB = 'token_worker_B';

    const claimA = await deadLetterJobRepository.claimForRecovery(doc1A.id, tokenA);
    assert(claimA !== null, 'First claim must succeed');
    assert.strictEqual(claimA.status, DeadLetterStatus.RETRYING);

    const claimB = await deadLetterJobRepository.claimForRecovery(doc1A.id, tokenB);
    assert.strictEqual(claimB, null, 'Concurrent claim by second worker must be rejected');

    await deadLetterJobRepository.releaseClaim(doc1A.id, tokenA, DeadLetterStatus.PENDING);
    console.log('  ✅ [PASS] Atomic claim lock prevents race conditions between competing admin requests\n');

    // ------------------------------------------------------------------------
    // TEST 7: Safe Re-Enqueueing with Idempotency Preservation
    // ------------------------------------------------------------------------
    console.log('7️⃣ TEST 7: Safe Re-Enqueueing with Idempotency Preservation');
    const testOrder7 = await createTestOrder();
    const doc7 = await deadLetterService.recordJobFailure({
      jobId: `job_test_recov_${uuidv4().slice(0, 6)}`,
      queueName: QUEUE_NAMES.REFUND,
      orderId: testOrder7.id,
      orderNumber: testOrder7.orderNumber,
      paymentIntentId: testOrder7.payment.stripePaymentIntentId,
      rawPayload: {
        orderId: testOrder7.id,
        amount: 5000,
        currency: 'USD',
      },
      error: new Error('Temporary gateway timeout'),
    });

    // Mock stripe refunds as empty (not yet refunded)
    const origListRefunds = stripeService.listRefundsForPaymentIntent;
    stripeService.listRefundsForPaymentIntent = async () => [];

    const recoveryResult7 = await deadLetterService.recoverJob(doc7.id, mockAdmin, {
      notes: 'Investigated gateway timeout; re-enqueueing safely',
    });

    assert.strictEqual(recoveryResult7.success, true);
    assert.strictEqual(recoveryResult7.actionTaken, 'requeued');

    const reloadedDoc7 = await deadLetterJobRepository.findById(doc7.id);
    assert.strictEqual(reloadedDoc7?.status, DeadLetterStatus.RETRY_SCHEDULED);
    assert.strictEqual(reloadedDoc7?.auditHistory[0].action, 'retry');
    assert.strictEqual(reloadedDoc7?.auditHistory[0].performedBy.email, mockAdmin.email);
    console.log('  ✅ [PASS] Safe recovery validated state and re-enqueued job with audit trail\n');

    // ------------------------------------------------------------------------
    // TEST 8: Financial Safety: Reconcile Instead of Duplicate Stripe Refund
    // ------------------------------------------------------------------------
    console.log('8️⃣ TEST 8: Financial Safety: Reconcile Instead of Duplicate Stripe Refund');
    const testOrder8 = await createTestOrder();
    const doc8 = await deadLetterService.recordJobFailure({
      jobId: `job_test_double_${uuidv4().slice(0, 6)}`,
      queueName: QUEUE_NAMES.REFUND,
      orderId: testOrder8.id,
      orderNumber: testOrder8.orderNumber,
      paymentIntentId: testOrder8.payment.stripePaymentIntentId,
      rawPayload: {
        orderId: testOrder8.id,
        amount: 5000,
      },
      error: new Error('Crash after Stripe API execution before database write'),
    });

    // Mock Stripe confirming the refund DID succeed out-of-band!
    stripeService.listRefundsForPaymentIntent = async () => [
      {
        id: 're_stripe_succeeded_out_of_band',
        amount: 5000,
        currency: 'usd',
        status: 'succeeded',
        created: Math.floor(Date.now() / 1000),
      } as any,
    ];

    let stripeApiCalled = false;
    const origCreateRefund = stripeService.createRefund;
    stripeService.createRefund = async () => {
      stripeApiCalled = true;
      throw new Error('SHOULD NEVER CALL STRIPE API WHEN ALREADY SUCCEEDED');
    };

    const recoveryResult8 = await deadLetterService.recoverJob(doc8.id, mockAdmin);
    assert.strictEqual(recoveryResult8.success, true);
    assert.strictEqual(recoveryResult8.actionTaken, 'reconciled');
    assert.strictEqual(stripeApiCalled, false, 'MUST NOT issue duplicate Stripe refund!');

    const finalizedOrder8 = await OrderModel.findOne({ id: testOrder8.id });
    assert.strictEqual(finalizedOrder8?.status, OrderStatus.REFUNDED);
    assert.strictEqual(finalizedOrder8?.payment?.refundId, 're_stripe_succeeded_out_of_band');

    const finalizedDoc8 = await deadLetterJobRepository.findById(doc8.id);
    assert.strictEqual(finalizedDoc8?.status, DeadLetterStatus.RESOLVED);
    console.log('  ✅ [PASS] Out-of-band Stripe refund detected: reconciled state without double-refunding\n');

    stripeService.listRefundsForPaymentIntent = origListRefunds;
    stripeService.createRefund = origCreateRefund;

    // ------------------------------------------------------------------------
    // TEST 9: Manual Operator Resolution with Mandatory Notes
    // ------------------------------------------------------------------------
    console.log('9️⃣ TEST 9: Manual Operator Resolution with Mandatory Notes');
    const doc9 = await deadLetterService.recordJobFailure({
      jobId: `job_test_resolve_${uuidv4().slice(0, 6)}`,
      queueName: QUEUE_NAMES.INVOICE,
      rawPayload: {},
      error: new Error('Missing billing address'),
    });

    // Rejects notes < 5 chars
    let noteRejected = false;
    try {
      await deadLetterService.resolveJob(doc9.id, mockAdmin, 'fix');
    } catch {
      noteRejected = true;
    }
    assert(noteRejected, 'Must reject resolution notes < 5 characters');

    const resolved9 = await deadLetterService.resolveJob(
      doc9.id,
      mockAdmin,
      'Customer billing address updated manually; invoice regenerated out-of-band'
    );
    assert.strictEqual(resolved9?.status, DeadLetterStatus.RESOLVED);
    assert.strictEqual(resolved9?.resolvedBy?.email, mockAdmin.email);
    console.log('  ✅ [PASS] Resolution validated notes, updated status to RESOLVED, and logged audit entry\n');

    // ------------------------------------------------------------------------
    // TEST 10: Permanent Discard with Mandatory Reason
    // ------------------------------------------------------------------------
    console.log('🔟 TEST 10: Permanent Discard with Mandatory Reason');
    const doc10 = await deadLetterService.recordJobFailure({
      jobId: `job_test_discard_${uuidv4().slice(0, 6)}`,
      queueName: QUEUE_NAMES.EMAIL,
      rawPayload: {},
      error: new Error('User email permanently rejected: mailbox no longer exists'),
    });

    let discardRejected = false;
    try {
      await deadLetterService.discardJob(doc10.id, mockAdmin, 'bad');
    } catch {
      discardRejected = true;
    }
    assert(discardRejected, 'Must reject discard reason < 5 characters');

    const discarded10 = await deadLetterService.discardJob(
      doc10.id,
      mockAdmin,
      'Email address hard bounced and marked inactive in CRM'
    );
    assert.strictEqual(discarded10?.status, DeadLetterStatus.DISCARDED);
    assert.strictEqual(discarded10?.discardedBy?.email, mockAdmin.email);
    console.log('  ✅ [PASS] Discard validated reason, updated status to DISCARDED, and recorded audit trail\n');

    // ------------------------------------------------------------------------
    // TEST 11: Safe Bulk Recovery Batching
    // ------------------------------------------------------------------------
    console.log('1️⃣1️⃣ TEST 11: Safe Bulk Recovery Batching');
    const bulkOrderA = await createTestOrder();
    const bulkOrderB = await createTestOrder();

    const [bulkDocA, bulkDocB] = await Promise.all([
      deadLetterService.recordJobFailure({
        jobId: `job_test_bulk_A_${uuidv4().slice(0, 6)}`,
        queueName: QUEUE_NAMES.REFUND,
        orderId: bulkOrderA.id,
        rawPayload: { orderId: bulkOrderA.id, amount: 5000 },
        error: new Error('Bulk transient failure A'),
      }),
      deadLetterService.recordJobFailure({
        jobId: `job_test_bulk_B_${uuidv4().slice(0, 6)}`,
        queueName: QUEUE_NAMES.REFUND,
        orderId: bulkOrderB.id,
        rawPayload: { orderId: bulkOrderB.id, amount: 5000 },
        error: new Error('Bulk transient failure B'),
      }),
    ]);

    const bulkResult = await deadLetterService.bulkRecoverJobs(
      [bulkDocA.id, bulkDocB.id],
      mockAdmin,
      { notes: 'Recovered batch following cluster reboot' }
    );

    assert.strictEqual(bulkResult.total, 2);
    assert.strictEqual(bulkResult.succeeded, 2);
    assert.strictEqual(bulkResult.failed, 0);
    console.log('  ✅ [PASS] Bulk recovery independently validated and scheduled each job in batch\n');

    console.log('========================================================================');
    console.log('🎉 ALL 11 PRODUCTION DEAD LETTER QUEUE (DLQ) TESTS PASSED SUCCESSFULLY!');
    console.log('========================================================================\n');
  } finally {
    // Restore mocks and clean test data
    refundProducer.enqueueReplayRefund = origEnqueueReplay;
    await DeadLetterJobModel.deleteMany({ queueName: /^test_/ });
    await DeadLetterJobModel.deleteMany({ jobId: /^job_test_/ });
    await OrderModel.deleteMany({ id: /^ord_dlq_/ });
    await RefundModel.deleteMany({ id: /^ref_dlq_/ });
    await disconnectDatabase();
  }
}

runDLQEnterpriseTests().catch((err) => {
  console.error('❌ DLQ Enterprise Test Runner Failure:', err);
  process.exit(1);
});

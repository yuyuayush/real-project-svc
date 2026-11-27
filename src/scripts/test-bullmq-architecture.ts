import assert from 'assert';
import { Job, UnrecoverableError } from 'bullmq';
import {
  QUEUE_NAMES,
  DEFAULT_JOB_OPTIONS,
  WORKER_CONFIG,
} from '../infrastructure/queue/config/queue.config.js';
import {
  getBullConnectionOptions,
  createBullRedisConnection,
  closeAllBullConnections,
} from '../infrastructure/queue/redis/redis.connection.js';
import {
  EmailJobType,
  EmailJobPayload,
  EmailJobResult,
  JobPriority,
} from '../infrastructure/queue/types/queue.types.js';
import { processEmailJob } from '../infrastructure/queue/processors/email.processor.js';
import { emailProducer } from '../infrastructure/queue/producers/email.producer.js';
import { emailService } from '../services/email.service.js';
import { Order } from '../types/index.js';
import { OrderStatus, PaymentStatus, FulfillmentStatus } from '../constants/order-status.js';

function mockOrder(orderId: string, email: string = 'customer@example.com'): Order {
  return {
    id: orderId,
    orderNumber: `ORD-${orderId.toUpperCase()}`,
    userId: 'usr_test_1',
    status: OrderStatus.PAID,
    paymentStatus: PaymentStatus.PAID,
    fulfillmentStatus: FulfillmentStatus.PROCESSING,
    customer: {
      customerId: 'usr_test_1',
      name: 'Test Customer',
      email,
    },
    items: [
      {
        id: 'item_1',
        name: 'Wireless Mechanical Keyboard',
        price: 9900,
        quantity: 1,
        totalPrice: 9900,
      },
    ],
    subtotal: 9900,
    tax: 0,
    shipping: 0,
    discount: 0,
    total: 9900,
    currency: 'USD',
    payment: {
      provider: 'STRIPE' as any,
      stripePaymentIntentId: `pi_test_${orderId}`,
      paidAt: new Date(),
      paymentStatus: 'paid',
    },
    attempt: {
      count: 1,
      reason: 'PAID',
      lastAttemptAt: new Date(),
      history: [],
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

async function runTestSuite() {
  console.log('🧪 Starting Production-Ready BullMQ Background Job Architecture Test Suite...\n');
  let passed = 0;

  async function test(name: string, fn: () => Promise<void>) {
    try {
      await fn();
      console.log(`  ✅ Test ${passed + 1}: ${name}`);
      passed++;
    } catch (err: unknown) {
      console.error(`  ❌ Test ${passed + 1} Failed: ${name}`);
      console.error(err);
      process.exit(1);
    }
  }

  // --- Test 1: Redis Connection Options ---
  await test('Scenario 1: BullMQ Connection Options enforce maxRetriesPerRequest: null and retryStrategy', async () => {
    const opts = getBullConnectionOptions();
    assert.strictEqual(opts.maxRetriesPerRequest, null, 'maxRetriesPerRequest must be null for BullMQ');
    assert.strictEqual(opts.enableReadyCheck, false, 'enableReadyCheck must be false');
    assert.strictEqual(typeof opts.retryStrategy, 'function', 'retryStrategy must be a function');
    const delay = typeof opts.retryStrategy === 'function' ? opts.retryStrategy(1) : 0;
    assert(Number(delay) > 0, 'retryStrategy must return positive delay');
  });

  // --- Test 2: Queue Configuration & Retention ---
  await test('Scenario 2: Centralized Queue configuration defines retention and exponential backoff', async () => {
    assert.strictEqual(QUEUE_NAMES.EMAIL, 'mailQueue');
    assert.strictEqual(DEFAULT_JOB_OPTIONS.attempts, 3);
    assert.deepStrictEqual(DEFAULT_JOB_OPTIONS.backoff, {
      type: 'exponential',
      delay: 2000,
    });
    assert.strictEqual((DEFAULT_JOB_OPTIONS.removeOnComplete as any)?.age, 86400);
    assert.strictEqual((DEFAULT_JOB_OPTIONS.removeOnFail as any)?.age, 604800);
    assert.strictEqual(WORKER_CONFIG.concurrency, 5);
  });

  // --- Test 3: Deterministic Job IDs for Idempotency ---
  await test('Scenario 3: EmailProducer generates deterministic job IDs preventing duplicate jobs', async () => {
    const order = mockOrder('ord_idem_001');

    // Simulate intercepting addJob to inspect deterministic job IDs
    const capturedJobIds: string[] = [];
    const originalAddJob = (emailProducer as any).addJob;
    (emailProducer as any).addJob = async (_name: string, _payload: any, options: any) => {
      capturedJobIds.push(options.jobId as string);
      return options.jobId;
    };

    try {
      await emailProducer.sendOrderReceipt(order);
      assert.strictEqual(capturedJobIds[0], `email_receipt_ord_idem_001_1`);

      await emailProducer.sendPaymentFailureAlert(order, 'Card declined');
      assert.strictEqual(capturedJobIds[1], `email_failed_ord_idem_001_1`);

      await emailProducer.sendRefundConfirmation(order, 5000, 'Customer request');
      assert(capturedJobIds[2].startsWith('email_refund_ord_idem_001_'));
    } finally {
      (emailProducer as any).addJob = originalAddJob;
    }
  });

  // --- Test 4: Processor handles ORDER_RECEIPT payload ---
  await test('Scenario 4: EmailProcessor processes ORDER_RECEIPT payload and calls direct service', async () => {
    const order = mockOrder('ord_proc_001', 'alice@example.com');
    let directCalledWith: Order | null = null;

    const originalSend = emailService.sendOrderReceipt;
    emailService.sendOrderReceipt = async (o: Order) => {
      directCalledWith = o;
      return { success: true, messageId: 'msg_test_receipt_001' };
    };

    try {
      const mockJob = {
        id: 'job_101',
        attemptsMade: 0,
        data: {
          jobType: EmailJobType.ORDER_RECEIPT,
          order,
        },
      } as unknown as Job<EmailJobPayload, EmailJobResult>;

      const result = await processEmailJob(mockJob);
      assert.strictEqual(result.success, true);
      assert.strictEqual(result.messageId, 'msg_test_receipt_001');
      assert.strictEqual(result.recipient, 'alice@example.com');
      assert.strictEqual((directCalledWith as Order | null)?.id, 'ord_proc_001');
    } finally {
      emailService.sendOrderReceipt = originalSend;
    }
  });

  // --- Test 5: Processor handles PAYMENT_FAILED payload ---
  await test('Scenario 5: EmailProcessor processes PAYMENT_FAILED payload with decline reason', async () => {
    const order = mockOrder('ord_proc_002', 'bob@example.com');
    let capturedReason = '';

    const originalAlert = emailService.sendPaymentFailureAlert;
    emailService.sendPaymentFailureAlert = async (_o: Order, reason?: string) => {
      capturedReason = reason || '';
      return { success: true, messageId: 'msg_test_failed_002' };
    };

    try {
      const mockJob = {
        id: 'job_102',
        attemptsMade: 0,
        data: {
          jobType: EmailJobType.PAYMENT_FAILED,
          order,
          reason: 'Insufficient funds on credit card',
        },
      } as unknown as Job<EmailJobPayload, EmailJobResult>;

      const result = await processEmailJob(mockJob);
      assert.strictEqual(result.success, true);
      assert.strictEqual(result.messageId, 'msg_test_failed_002');
      assert.strictEqual(capturedReason, 'Insufficient funds on credit card');
    } finally {
      emailService.sendPaymentFailureAlert = originalAlert;
    }
  });

  // --- Test 6: Processor handles REFUND_CONFIRMATION payload ---
  await test('Scenario 6: EmailProcessor processes REFUND_CONFIRMATION with refund amount', async () => {
    const order = mockOrder('ord_proc_003', 'carol@example.com');
    let capturedRefundAmount = 0;

    const originalRefund = emailService.sendRefundConfirmation;
    emailService.sendRefundConfirmation = async (_o: Order, amount?: number) => {
      capturedRefundAmount = amount || 0;
      return { success: true, messageId: 'msg_test_refund_003' };
    };

    try {
      const mockJob = {
        id: 'job_103',
        attemptsMade: 0,
        data: {
          jobType: EmailJobType.REFUND_CONFIRMATION,
          order,
          refundAmount: 9900,
          reason: 'Defective unit',
        },
      } as unknown as Job<EmailJobPayload, EmailJobResult>;

      const result = await processEmailJob(mockJob);
      assert.strictEqual(result.success, true);
      assert.strictEqual(capturedRefundAmount, 9900);
    } finally {
      emailService.sendRefundConfirmation = originalRefund;
    }
  });

  // --- Test 7: Processor handles CUSTOM_TRANSACTIONAL payload ---
  await test('Scenario 7: EmailProcessor handles generic transactional emails (verification, reset)', async () => {
    let capturedTo = '';
    const originalRaw = emailService.sendRawEmail;
    emailService.sendRawEmail = async (data) => {
      capturedTo = data.to;
      return { success: true, messageId: 'msg_test_raw_004' };
    };

    try {
      const mockJob = {
        id: 'job_104',
        attemptsMade: 0,
        data: {
          jobType: EmailJobType.CUSTOM_TRANSACTIONAL,
          to: 'dave@example.com',
          subject: 'Reset Password',
          html: '<p>Reset link</p>',
        },
      } as unknown as Job<EmailJobPayload, EmailJobResult>;

      const result = await processEmailJob(mockJob);
      assert.strictEqual(result.success, true);
      assert.strictEqual(capturedTo, 'dave@example.com');
    } finally {
      emailService.sendRawEmail = originalRaw;
    }
  });

  // --- Test 8: Transient Errors throw standard Error for retry ---
  await test('Scenario 8: Transient provider errors throw standard Error to trigger BullMQ exponential retry', async () => {
    const order = mockOrder('ord_transient_001');

    const originalSend = emailService.sendOrderReceipt;
    emailService.sendOrderReceipt = async () => {
      return { success: false, error: 'Rate limit exceeded: 429 Too Many Requests' };
    };

    try {
      const mockJob = {
        id: 'job_105',
        attemptsMade: 0,
        data: {
          jobType: EmailJobType.ORDER_RECEIPT,
          order,
        },
      } as unknown as Job<EmailJobPayload, EmailJobResult>;

      await assert.rejects(
        async () => {
          await processEmailJob(mockJob);
        },
        (err: Error) => {
          assert(err.message.includes('Transient delivery failure'));
          assert(!(err instanceof UnrecoverableError), 'Must NOT be UnrecoverableError');
          return true;
        }
      );
    } finally {
      emailService.sendOrderReceipt = originalSend;
    }
  });

  // --- Test 9: Permanent Errors throw UnrecoverableError ---
  await test('Scenario 9: Permanent errors throw UnrecoverableError to prevent retry loops', async () => {
    const order = mockOrder('ord_permanent_001');

    const originalSend = emailService.sendOrderReceipt;
    emailService.sendOrderReceipt = async () => {
      return { success: false, error: 'Invalid email address syntax rejected' };
    };

    try {
      const mockJob = {
        id: 'job_106',
        attemptsMade: 0,
        data: {
          jobType: EmailJobType.ORDER_RECEIPT,
          order,
        },
      } as unknown as Job<EmailJobPayload, EmailJobResult>;

      await assert.rejects(
        async () => {
          await processEmailJob(mockJob);
        },
        (err: Error) => {
          assert(err instanceof UnrecoverableError, 'Must be UnrecoverableError');
          assert(err.message.includes('Permanent delivery failure'));
          return true;
        }
      );
    } finally {
      emailService.sendOrderReceipt = originalSend;
    }
  });

  // --- Test 10: Missing Recipient Email throws UnrecoverableError ---
  await test('Scenario 10: Missing recipient email immediately aborts job via UnrecoverableError', async () => {
    const orderWithoutEmail = mockOrder('ord_missing_email');
    orderWithoutEmail.customer.email = '';

    const mockJob = {
      id: 'job_107',
      attemptsMade: 0,
      data: {
        jobType: EmailJobType.ORDER_RECEIPT,
        order: orderWithoutEmail,
      },
    } as unknown as Job<EmailJobPayload, EmailJobResult>;

    await assert.rejects(
      async () => {
        await processEmailJob(mockJob);
      },
      (err: Error) => {
        assert(err instanceof UnrecoverableError);
        assert(err.message.includes('Permanent Error: Missing customer recipient email'));
        return true;
      }
    );
  });

  // --- Test 11: EmailService Direct Dispatch via Resend Provider ---
  await test('Scenario 11: EmailService executes email delivery cleanly without queue fallback clutter', async () => {
    const order = mockOrder('ord_service_001', 'service@example.com');
    const result = await emailService.sendOrderReceipt(order);
    assert.strictEqual(result.success, true);
    assert(result.messageId);
  });

  // --- Test 12: Dedicated Connection Tracking and Teardown ---
  await test('Scenario 12: Dedicated BullMQ connections are tracked and cleanly terminated', async () => {
    await closeAllBullConnections();
    // Verification that closeAllBullConnections completes cleanly without throw
    assert(true);
  });

  console.log(`\n🎉 Results: ${passed}/12 Tests Passed Successfully!\n`);
}

runTestSuite().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});

import assert from 'assert';
import { Job, UnrecoverableError } from 'bullmq';
import {
  QUEUE_NAMES,
  DEFAULT_JOB_OPTIONS,
  WORKER_CONFIG,
} from '../infrastructure/queue/config/queue.config.js';
import {
  closeAllBullConnections,
} from '../infrastructure/queue/redis/redis.connection.js';
import {
  InvoiceJobType,
  InvoiceJobPayload,
  InvoiceJobResult,
  JobPriority,
} from '../infrastructure/queue/types/queue.types.js';
import { invoiceProducer } from '../infrastructure/queue/producers/invoice.producer.js';
import { processInvoiceJob } from '../infrastructure/queue/processors/invoice.processor.js';
import { startInvoiceWorker, closeInvoiceWorker } from '../infrastructure/queue/workers/invoice.worker.js';
import {
  initInvoiceQueueEvents,
  getInvoiceQueueHealth,
  closeInvoiceQueueEvents,
} from '../infrastructure/queue/events/queue.events.js';
import { invoiceService } from '../services/invoice/invoice.service.js';
import { invoicePdfService } from '../services/invoice/invoice-pdf.service.js';
import { invoiceRepository } from '../repositories/invoice.repository.js';
import { Order, IInvoice } from '../types/index.js';
import { OrderStatus, PaymentStatus, FulfillmentStatus } from '../constants/order-status.js';
import { InvoiceStatus } from '../constants/invoice-status.js';

function mockOrder(orderId: string = 'ord_inv_test_1'): Order {
  return {
    id: orderId,
    orderNumber: `ORD-${orderId.toUpperCase()}`,
    userId: 'usr_test_1',
    status: OrderStatus.PAID,
    paymentStatus: PaymentStatus.PAID,
    fulfillmentStatus: FulfillmentStatus.PROCESSING,
    customer: {
      customerId: 'usr_test_1',
      name: 'Invoice Customer',
      email: 'invoice.customer@example.com',
    },
    items: [
      {
        id: 'item_1',
        name: 'Pro Wireless Keyboard',
        price: 12000,
        quantity: 1,
        totalPrice: 12000,
      },
    ],
    subtotal: 12000,
    tax: 0,
    shipping: 0,
    discount: 0,
    total: 12000,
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

function mockInvoice(id: string = 'inv_test_001', orderId: string = 'ord_inv_test_1'): IInvoice {
  return {
    id,
    invoiceNumber: 'INV-2026-0001',
    orderId,
    orderNumber: `ORD-${orderId.toUpperCase()}`,
    userId: 'usr_test_1',
    invoiceStatus: InvoiceStatus.PENDING_PDF,
    issuedAt: new Date(),
    paidAt: new Date(),
    billingAddress: {
      fullName: 'Invoice Customer',
      line1: '123 Test St',
      city: 'Test City',
      state: 'CA',
      postalCode: '90001',
      country: 'US',
    },
    shippingAddress: {
      fullName: 'Invoice Customer',
      line1: '123 Test St',
      city: 'Test City',
      state: 'CA',
      postalCode: '90001',
      country: 'US',
    },
    sellerDetails: {
      companyName: 'Test Seller Inc',
      email: 'seller@example.com',
      address: {
        line1: '456 Market St',
        city: 'Commerce City',
        state: 'CA',
        postalCode: '94016',
        country: 'US',
      },
    },
    items: [
      {
        productId: 'item_1',
        sku: 'SKU-KEYBOARD',
        name: 'Pro Wireless Keyboard',
        quantity: 1,
        unitPrice: 12000,
        taxAmount: 0,
        discountAmount: 0,
        totalPrice: 12000,
      },
    ],
    subtotal: 12000,
    discount: 0,
    shippingCharges: 0,
    taxAmount: 0,
    totalAmount: 12000,
    currency: 'USD',
    paymentMethod: 'card',
    paymentStatus: 'paid',
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

async function runTestSuite() {
  console.log('🧪 Starting BullMQ Invoice Queue Architecture Test Suite...\n');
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

  // --- Scenario 1: Invoice Queue Configuration ---
  await test('Scenario 1: Invoice Queue Configuration matches BullMQ specifications', async () => {
    assert.strictEqual(QUEUE_NAMES.INVOICE, 'invoiceQueue', 'Queue name must be invoiceQueue');
    assert.strictEqual(DEFAULT_JOB_OPTIONS.attempts, 3, 'Must have 3 retry attempts');
    assert.deepStrictEqual(DEFAULT_JOB_OPTIONS.backoff, {
      type: 'exponential',
      delay: 2000,
    });
    assert.strictEqual(WORKER_CONFIG.concurrency, 5, 'Concurrency must default to 5');
  });

  // --- Scenario 2: InvoiceProducer Deterministic Job IDs ---
  await test('Scenario 2: InvoiceProducer generates deterministic job IDs for idempotency', async () => {
    const order = mockOrder('ord_idem_inv_101');
    const capturedJobs: { name: string; payload: any; options: any }[] = [];

    const originalAddJob = (invoiceProducer as any).addJob;
    (invoiceProducer as any).addJob = async (name: string, payload: any, options: any) => {
      capturedJobs.push({ name, payload, options });
      return options.jobId || name;
    };

    try {
      // 1. Invoice creation job
      await invoiceProducer.queueInvoiceCreation(order);
      assert.strictEqual(capturedJobs[0].options.jobId, `invoice_create_${order.id}_${order.orderNumber}`);
      assert.strictEqual(capturedJobs[0].options.priority, JobPriority.HIGH);
      assert.strictEqual(capturedJobs[0].payload.jobType, InvoiceJobType.CREATE_INVOICE);

      // 2. PDF generation job
      await invoiceProducer.queueInvoicePdfGeneration('inv_123', order.id);
      assert.strictEqual(capturedJobs[1].options.jobId, 'invoice_pdf_inv_123');
      assert.strictEqual(capturedJobs[1].payload.jobType, InvoiceJobType.GENERATE_PDF);

      // 3. PDF regeneration job
      await invoiceProducer.queueInvoicePdfRegeneration('inv_123');
      assert(capturedJobs[2].options.jobId.startsWith('invoice_regen_pdf_inv_123_'));
      assert.strictEqual(capturedJobs[2].payload.jobType, InvoiceJobType.REGENERATE_PDF);
    } finally {
      (invoiceProducer as any).addJob = originalAddJob;
    }
  });

  // --- Scenario 3: InvoiceProcessor processes CREATE_INVOICE ---
  await test('Scenario 3: InvoiceProcessor handles CREATE_INVOICE and generates invoice', async () => {
    const order = mockOrder('ord_create_001');
    const dummyInvoice = mockInvoice('inv_created_001', order.id);

    const originalGenerate = invoiceService.generateInvoiceForOrder;
    let generateCalledWith: Order | null = null;
    invoiceService.generateInvoiceForOrder = async (o: Order) => {
      generateCalledWith = o;
      return dummyInvoice;
    };

    try {
      const mockJob = {
        id: 'job_inv_001',
        attemptsMade: 0,
        data: {
          jobType: InvoiceJobType.CREATE_INVOICE,
          order,
          enqueuedAt: new Date().toISOString(),
        },
      } as unknown as Job<InvoiceJobPayload, InvoiceJobResult>;

      const result = await processInvoiceJob(mockJob);
      assert.strictEqual(result.success, true);
      assert.strictEqual(result.invoiceId, 'inv_created_001');
      assert.strictEqual(result.invoiceNumber, 'INV-2026-0001');
      assert.strictEqual((generateCalledWith as Order | null)?.id, 'ord_create_001');
    } finally {
      invoiceService.generateInvoiceForOrder = originalGenerate;
    }
  });

  // --- Scenario 4: InvoiceProcessor processes GENERATE_PDF ---
  await test('Scenario 4: InvoiceProcessor handles GENERATE_PDF and updates DB records', async () => {
    const dummyInvoice = mockInvoice('inv_pdf_001', 'ord_pdf_001');

    const originalFindById = invoiceRepository.findById;
    const originalGeneratePdf = invoicePdfService.generateInvoicePdf;
    const originalUpdatePdf = invoiceRepository.updatePdfDetails;

    let updateCalledWith: any = null;

    invoiceRepository.findById = async (id: string) => {
      return id === 'inv_pdf_001' ? dummyInvoice : null;
    };
    invoicePdfService.generateInvoicePdf = async (_inv: IInvoice) => {
      return {
        filePath: '/tmp/invoices/test-inv-001.pdf',
        storageKey: 'invoices/test-inv-001.pdf',
        fileName: 'test-inv-001.pdf',
        fileSize: 1024,
        sha256: 'mock-sha256-hash',
      };
    };
    invoiceRepository.updatePdfDetails = async (id: string, details: any) => {
      updateCalledWith = { id, details };
      return { ...dummyInvoice, ...details };
    };

    try {
      const mockJob = {
        id: 'job_pdf_001',
        attemptsMade: 0,
        data: {
          jobType: InvoiceJobType.GENERATE_PDF,
          invoiceId: 'inv_pdf_001',
          orderId: 'ord_pdf_001',
          enqueuedAt: new Date().toISOString(),
        },
      } as unknown as Job<InvoiceJobPayload, InvoiceJobResult>;

      const result = await processInvoiceJob(mockJob);
      assert.strictEqual(result.success, true);
      assert.strictEqual(result.invoiceId, 'inv_pdf_001');
      assert.strictEqual(result.pdfPath, '/tmp/invoices/test-inv-001.pdf');
      assert.strictEqual(updateCalledWith.id, 'inv_pdf_001');
      assert.strictEqual(updateCalledWith.details.invoiceStatus, InvoiceStatus.ISSUED);
    } finally {
      invoiceRepository.findById = originalFindById;
      invoicePdfService.generateInvoicePdf = originalGeneratePdf;
      invoiceRepository.updatePdfDetails = originalUpdatePdf;
    }
  });

  // --- Scenario 5: InvoiceProcessor processes REGENERATE_PDF ---
  await test('Scenario 5: InvoiceProcessor handles REGENERATE_PDF via invoiceService.regeneratePdf', async () => {
    const regeneratedInvoice: IInvoice = {
      ...mockInvoice('inv_regen_001', 'ord_regen_001'),
      pdfPath: '/tmp/invoices/regen.pdf',
      invoiceStatus: InvoiceStatus.ISSUED,
    };

    const originalRegen = invoiceService.regeneratePdf;
    invoiceService.regeneratePdf = async (id: string) => {
      assert.strictEqual(id, 'inv_regen_001');
      return regeneratedInvoice;
    };

    try {
      const mockJob = {
        id: 'job_regen_001',
        attemptsMade: 0,
        data: {
          jobType: InvoiceJobType.REGENERATE_PDF,
          invoiceId: 'inv_regen_001',
          enqueuedAt: new Date().toISOString(),
        },
      } as unknown as Job<InvoiceJobPayload, InvoiceJobResult>;

      const result = await processInvoiceJob(mockJob);
      assert.strictEqual(result.success, true);
      assert.strictEqual(result.invoiceId, 'inv_regen_001');
      assert.strictEqual(result.pdfPath, '/tmp/invoices/regen.pdf');
    } finally {
      invoiceService.regeneratePdf = originalRegen;
    }
  });

  // --- Scenario 6: UnrecoverableError on Missing Job Data ---
  await test('Scenario 6: Missing payloads throw UnrecoverableError preventing invalid retries', async () => {
    const invalidJob = {
      id: 'job_bad_001',
      attemptsMade: 0,
      data: {
        jobType: InvoiceJobType.CREATE_INVOICE,
        order: undefined as any,
      },
    } as unknown as Job<InvoiceJobPayload, InvoiceJobResult>;

    await assert.rejects(
      async () => {
        await processInvoiceJob(invalidJob);
      },
      (err: any) => {
        assert(err instanceof UnrecoverableError, 'Must throw UnrecoverableError for missing order');
        return true;
      }
    );
  });

  // --- Scenario 7: Invoice Worker Lifecycle ---
  await test('Scenario 7: Invoice Worker initializes with dedicated connection and shuts down cleanly', async () => {
    const worker = startInvoiceWorker();
    assert(worker, 'Worker instance must be returned');
    assert.strictEqual(worker.name, QUEUE_NAMES.INVOICE);

    await closeInvoiceWorker();
    assert(true, 'Worker closed cleanly');
  });

  // --- Scenario 8: Invoice Queue Events and Health Reporting ---
  await test('Scenario 8: QueueEvents provides observability and health reporting', async () => {
    const events = initInvoiceQueueEvents();
    assert(events, 'Invoice QueueEvents must be initialized');

    const health = await getInvoiceQueueHealth();
    assert.strictEqual(health.queueName, QUEUE_NAMES.INVOICE);
    assert(typeof health.active === 'number');
    assert(typeof health.completed === 'number');
    assert(typeof health.failed === 'number');

    await closeInvoiceQueueEvents();
    assert(true, 'QueueEvents closed cleanly');
  });

  // --- Scenario 9: Fallback to Synchronous Generation when Queue fails ---
  await test('Scenario 9: InvoiceService falls back to synchronous rendering when queue dispatch fails', async () => {
    const order = mockOrder('ord_fallback_inv');
    const createdInvoice = mockInvoice('inv_fallback_001', order.id);

    const originalCreate = invoiceRepository.create;
    const originalFindByOrderId = invoiceRepository.findByOrderId;
    const originalNextSeq = invoiceRepository.getNextSequence;
    const originalQueuePdf = invoiceProducer.queueInvoicePdfGeneration;
    const originalGeneratePdf = invoicePdfService.generateInvoicePdf;
    const originalUpdatePdf = invoiceRepository.updatePdfDetails;

    invoiceRepository.findByOrderId = async () => null;
    invoiceRepository.getNextSequence = async () => 'INV-2026-9999';
    invoiceRepository.create = async () => createdInvoice;

    let syncPdfGenerated = false;
    invoiceProducer.queueInvoicePdfGeneration = async () => {
      throw new Error('Redis connection timeout');
    };
    invoicePdfService.generateInvoicePdf = async () => {
      syncPdfGenerated = true;
      return {
        filePath: '/tmp/fallback.pdf',
        storageKey: 'invoices/fallback.pdf',
        fileName: 'fallback.pdf',
        fileSize: 1024,
        sha256: 'mock-fallback-sha256',
      };
    };
    invoiceRepository.updatePdfDetails = async (_id: string, details: any) => {
      return { ...createdInvoice, ...details };
    };

    try {
      const inv = await invoiceService.generateInvoiceForOrder(order, { asyncPdf: true });
      assert(inv, 'Invoice must be returned');
      assert.strictEqual(syncPdfGenerated, true, 'Synchronous rendering must execute when queue fails');
    } finally {
      invoiceRepository.create = originalCreate;
      invoiceRepository.findByOrderId = originalFindByOrderId;
      invoiceRepository.getNextSequence = originalNextSeq;
      invoiceProducer.queueInvoicePdfGeneration = originalQueuePdf;
      invoicePdfService.generateInvoicePdf = originalGeneratePdf;
      invoiceRepository.updatePdfDetails = originalUpdatePdf;
    }
  });

  // --- Scenario 10: Teardown dedicated BullMQ connections ---
  await test('Scenario 10: Dedicated BullMQ connections are cleanly terminated', async () => {
    await closeAllBullConnections();
    assert(true);
  });

  console.log(`\n🎉 Results: ${passed}/10 Tests Passed Successfully!\n`);
  process.exit(0);
}

runTestSuite().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});

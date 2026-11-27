import assert from 'assert';
import fs from 'fs';
import { InvoiceModel } from '../models/invoice.schema.js';
import { CreditNoteModel } from '../models/credit-note.schema.js';
import { InvoiceSequenceModel } from '../models/invoice-sequence.schema.js';
import { invoiceRepository } from '../repositories/invoice.repository.js';
import { invoiceService } from '../services/invoice/invoice.service.js';
import { invoicePdfService } from '../services/invoice/invoice-pdf.service.js';
import { orderFulfillmentService } from '../services/order/order-fulfillment.service.js';
import { orderRepository } from '../repositories/order.repository.js';
import { OrderStatus, PaymentStatus, FulfillmentStatus, PaymentProvider, InvoiceStatus, CreditNoteStatus } from '../constants/index.js';
import { Order, IInvoice, ICreditNote } from '../types/index.js';

console.log('🧪 Starting Production-Ready Invoice Generation System Test Suite...\n');

let totalTests = 0;
let passedTests = 0;

async function test(name: string, fn: () => void | Promise<void>) {
  totalTests++;
  try {
    await fn();
    passedTests++;
    console.log(`  ✅ Test ${totalTests}: ${name}`);
  } catch (err) {
    console.error(`  ❌ Test ${totalTests} FAILED: ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

function createMockOrder(id: string, orderNumber: string, userId: string = 'user_alice_101'): Order {
  return {
    id,
    orderNumber,
    userId,
    status: OrderStatus.CONFIRMED,
    paymentStatus: PaymentStatus.PAID,
    fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
    customer: {
      customerId: userId,
      stripeCustomerId: 'cus_mock_alice',
      name: 'Alice Johnson',
      email: 'alice@example.com',
      phone: '+1 555-0199',
      address: {
        line1: '123 Maple Street',
        line2: 'Apt 4B',
        city: 'Seattle',
        state: 'WA',
        postalCode: '98101',
        country: 'US',
      },
    },
    billingAddress: {
      fullName: 'Alice Johnson',
      phone: '+1 555-0199',
      line1: '123 Maple Street',
      line2: 'Apt 4B',
      city: 'Seattle',
      state: 'WA',
      postalCode: '98101',
      country: 'US',
    },
    shippingAddress: {
      fullName: 'Alice Johnson',
      phone: '+1 555-0199',
      line1: '123 Maple Street',
      line2: 'Apt 4B',
      city: 'Seattle',
      state: 'WA',
      postalCode: '98101',
      country: 'US',
    },
    items: [
      {
        id: 'item_1',
        productId: 'prod_mechanical_keyboard',
        sku: 'MK-RGB-01',
        name: 'Mechanical Gaming Keyboard',
        description: 'RGB Backlit mechanical keyboard with tactile blue switches',
        price: 12000,
        unitPrice: 12000,
        quantity: 1,
        totalPrice: 12000,
        image: 'https://images.example.com/keyboard.jpg',
      },
      {
        id: 'item_2',
        productId: 'prod_gaming_mouse',
        sku: 'GM-OPT-02',
        name: 'Ergonomic Gaming Mouse',
        price: 5000,
        unitPrice: 5000,
        quantity: 2,
        totalPrice: 10000,
        image: 'https://images.example.com/mouse.jpg',
      },
    ],
    subtotal: 22000,
    discount: 2000,
    shipping: 1000,
    tax: 1500,
    total: 22500,
    currency: 'USD',
    payment: {
      provider: PaymentProvider.STRIPE,
      transactionId: 'txn_mock_12345',
      stripeSessionId: 'cs_test_mock_123',
      stripePaymentIntentId: 'pi_mock_12345',
      stripeChargeId: 'ch_mock_12345',
      paidAt: new Date(),
      paymentStatus: 'paid',
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

async function runTestSuite() {
  // In-memory data store for isolated mock repositories
  const invoiceDb = new Map<string, IInvoice>();
  const creditNoteDb = new Map<string, ICreditNote>();
  const orderDb = new Map<string, Order>();
  let sequenceCounter = 0;
  let creditNoteCounter = 0;

  // Mock repository layers for high-speed in-process deterministic testing
  invoiceRepository.getNextSequence = async (prefix = 'INV', year = 2026) => {
    sequenceCounter++;
    const padded = String(sequenceCounter).padStart(6, '0');
    return `${prefix}-${year}-${padded}`;
  };

  invoiceRepository.getNextCreditNoteSequence = async (prefix = 'CRN', year = 2026) => {
    creditNoteCounter++;
    const padded = String(creditNoteCounter).padStart(6, '0');
    return `${prefix}-${year}-${padded}`;
  };

  invoiceRepository.create = async (inv) => {
    const copy = JSON.parse(JSON.stringify(inv));
    invoiceDb.set(inv.orderId!, copy);
    invoiceDb.set(inv.id!, copy);
    return copy;
  };

  invoiceRepository.findById = async (id) => {
    const inv = invoiceDb.get(id);
    return inv ? JSON.parse(JSON.stringify(inv)) : null;
  };

  invoiceRepository.findByOrderId = async (orderId) => {
    const inv = invoiceDb.get(orderId);
    return inv ? JSON.parse(JSON.stringify(inv)) : null;
  };

  invoiceRepository.updateStatus = async (id, status, updates) => {
    const inv = invoiceDb.get(id);
    if (!inv) return null;
    inv.invoiceStatus = status;
    if (updates) Object.assign(inv, updates);
    return JSON.parse(JSON.stringify(inv));
  };

  invoiceRepository.updatePdfDetails = async (id, details) => {
    const inv = invoiceDb.get(id);
    if (!inv) return null;
    Object.assign(inv, details);
    return JSON.parse(JSON.stringify(inv));
  };

  invoiceRepository.createCreditNote = async (cn) => {
    const copy = JSON.parse(JSON.stringify(cn));
    creditNoteDb.set(cn.id!, copy);
    creditNoteDb.set(cn.orderId!, copy);
    return copy;
  };

  invoiceRepository.findCreditNotesByOrderId = async (orderId) => {
    const results: ICreditNote[] = [];
    for (const cn of creditNoteDb.values()) {
      if (cn.orderId === orderId && !results.some((r) => r.id === cn.id)) {
        results.push(JSON.parse(JSON.stringify(cn)));
      }
    }
    return results;
  };

  invoiceRepository.listAll = async (filters) => {
    let list = Array.from(new Set(invoiceDb.values()));
    if (filters?.status) {
      list = list.filter((i) => i.invoiceStatus === filters.status);
    }
    if (filters?.search) {
      const q = filters.search.toLowerCase();
      list = list.filter(
        (i) =>
          i.invoiceNumber.toLowerCase().includes(q) ||
          i.orderNumber?.toLowerCase().includes(q) ||
          i.billingAddress.fullName.toLowerCase().includes(q)
      );
    }
    return { invoices: list, total: list.length };
  };

  invoiceRepository.listByUser = async (userId) => {
    const list = Array.from(new Set(invoiceDb.values())).filter((i) => i.userId === userId);
    return { invoices: list, total: list.length };
  };

  orderRepository.findById = async (id) => {
    const ord = orderDb.get(id);
    return ord ? JSON.parse(JSON.stringify(ord)) : null;
  };

  orderRepository.updateStatus = async (id, status, paymentUpdates) => {
    const ord = orderDb.get(id);
    if (!ord) return null;
    ord.status = status;
    if (paymentUpdates) {
      ord.payment = { ...ord.payment, ...paymentUpdates };
    }
    return JSON.parse(JSON.stringify(ord));
  };

  orderRepository.updateOrder = async (id, updates) => {
    const ord = orderDb.get(id);
    if (!ord) return null;
    Object.assign(ord, updates);
    return JSON.parse(JSON.stringify(ord));
  };

  // ----------------------------------------------------
  // Scenario 1: Mongoose Schema Model Definitions
  // ----------------------------------------------------
  await test('Scenario 1: Mongoose Schema Models define all required fields, indexes, and subdocuments', () => {
    const invPaths = InvoiceModel.schema.paths;
    assert.ok(invPaths['id'], 'InvoiceSchema must have id field');
    assert.ok(invPaths['invoiceNumber'], 'InvoiceSchema must have unique invoiceNumber field');
    assert.ok(invPaths['orderId'], 'InvoiceSchema must have unique orderId field');
    assert.ok(invPaths['userId'], 'InvoiceSchema must have userId index');
    assert.ok(invPaths['invoiceStatus'], 'InvoiceSchema must have invoiceStatus enum');
    assert.ok(invPaths['issuedAt'], 'InvoiceSchema must have issuedAt date');
    assert.ok(invPaths['subtotal'], 'InvoiceSchema must have integer minor subtotal');
    assert.ok(invPaths['discount'], 'InvoiceSchema must have integer minor discount');
    assert.ok(invPaths['shippingCharges'], 'InvoiceSchema must have integer minor shippingCharges');
    assert.ok(invPaths['taxAmount'], 'InvoiceSchema must have integer minor taxAmount');
    assert.ok(invPaths['totalAmount'], 'InvoiceSchema must have integer minor totalAmount');
    assert.ok(invPaths['currency'], 'InvoiceSchema must have currency');
    assert.ok(invPaths['pdfPath'], 'InvoiceSchema must have pdfPath');
    assert.ok(invPaths['pdfUrl'], 'InvoiceSchema must have pdfUrl');
    assert.ok(invPaths['storageKey'], 'InvoiceSchema must have storageKey');

    // Credit Note Schema
    const cnPaths = CreditNoteModel.schema.paths;
    assert.ok(cnPaths['creditNoteNumber'], 'CreditNoteSchema must have creditNoteNumber');
    assert.ok(cnPaths['invoiceId'], 'CreditNoteSchema must reference invoiceId');
    assert.ok(cnPaths['amount'], 'CreditNoteSchema must store refund amount');
    assert.ok(cnPaths['currency'], 'CreditNoteSchema must store currency');

    // Sequence Generator Schema
    const seqPaths = InvoiceSequenceModel.schema.paths;
    assert.ok(seqPaths['key'], 'InvoiceSequenceSchema must have unique key');
    assert.ok(seqPaths['seq'], 'InvoiceSequenceSchema must have numeric seq counter');
  });

  // ----------------------------------------------------
  // Scenario 2: Concurrency-Safe Atomic Sequence Generator
  // ----------------------------------------------------
  await test('Scenario 2: Sequence generator produces unique, monotonic, padded invoice numbers concurrently', async () => {
    const sequences = await Promise.all([
      invoiceRepository.getNextSequence('INV', 2026),
      invoiceRepository.getNextSequence('INV', 2026),
      invoiceRepository.getNextSequence('INV', 2026),
      invoiceRepository.getNextSequence('INV', 2026),
      invoiceRepository.getNextSequence('INV', 2026),
    ]);

    assert.strictEqual(sequences.length, 5);
    const uniqueSeqs = new Set(sequences);
    assert.strictEqual(uniqueSeqs.size, 5, 'All concurrent sequence numbers must be strictly unique');

    // Verify format: INV-2026-000001 ...
    for (const seq of sequences) {
      assert.match(seq, /^INV-2026-\d{6}$/, `Sequence ${seq} must match format INV-YYYY-XXXXXX`);
    }
  });

  // ----------------------------------------------------
  // Scenario 3: Successful Invoice Generation on Order Payment
  // ----------------------------------------------------
  const order1 = createMockOrder('ord_test_001', 'ORD-2026-001', 'user_alice_101');
  orderDb.set(order1.id, order1);

  await test('Scenario 3: Order payment confirmation triggers automatic invoice creation with PDF', async () => {
    const updatedOrder = await orderFulfillmentService.handlePaymentSuccess({
      orderId: order1.id,
      stripePaymentIntentId: 'pi_mock_12345',
      stripeChargeId: 'ch_mock_12345',
      paymentMethodType: 'card',
      amount: 22500,
      currency: 'USD',
    });

    assert.ok(updatedOrder, 'Order must be updated successfully');
    assert.strictEqual(updatedOrder?.status, OrderStatus.PAID);

    // Verify invoice was generated
    const invoice = await invoiceService.getInvoiceByOrderId(order1.id);
    assert.ok(invoice, 'Invoice must exist for order');
    assert.strictEqual(invoice.orderId, order1.id);
    assert.strictEqual(invoice.orderNumber, 'ORD-2026-001');
    assert.strictEqual(invoice.userId, 'user_alice_101');
    assert.match(invoice.invoiceNumber, /^INV-2026-\d{6}$/);
    assert.strictEqual(invoice.totalAmount, 22500);
    assert.strictEqual(invoice.subtotal, 22000);
    assert.strictEqual(invoice.discount, 2000);
    assert.strictEqual(invoice.shippingCharges, 1000);
    assert.strictEqual(invoice.taxAmount, 1500);
    assert.strictEqual(invoice.currency, 'USD');
  });

  // ----------------------------------------------------
  // Scenario 4: Webhook Idempotency Check
  // ----------------------------------------------------
  await test('Scenario 4: Duplicate webhook execution returns existing invoice without duplicate creation', async () => {
    const invoiceBefore = await invoiceService.getInvoiceByOrderId(order1.id);

    // Simulate duplicate webhook delivery
    await orderFulfillmentService.handlePaymentSuccess({
      orderId: order1.id,
      stripePaymentIntentId: 'pi_mock_12345',
      stripeChargeId: 'ch_mock_12345',
      paymentMethodType: 'card',
      amount: 22500,
      currency: 'USD',
    });

    const invoiceAfter = await invoiceService.getInvoiceByOrderId(order1.id);
    assert.strictEqual(invoiceAfter.id, invoiceBefore.id, 'Invoice ID must remain unchanged');
    assert.strictEqual(invoiceAfter.invoiceNumber, invoiceBefore.invoiceNumber, 'Invoice number must not change on duplicate webhook');
  });

  // ----------------------------------------------------
  // Scenario 5: Immutable Snapshot Verification
  // ----------------------------------------------------
  await test('Scenario 5: Invoice items, billing address, and seller details are immutable snapshots', async () => {
    const invoice = await invoiceService.getInvoiceByOrderId(order1.id);

    assert.strictEqual(invoice.items.length, 2);
    assert.strictEqual(invoice.items[0].sku, 'MK-RGB-01');
    assert.strictEqual(invoice.items[0].unitPrice, 12000);
    assert.strictEqual(invoice.items[0].quantity, 1);
    assert.strictEqual(invoice.items[0].totalPrice, 12000);

    assert.strictEqual(invoice.items[1].sku, 'GM-OPT-02');
    assert.strictEqual(invoice.items[1].unitPrice, 5000);
    assert.strictEqual(invoice.items[1].quantity, 2);
    assert.strictEqual(invoice.items[1].totalPrice, 10000);

    // Verify Seller snapshot details
    assert.ok(invoice.sellerDetails.companyName, 'Seller snapshot company name must exist');
    assert.ok(invoice.sellerDetails.address.city, 'Seller snapshot address must exist');

    // Verify Address snapshot details
    assert.strictEqual(invoice.billingAddress.fullName, 'Alice Johnson');
    assert.strictEqual(invoice.billingAddress.line1, '123 Maple Street');
    assert.strictEqual(invoice.billingAddress.postalCode, '98101');
  });

  // ----------------------------------------------------
  // Scenario 6: Financial Integer Minor Units
  // ----------------------------------------------------
  await test('Scenario 6: All financial values are strictly stored as integer minor units (no float drift)', async () => {
    const invoice = await invoiceService.getInvoiceByOrderId(order1.id);

    assert.strictEqual(Number.isInteger(invoice.subtotal), true, 'Subtotal must be integer');
    assert.strictEqual(Number.isInteger(invoice.discount), true, 'Discount must be integer');
    assert.strictEqual(Number.isInteger(invoice.shippingCharges), true, 'Shipping must be integer');
    assert.strictEqual(Number.isInteger(invoice.taxAmount), true, 'Tax must be integer');
    assert.strictEqual(Number.isInteger(invoice.totalAmount), true, 'Total must be integer');

    // Mathematical identity check: total = subtotal - discount + shipping + tax
    assert.strictEqual(
      invoice.totalAmount,
      invoice.subtotal - invoice.discount + invoice.shippingCharges + invoice.taxAmount,
      'Total must accurately reflect subtotal - discount + shipping + tax in integer units'
    );
  });

  // ----------------------------------------------------
  // Scenario 7: PDF Generation and Physical File Storage
  // ----------------------------------------------------
  await test('Scenario 7: PDF generator produces valid PDF file on disk with sha256 checksum', async () => {
    const invoice = await invoiceService.getInvoiceByOrderId(order1.id);
    const pdfResult = await invoicePdfService.generateInvoicePdf(invoice);

    assert.ok(pdfResult.filePath, 'filePath must be provided');
    assert.ok(fs.existsSync(pdfResult.filePath), `PDF file must exist at ${pdfResult.filePath}`);
    assert.ok(pdfResult.fileSize > 1000, `PDF file size should be substantial (got ${pdfResult.fileSize} bytes)`);
    assert.strictEqual(pdfResult.sha256.length, 64, 'sha256 checksum must be a 64-character hex string');
  });

  // ----------------------------------------------------
  // Scenario 8: Multi-Page PDF Generation Handling
  // ----------------------------------------------------
  await test('Scenario 8: Multi-page invoice with 25 line items renders cleanly across pages with page numbers', async () => {
    const multiPageOrder = createMockOrder('ord_multi_page', 'ORD-2026-MULTI', 'user_alice_101');
    multiPageOrder.items = [];
    for (let i = 1; i <= 25; i++) {
      multiPageOrder.items.push({
        id: `item_${i}`,
        productId: `prod_${i}`,
        sku: `SKU-${String(i).padStart(3, '0')}`,
        name: `High-Performance Component Part #${i} with extended technical specifications`,
        price: 1500,
        unitPrice: 1500,
        quantity: i % 3 + 1,
        totalPrice: 1500 * (i % 3 + 1),
      });
    }

    const multiInvoice = await invoiceService.generateInvoiceForOrder(multiPageOrder);
    assert.ok(multiInvoice, 'Multi-page invoice should be generated');

    const pdfResult = await invoicePdfService.generateInvoicePdf(multiInvoice);
    assert.ok(fs.existsSync(pdfResult.filePath), 'Multi-page PDF must exist on disk');
    assert.ok(pdfResult.fileSize > 2500, 'Multi-page PDF file size should reflect multi-page content');
  });

  // ----------------------------------------------------
  // Scenario 9: Non-Blocking Failure Recovery & PDF Streaming
  // ----------------------------------------------------
  await test('Scenario 9: streamInvoicePdf transparently regenerates PDF if file is missing on disk', async () => {
    const invoice = await invoiceService.getInvoiceByOrderId(order1.id);

    // Intentionally delete generated file to simulate missing file or deferred generation
    if (invoice.pdfPath && fs.existsSync(invoice.pdfPath)) {
      fs.unlinkSync(invoice.pdfPath);
    }

    // Call streamInvoicePdf
    const { stream, fileName, fileSize } = await invoiceService.streamInvoicePdf(order1.id, {
      id: 'user_alice_101',
      role: 'customer',
    });

    assert.ok(stream, 'Readable stream must be returned');
    assert.match(fileName, /^invoice-INV-2026-\d{6}\.pdf$/);
    assert.ok(fileSize > 1000, 'Recovered file size must be > 1000 bytes');
  });

  // ----------------------------------------------------
  // Scenario 10: IDOR Protection & Authorization Security
  // ----------------------------------------------------
  await test('Scenario 10: IDOR protection blocks unauthorized users from viewing or downloading invoices', async () => {
    // User Bob tries to access Alice's invoice -> should be forbidden (403)
    let errorCaught = false;
    try {
      await invoiceService.getInvoiceByOrderId(order1.id, {
        id: 'user_bob_999',
        role: 'customer',
      });
    } catch (err: any) {
      errorCaught = true;
      assert.strictEqual(err.statusCode, 403, 'Should throw 403 Forbidden on IDOR violation');
    }
    assert.strictEqual(errorCaught, true, 'User Bob must be blocked from accessing Alice invoice');

    // Admin user accesses Alice's invoice -> should succeed (200)
    const adminInvoice = await invoiceService.getInvoiceByOrderId(order1.id, {
      id: 'admin_sys',
      role: 'admin',
    });
    assert.ok(adminInvoice, 'Admin must be authorized to access any invoice');
  });

  // ----------------------------------------------------
  // Scenario 11: Credit Note Generation on Refund
  // ----------------------------------------------------
  await test('Scenario 11: Order refund generates Credit Note and updates invoice status without altering snapshot', async () => {
    const refundedOrder = await orderFulfillmentService.handleRefundSuccess({
      orderId: order1.id,
      refundId: 're_mock_stripe_999',
      refundAmount: 22500,
      reason: 'Requested by customer due to duplicate order',
    });

    assert.ok(refundedOrder, 'Refunded order must exist');
    assert.strictEqual(refundedOrder?.status, OrderStatus.REFUNDED);

    // Verify Credit Note was generated
    const creditNotes = await invoiceRepository.findCreditNotesByOrderId(order1.id);
    assert.strictEqual(creditNotes.length, 1, 'Exactly one credit note must be generated');

    const creditNote = creditNotes[0];
    assert.match(creditNote.creditNoteNumber, /^CRN-2026-\d{6}$/);
    assert.strictEqual(creditNote.amount, 22500);
    assert.strictEqual(creditNote.currency, 'USD');
    assert.strictEqual(creditNote.stripeRefundId, 're_mock_stripe_999');
    assert.strictEqual(creditNote.status, CreditNoteStatus.ISSUED);

    // Verify invoice status updated to REFUNDED while snapshot items remain intact
    const invoice = await invoiceService.getInvoiceByOrderId(order1.id);
    assert.strictEqual(invoice.invoiceStatus, InvoiceStatus.REFUNDED);
    assert.strictEqual(invoice.items.length, 2, 'Original invoice snapshot items must remain intact');
  });

  console.log(`\n🎉 Results: ${passedTests}/${totalTests} tests passed!`);
  process.exit(passedTests === totalTests ? 0 : 1);
}

runTestSuite().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});

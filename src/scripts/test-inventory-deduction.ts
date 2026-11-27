import assert from 'assert';
import { orderService } from '../services/order.service.js';
import { orderRepository } from '../repositories/order.repository.js';
import { productService } from '../services/product.service.js';
import { productRepository } from '../repositories/product.repository.js';
import { emailProducer } from '../infrastructure/queue/producers/email.producer.js';
import { invoiceService } from '../services/invoice/invoice.service.js';
import { OrderStatus, PaymentStatus, FulfillmentStatus } from '../constants/order-status.js';
import { Order } from '../types/index.js';

console.log('🧪 Starting Inventory Stock Deduction & Lifecycle Test Suite...\n');

let passedTests = 0;
let totalTests = 0;

async function test(name: string, fn: () => Promise<void>) {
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

// In-memory store for test orders
const mockOrders = new Map<string, Order>();

orderRepository.findById = async (id: string) => {
  return mockOrders.get(id) || null;
};

orderRepository.findByStripeSessionId = async (sessionId: string) => {
  for (const ord of mockOrders.values()) {
    if (ord.payment?.stripeSessionId === sessionId) return ord;
  }
  return null;
};

orderRepository.findByPaymentIntentId = async (piId: string) => {
  for (const ord of mockOrders.values()) {
    if (ord.payment?.stripePaymentIntentId === piId) return ord;
  }
  return null;
};

orderRepository.updateOrder = async (id: string, updateData: Partial<Order>) => {
  const existing = mockOrders.get(id);
  if (!existing) return null;
  const updated = { ...existing, ...updateData, updatedAt: new Date() };
  mockOrders.set(id, updated);
  return updated;
};

orderRepository.updateStatus = async (id: string, status: OrderStatus, paymentUpdates?: Partial<Order['payment']>) => {
  const existing = mockOrders.get(id);
  if (!existing) return null;
  const updated = {
    ...existing,
    status,
    payment: { ...existing.payment, ...paymentUpdates },
    updatedAt: new Date(),
  };
  mockOrders.set(id, updated);
  return updated;
};

// Suppress external background workers in unit tests
emailProducer.sendOrderReceipt = async () => 'mock_job_receipt';
emailProducer.sendPaymentFailureAlert = async () => 'mock_job_fail';
emailProducer.sendRefundConfirmation = async () => 'mock_job_refund';
invoiceService.generateInvoiceForOrder = async () => ({} as any);
invoiceService.generateCreditNoteForRefund = async () => ({} as any);

function createTestOrder(id: string, productId: string, quantity: number, price: number): Order {
  const subtotal = price * quantity;
  return {
    id,
    orderNumber: `ORD-${id}`,
    userId: 'usr_test_shopper_1',
    status: OrderStatus.PENDING,
    paymentStatus: PaymentStatus.PENDING,
    fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
    subtotal,
    tax: 0,
    shipping: 0,
    total: subtotal,
    currency: 'USD',
    customer: {
      customerId: 'usr_test_shopper_1',
      stripeCustomerId: 'cus_test_shopper_1',
      name: 'Sarah Connor',
      email: 'sarah@example.com',
    },
    items: [
      {
        id: `item_${productId}`,
        productId,
        name: 'Test Product',
        price,
        unitPrice: price,
        quantity,
        totalPrice: price * quantity,
      },
    ],
    payment: {
      provider: 'stripe' as any,
      stripeSessionId: `cs_${id}`,
      stripePaymentIntentId: `pi_${id}`,
      paymentStatus: 'unpaid',
      attempt: 1,
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

async function runAll() {
  await productRepository.seedInitialCatalog();

  // Test 1: Verify Initial Catalog and Stock Levels
  await test('Scenario 1: Initial Product Catalog is seeded with correct stock counts', async () => {
    const products = await productService.getAllProducts();
    assert(products.length >= 10, 'Catalog should contain at least 10 products');

    const sonyHeadphones = await productService.getProductById('prod_amz_sony_wh1000');
    assert(sonyHeadphones, 'Sony WH-1000XM5 should exist in catalog');
    assert.strictEqual(sonyHeadphones.stockCount, 4, 'Initial stock for Sony headphones should be 4');
    assert.strictEqual(sonyHeadphones.inStock, true, 'Sony headphones should be in stock');

    const airpods = await productService.getProductById('prod_amz_airpods');
    assert(airpods, 'AirPods should exist in catalog');
    assert(airpods.stockCount >= 20, 'AirPods should have sufficient stock');
  });

  // Test 2: Check Availability Validation
  await test('Scenario 2: Stock availability check correctly detects sufficient vs insufficient stock', async () => {
    // Check 2 units of Sony headphones (available: 4)
    const canBuy2 = await productService.checkAvailability([
      { productId: 'prod_amz_sony_wh1000', quantity: 2 },
    ]);
    assert.strictEqual(canBuy2.available, true, 'Should be available for quantity 2');
    assert.strictEqual(canBuy2.outOfStockItems.length, 0);

    // Check 10 units of Sony headphones (available: 4)
    const canBuy10 = await productService.checkAvailability([
      { productId: 'prod_amz_sony_wh1000', quantity: 10 },
    ]);
    assert.strictEqual(canBuy10.available, false, 'Should be unavailable for quantity 10');
    assert.strictEqual(canBuy10.outOfStockItems.length, 1);
    assert.strictEqual(canBuy10.outOfStockItems[0].productId, 'prod_amz_sony_wh1000');
    assert.strictEqual(canBuy10.outOfStockItems[0].available, 4);
    assert.strictEqual(canBuy10.outOfStockItems[0].requested, 10);
  });

  // Test 3: Deduct Stock on Payment Success
  await test('Scenario 3: Atomic stock deduction reduces item quantity when order payment succeeds', async () => {
    const initialProduct = await productService.getProductById('prod_amz_sony_wh1000');
    const initialStock = initialProduct!.stockCount; // 4

    const order1 = createTestOrder('ord_stock_001', 'prod_amz_sony_wh1000', 2, 34800);
    mockOrders.set(order1.id, order1);

    const paidOrder = await orderService.handlePaymentSuccess({
      orderId: order1.id,
      stripeChargeId: 'ch_test_stock_001',
      stripeSessionId: order1.payment.stripeSessionId,
      amount: order1.total,
    });

    assert(paidOrder, 'Payment success should return updated order');
    assert.strictEqual(paidOrder.status, OrderStatus.PAID);

    const updatedProduct = await productService.getProductById('prod_amz_sony_wh1000');
    assert(updatedProduct, 'Product should be found');
    assert.strictEqual(
      updatedProduct.stockCount,
      initialStock - 2,
      `Stock should be deducted from ${initialStock} to ${initialStock - 2}`
    );
    assert.strictEqual(updatedProduct.stockCount, 2);
    assert.strictEqual(updatedProduct.inStock, true);
  });

  // Test 4: Idempotency Protection
  await test('Scenario 4: Idempotent payment webhook call does not deduct stock a second time', async () => {
    const beforeStock = (await productService.getProductById('prod_amz_sony_wh1000'))!.stockCount;

    // Trigger duplicate webhook for same already PAID order
    await orderService.handlePaymentSuccess({
      orderId: 'ord_stock_001',
      stripeChargeId: 'ch_test_stock_001',
    });

    const afterStock = (await productService.getProductById('prod_amz_sony_wh1000'))!.stockCount;
    assert.strictEqual(
      afterStock,
      beforeStock,
      'Duplicate payment confirmation must NOT deduct stock again'
    );
  });

  // Test 5: Out of Stock Transition
  await test('Scenario 5: Deducting remaining stock sets stockCount to 0 and inStock to false', async () => {
    // Current stock is 2. Order the remaining 2 units.
    const order2 = createTestOrder('ord_stock_002', 'prod_amz_sony_wh1000', 2, 34800);
    mockOrders.set(order2.id, order2);

    await orderService.handlePaymentSuccess({
      orderId: order2.id,
      stripeChargeId: 'ch_test_stock_002',
      stripeSessionId: order2.payment.stripeSessionId,
    });

    const depletedProduct = await productService.getProductById('prod_amz_sony_wh1000');
    assert(depletedProduct, 'Product should exist');
    assert.strictEqual(depletedProduct.stockCount, 0, 'Stock count should be exactly 0');
    assert.strictEqual(depletedProduct.inStock, false, 'inStock flag should transition to false');

    // Attempting to checkout when stock is 0 should fail pre-checkout check
    const availability = await productService.checkAvailability([
      { productId: 'prod_amz_sony_wh1000', quantity: 1 },
    ]);
    assert.strictEqual(availability.available, false, 'Cannot buy out-of-stock item');
  });

  // Test 6: Refund Restores Stock
  await test('Scenario 6: Order refund restores stock and sets inStock back to true', async () => {
    // Currently stock is 0, inStock is false.
    // Refund order2 (which purchased 2 units)
    const refundedOrder = await orderService.handleRefundSuccess({
      orderId: 'ord_stock_002',
      refundId: 'ref_test_stock_002',
      refundAmount: 69600,
      reason: 'Customer return',
    });

    assert(refundedOrder, 'Refund should return updated order');
    assert.strictEqual(refundedOrder.status, OrderStatus.REFUNDED);

    const restoredProduct = await productService.getProductById('prod_amz_sony_wh1000');
    assert(restoredProduct, 'Product should exist');
    assert.strictEqual(restoredProduct.stockCount, 2, 'Stock count should be restored to 2');
    assert.strictEqual(restoredProduct.inStock, true, 'inStock flag should be restored to true');
  });

  // Test 7: Multi-Item Order Stock Deduction
  await test('Scenario 7: Multi-item order simultaneously and atomically deducts stock across multiple products', async () => {
    const airpodsInitial = (await productService.getProductById('prod_amz_airpods'))!.stockCount;
    const cameraInitial = (await productService.getProductById('prod_amz_sony_camera'))!.stockCount; // 3

    const multiItemOrder: Order = {
      id: 'ord_multi_stock_001',
      orderNumber: 'ORD-MULTI-001',
      userId: 'usr_test_shopper_2',
      status: OrderStatus.PENDING,
      paymentStatus: PaymentStatus.PENDING,
      fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
      subtotal: 19999 * 3 + 89800 * 2,
      tax: 0,
      shipping: 0,
      total: 19999 * 3 + 89800 * 2,
      currency: 'USD',
      customer: {
        name: 'John Connor',
        email: 'john.connor@example.com',
      },
      items: [
        {
          id: 'item_airpods',
          productId: 'prod_amz_airpods',
          name: 'AirPods Pro',
          price: 19999,
          unitPrice: 19999,
          quantity: 3,
          totalPrice: 19999 * 3,
        },
        {
          id: 'item_camera',
          productId: 'prod_amz_sony_camera',
          name: 'Sony Camera',
          price: 89800,
          unitPrice: 89800,
          quantity: 2,
          totalPrice: 89800 * 2,
        },
      ],
      payment: {
        provider: 'stripe' as any,
        stripeSessionId: 'cs_multi_001',
        paymentStatus: 'unpaid',
        attempt: 1,
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    mockOrders.set(multiItemOrder.id, multiItemOrder);

    await orderService.handlePaymentSuccess({
      orderId: multiItemOrder.id,
      stripeChargeId: 'ch_multi_001',
    });

    const airpodsUpdated = await productService.getProductById('prod_amz_airpods');
    const cameraUpdated = await productService.getProductById('prod_amz_sony_camera');

    assert.strictEqual(airpodsUpdated!.stockCount, airpodsInitial - 3, 'AirPods stock deducted by 3');
    assert.strictEqual(cameraUpdated!.stockCount, cameraInitial - 2, 'Camera stock deducted by 2');
    assert.strictEqual(cameraUpdated!.stockCount, 1, 'Camera remaining stock is 1');
    assert.strictEqual(cameraUpdated!.inStock, true);
  });

  console.log(`\n======================================================`);
  console.log(`📊 Inventory Stock Deduction Test Summary:`);
  console.log(`   Passed: ${passedTests}/${totalTests}`);
  console.log(`   Failed: ${totalTests - passedTests}/${totalTests}`);
  console.log(`======================================================\n`);

  if (passedTests !== totalTests) {
    process.exit(1);
  }
}

runAll().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});

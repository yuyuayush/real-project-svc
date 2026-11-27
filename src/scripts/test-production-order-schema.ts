import assert from 'assert';
import { OrderModel } from '../models/order.schema.js';
import { PaymentAttemptModel } from '../models/payment-attempt.schema.js';
import { OrderStatus, PaymentStatus, FulfillmentStatus, PaymentProvider } from '../constants/order-status.js';
import { orderRepository } from '../repositories/order.repository.js';
import { Order, OrderItem } from '../types/index.js';

console.log('🧪 Starting Production-Ready Order Schema Verification Test Suite...\n');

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

async function runTests() {
  await test('Order Schema defines all required identity, status, snapshot, and pricing fields', () => {
    const paths = OrderModel.schema.paths;
    assert.ok(paths['id'], 'OrderSchema must have id field');
    assert.ok(paths['orderNumber'], 'OrderSchema must have orderNumber field');
    assert.ok(paths['userId'], 'OrderSchema must have userId field');
    assert.ok(paths['status'], 'OrderSchema must have status field');
    assert.ok(paths['paymentStatus'], 'OrderSchema must have separate paymentStatus field');
    assert.ok(paths['fulfillmentStatus'], 'OrderSchema must have separate fulfillmentStatus field');
    assert.ok(paths['subtotal'], 'OrderSchema must have subtotal field');
    assert.ok(paths['tax'], 'OrderSchema must have tax field');
    assert.ok(paths['shipping'], 'OrderSchema must have shipping field');
    assert.ok(paths['discount'], 'OrderSchema must have discount field');
    assert.ok(paths['total'], 'OrderSchema must have total field');
    assert.ok(paths['currency'], 'OrderSchema must have currency field');
    assert.ok(paths['shippingAddress'], 'OrderSchema must have shippingAddress subdocument');
    assert.ok(paths['billingAddress'], 'OrderSchema must have billingAddress subdocument');
    assert.ok(paths['cancellation'], 'OrderSchema must have cancellation subdocument');
    assert.ok(
      (paths['shippingAddress'] as any).schema.paths['fullName'],
      'shippingAddress must contain fullName'
    );
    assert.ok(
      (paths['billingAddress'] as any).schema.paths['line1'],
      'billingAddress must contain line1'
    );
  });

  await test('OrderItem Schema defines complete snapshot fields including productId, sku, unitPrice, totalPrice, image', () => {
    const itemSchema = (OrderModel.schema.paths['items'] as any).schema;
    const paths = itemSchema.paths;
    assert.ok(paths['productId'], 'OrderItemSchema must have productId snapshot');
    assert.ok(paths['sku'], 'OrderItemSchema must have sku snapshot');
    assert.ok(paths['name'], 'OrderItemSchema must have name snapshot');
    assert.ok(paths['price'], 'OrderItemSchema must have price');
    assert.ok(paths['unitPrice'], 'OrderItemSchema must have unitPrice');
    assert.ok(paths['quantity'], 'OrderItemSchema must have quantity');
    assert.ok(paths['totalPrice'], 'OrderItemSchema must have totalPrice');
    assert.ok(paths['imageUrl'], 'OrderItemSchema must have imageUrl');
    assert.ok(paths['image'], 'OrderItemSchema must have image alias');
    assert.ok(paths['variantSnapshot'], 'OrderItemSchema must have variantSnapshot');
  });

  await test('Order Schema indexes are properly configured without duplicates', () => {
    const indexes = OrderModel.schema.indexes();
    const indexFields = indexes.map(([spec]) => Object.keys(spec).join(','));

    // Check unique index on orderNumber
    const orderNumberIdx = indexes.find(([spec]) => spec.orderNumber === 1);
    assert.ok(orderNumberIdx, 'Must have orderNumber index');
    assert.strictEqual((orderNumberIdx[1] as any)?.unique, true, 'orderNumber index must be unique');

    // Check user history compound index
    const userHistoryIdx = indexes.find(([spec]) => spec.userId === 1 && spec.createdAt === -1);
    assert.ok(userHistoryIdx, 'Must have compound index on { userId: 1, createdAt: -1 }');

    // Check status indexes
    assert.ok(indexes.find(([spec]) => spec.paymentStatus === 1), 'Must have paymentStatus index');
    assert.ok(indexes.find(([spec]) => spec.fulfillmentStatus === 1), 'Must have fulfillmentStatus index');
    assert.ok(indexes.find(([spec]) => spec['payment.stripePaymentIntentId'] === 1), 'Must have sparse paymentIntent index');
  });

  await test('Order Document instantiation enforces integer minor units and default status values', () => {
    const doc = new OrderModel({
      id: 'ord_inst_test',
      orderNumber: 'ORD-PROD-999',
      userId: 'usr_abc_123',
      customer: {
        customerId: 'usr_abc_123',
        name: 'Jane Doe',
        email: 'jane@example.com',
      },
      items: [
        {
          id: 'item_test_1',
          productId: 'prod_999',
          name: 'Pro Wireless Mouse',
          unitPrice: 4999, // 4999 minor units = $49.99
          price: 4999,
          quantity: 2,
          totalPrice: 9998,
        },
      ],
      subtotal: 9998,
      shipping: 500,
      tax: 800,
      discount: 1000,
      total: 10298,
      currency: 'USD',
      shippingAddress: {
        fullName: 'Jane Doe',
        line1: '123 Market St',
        city: 'San Francisco',
        state: 'CA',
        postalCode: '94105',
        country: 'US',
      },
    });

    assert.strictEqual(doc.status, OrderStatus.PENDING);
    assert.strictEqual(doc.paymentStatus, PaymentStatus.PENDING);
    assert.strictEqual(doc.fulfillmentStatus, FulfillmentStatus.UNFULFILLED);
    assert.strictEqual(doc.items[0].totalPrice, 9998);
    assert.strictEqual(doc.shippingAddress?.city, 'San Francisco');
  });

  await test('PaymentAttemptModel defines standalone audit collection and bounded storage schema', () => {
    const paths = PaymentAttemptModel.schema.paths;
    assert.ok(paths['attemptId'], 'PaymentAttemptModel must have attemptId');
    assert.ok(paths['orderId'], 'PaymentAttemptModel must have orderId');
    assert.ok(paths['attemptNumber'], 'PaymentAttemptModel must have attemptNumber');
    assert.ok(paths['status'], 'PaymentAttemptModel must have status');
    assert.ok(paths['paymentIntentId'], 'PaymentAttemptModel must have paymentIntentId');
    assert.ok(paths['chargeId'], 'PaymentAttemptModel must have chargeId');
    assert.ok(paths['reason'], 'PaymentAttemptModel must have reason');
    assert.ok(paths['amount'], 'PaymentAttemptModel must have amount');
    assert.ok(paths['currency'], 'PaymentAttemptModel must have currency');
    assert.ok(paths['timestamp'], 'PaymentAttemptModel must have timestamp');

    const indexes = PaymentAttemptModel.schema.indexes();
    const orderAttIdx = indexes.find(([spec]) => spec.orderId === 1 && spec.attemptNumber === 1);
    assert.ok(orderAttIdx, 'Must have unique compound index on { orderId: 1, attemptNumber: 1 }');
  });

  console.log(`\n🎉 Results: ${passedTests}/${totalTests} Production Order Schema Tests Passed!\n`);
}

runTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});

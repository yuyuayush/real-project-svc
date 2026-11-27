import assert from 'assert';
import { PaymentSchedulerService } from '../services/payment-scheduler.service.js';
import { orderRepository } from '../repositories/order.repository.js';
import { stripeService } from '../services/stripe.service.js';
import { orderService } from '../services/order.service.js';
import { OrderStatus, PaymentStatus, FulfillmentStatus } from '../constants/order-status.js';
import { Order } from '../types/index.js';

console.log('🧪 Starting Automated Payment Recovery & Schedule Reconciliation Tests...\n');

let passedTests = 0;
let totalTests = 0;

function runTest(name: string, fn: () => void | Promise<void>) {
  totalTests++;
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passedTests++;
      console.log(`  ✅ Test ${totalTests}: ${name}`);
    })
    .catch((err) => {
      console.error(`  ❌ Test ${totalTests} FAILED: ${name}`);
      console.error(err);
      process.exitCode = 1;
    });
}

async function main() {
  const scheduler = new PaymentSchedulerService(60000);

  // Test 1: Scheduler lifecycle start & stop
  await runTest('Scheduler lifecycle: start and stop cleanly manage timer', () => {
    scheduler.start();
    assert.strictEqual(typeof (scheduler as any).timer, 'object');
    scheduler.stop();
    assert.strictEqual((scheduler as any).timer, null);
  });

  // Setup Mock Database for in-process schedule execution
  const mockOrders = new Map<string, Order>();

  orderRepository.findStalePendingOrders = async (_cutoff: Date, _limit?: number) => {
    return Array.from(mockOrders.values()).filter((o) => o.status === OrderStatus.PENDING);
  };

  orderRepository.findFailedOrdersForReconciliation = async (_since: Date, _limit?: number) => {
    return Array.from(mockOrders.values()).filter((o) => o.status === OrderStatus.PAYMENT_FAILED);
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

  orderRepository.updateOrder = async (id: string, updateData: Partial<Order>) => {
    const existing = mockOrders.get(id);
    if (!existing) return null;
    const updated = { ...existing, ...updateData, updatedAt: new Date() };
    mockOrders.set(id, updated);
    return updated;
  };

  // Test 2: Schedule reconciles expired pending checkout to EXPIRED
  await runTest('Schedule reconciles expired checkout session and marks order as EXPIRED', async () => {
    const expiredOrder: Order = {
      id: 'ord_stale_expired',
      orderNumber: 'ORD-EXPIRED-001',
      status: OrderStatus.PENDING,
      paymentStatus: PaymentStatus.PENDING,
      fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
      customer: { name: 'Bob', email: 'bob@example.com' },
      items: [{ id: 'item_1', name: 'Item', price: 2000, quantity: 1 }],
      subtotal: 2000,
      tax: 160,
      shipping: 500,
      total: 2660,
      currency: 'USD',
      expiresAt: new Date(Date.now() - 3600000), // Expired 1 hour ago
      payment: {
        provider: 'stripe' as any,
        stripePaymentIntentId: 'pi_expired_test_job',
      },
      createdAt: new Date(Date.now() - 3600000),
      updatedAt: new Date(),
    };
    mockOrders.set(expiredOrder.id, expiredOrder);

    // Stub getPaymentIntent to return canceled
    const originalGetPI = stripeService.getPaymentIntent;
    stripeService.getPaymentIntent = async () => ({
      id: 'pi_expired_test_job',
      status: 'canceled',
    } as any);

    try {
      const summary = await scheduler.runReconciliation(true);
      const updated = mockOrders.get('ord_stale_expired');
      assert.strictEqual(updated?.status, OrderStatus.EXPIRED);
      assert.strictEqual(summary.expiredCount, 1);
    } finally {
      stripeService.getPaymentIntent = originalGetPI;
    }
  });

  // Test 3: Schedule recovers pending checkout where payment succeeded (dropped webhook recovery)
  await runTest('Schedule recovers dropped webhook: paid Stripe session reconciled to PAID', async () => {
    const paidPendingOrder: Order = {
      id: 'ord_stale_paid',
      orderNumber: 'ORD-PAID-002',
      status: OrderStatus.PENDING,
      paymentStatus: PaymentStatus.PENDING,
      fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
      customer: { name: 'Charlie', email: 'charlie@example.com' },
      items: [{ id: 'item_2', name: 'Keyboard', price: 4500, quantity: 1 }],
      subtotal: 4500,
      tax: 360,
      shipping: 0,
      total: 4860,
      currency: 'USD',
      expiresAt: new Date(Date.now() + 3600000),
      payment: {
        provider: 'stripe' as any,
        stripePaymentIntentId: 'pi_paid_test_job',
      },
      createdAt: new Date(Date.now() - 40 * 60 * 1000), // 40 mins ago
      updatedAt: new Date(),
    };
    mockOrders.set(paidPendingOrder.id, paidPendingOrder);

    const originalGetPI = stripeService.getPaymentIntent;
    const originalHandleSuccess = orderService.handlePaymentSuccess;

    stripeService.getPaymentIntent = async () => ({
      id: 'pi_paid_test_job',
      status: 'succeeded',
      customer: 'cus_charlie_123',
    } as any);

    let handledPaymentSuccess = false;
    orderService.handlePaymentSuccess = async (data: any) => {
      handledPaymentSuccess = true;
      const existing = mockOrders.get(data.orderId);
      if (existing) {
        existing.status = OrderStatus.PAID;
        mockOrders.set(data.orderId, existing);
      }
      return existing || null as any;
    };

    try {
      const summary = await scheduler.runReconciliation(true);
      assert.strictEqual(handledPaymentSuccess, true, 'Must call handlePaymentSuccess on paid session');
      const updated = mockOrders.get('ord_stale_paid');
      assert.strictEqual(updated?.status, OrderStatus.PAID);
      assert.ok(summary.recoveredCount >= 1);
    } finally {
      stripeService.getPaymentIntent = originalGetPI;
      orderService.handlePaymentSuccess = originalHandleSuccess;
    }
  });

  // Test 4: Schedule recovers preceding failed payment when customer retried and succeeded
  await runTest('Schedule recovers preceding failed order when customer retried and PaymentIntent succeeded', async () => {
    const failedOrder: Order = {
      id: 'ord_preceding_failed',
      orderNumber: 'ORD-FAILED-003',
      status: OrderStatus.PAYMENT_FAILED,
      paymentStatus: PaymentStatus.FAILED,
      fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
      customer: { name: 'Dana', email: 'dana@example.com' },
      items: [{ id: 'item_3', name: 'Headphones', price: 8000, quantity: 1 }],
      subtotal: 8000,
      tax: 640,
      shipping: 0,
      total: 8640,
      currency: 'USD',
      payment: {
        provider: 'stripe' as any,
        stripePaymentIntentId: 'pi_dana_retry_success',
      },
      createdAt: new Date(Date.now() - 2 * 3600000),
      updatedAt: new Date(Date.now() - 3600000),
    };
    mockOrders.set(failedOrder.id, failedOrder);

    const originalGetPi = stripeService.getPaymentIntent;
    const originalHandleSuccess = orderService.handlePaymentSuccess;

    stripeService.getPaymentIntent = async (id: string) => ({
      id,
      status: 'succeeded',
      customer: 'cus_dana_123',
    } as any);

    orderService.handlePaymentSuccess = async (data: any) => {
      const existing = mockOrders.get(data.orderId);
      if (existing) {
        existing.status = OrderStatus.PAID;
        mockOrders.set(data.orderId, existing);
      }
      return existing || null as any;
    };

    try {
      const summary = await scheduler.runReconciliation(true);
      const updated = mockOrders.get('ord_preceding_failed');
      assert.strictEqual(updated?.status, OrderStatus.PAID);
      assert.ok(summary.recoveredCount >= 1);
    } finally {
      stripeService.getPaymentIntent = originalGetPi;
      orderService.handlePaymentSuccess = originalHandleSuccess;
    }
  });

  // Test 5: Preceding failed payment remains failed -> updates reconciliation audit metadata
  await runTest('Preceding failed payment confirmed failed updates audit metadata', async () => {
    const unrecoveredOrder: Order = {
      id: 'ord_permanently_failed',
      orderNumber: 'ORD-FAILED-004',
      status: OrderStatus.PAYMENT_FAILED,
      paymentStatus: PaymentStatus.FAILED,
      fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
      customer: { name: 'Evan', email: 'evan@example.com' },
      items: [{ id: 'item_4', name: 'Cable', price: 1000, quantity: 1 }],
      subtotal: 1000,
      tax: 80,
      shipping: 500,
      total: 1580,
      currency: 'USD',
      payment: {
        provider: 'stripe' as any,
        stripePaymentIntentId: 'pi_evan_declined',
      },
      metadata: { reconciliationAttempts: '1' },
      createdAt: new Date(Date.now() - 3 * 3600000),
      updatedAt: new Date(Date.now() - 2 * 3600000),
    };
    mockOrders.set(unrecoveredOrder.id, unrecoveredOrder);

    const originalGetPi = stripeService.getPaymentIntent;
    stripeService.getPaymentIntent = async (id: string) => ({
      id,
      status: 'canceled',
    } as any);

    try {
      const summary = await scheduler.runReconciliation(true);
      const updated = mockOrders.get('ord_permanently_failed');
      assert.strictEqual(updated?.status, OrderStatus.PAYMENT_FAILED);
      assert.strictEqual((updated?.metadata as any).reconciliationAttempts, '2');
      assert.ok((updated?.metadata as any).lastReconciledAt);
      assert.strictEqual(summary.failedCount, 1);
    } finally {
      stripeService.getPaymentIntent = originalGetPi;
    }
  });

  console.log(`\n🎉 Test Results: ${passedTests}/${totalTests} Scheduler Tests Passed Successfully!`);
  process.exit(passedTests === totalTests ? 0 : 1);
}

main().catch((err) => {
  console.error('Fatal error in payment scheduler tests:', err);
  process.exit(1);
});

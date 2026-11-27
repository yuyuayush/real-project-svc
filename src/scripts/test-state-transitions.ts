import assert from 'assert';
import {
  OrderStatus,
  PaymentStatus,
  canTransitionOrderStatus,
  canTransitionPaymentStatus,
  assertValidOrderStatusTransition,
  assertValidPaymentStatusTransition,
  InvalidStateTransitionError,
  normalizeOrderStatus,
  normalizePaymentStatus,
} from '../constants/index.js';
import { MongoOrderRepository } from '../repositories/order.repository.js';
import { Order } from '../types/index.js';

async function runStateTransitionTests() {
  console.log('================================================================');
  console.log('🧪 RUNNING ORDER & PAYMENT STATE TRANSITION TEST SUITE');
  console.log('================================================================\n');

  let passed = 0;
  let total = 0;

  async function test(name: string, fn: () => void | Promise<void>) {
    total++;
    try {
      await fn();
      passed++;
      console.log(`  ✅ [PASS] ${name}`);
    } catch (err) {
      console.error(`  ❌ [FAIL] ${name}:`, err);
      throw err;
    }
  }

  // --- 1. OrderStatus State Machine Rules ---
  console.log('📦 1. OrderStatus State Machine Tests:');

  test('PENDING can transition to PAID, CONFIRMED, PAYMENT_FAILED, CANCELLED, EXPIRED', () => {
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.PENDING, OrderStatus.PAID), true);
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.PENDING, OrderStatus.CONFIRMED), true);
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.PENDING, OrderStatus.PAYMENT_FAILED), true);
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.PENDING, OrderStatus.CANCELLED), true);
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.PENDING, OrderStatus.EXPIRED), true);
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.PENDING, OrderStatus.PENDING), true);
  });

  test('PAYMENT_FAILED can transition to PENDING (retry) and PAID (retry success)', () => {
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.PAYMENT_FAILED, OrderStatus.PENDING), true);
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.PAYMENT_FAILED, OrderStatus.PAID), true);
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.PAYMENT_FAILED, OrderStatus.CONFIRMED), true);
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.PAYMENT_FAILED, OrderStatus.CANCELLED), true);
  });

  test('PAID can transition to PROCESSING, SHIPPED, REFUNDED', () => {
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.PAID, OrderStatus.PROCESSING), true);
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.PAID, OrderStatus.SHIPPED), true);
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.PAID, OrderStatus.REFUNDED), true);
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.PAID, OrderStatus.PAID), true); // idempotent
  });

  test('PAID CANNOT transition to PENDING, PAYMENT_FAILED, CANCELLED, or EXPIRED', () => {
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.PAID, OrderStatus.PENDING), false);
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.PAID, OrderStatus.PAYMENT_FAILED), false);
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.PAID, OrderStatus.CANCELLED), false);
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.PAID, OrderStatus.EXPIRED), false);
  });

  test('DELIVERED can only transition to REFUNDED', () => {
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.DELIVERED, OrderStatus.REFUNDED), true);
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.DELIVERED, OrderStatus.DELIVERED), true);
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.DELIVERED, OrderStatus.PENDING), false);
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.DELIVERED, OrderStatus.SHIPPED), false);
  });

  test('CANCELLED and REFUNDED are terminal states', () => {
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.CANCELLED, OrderStatus.PAID), false);
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.CANCELLED, OrderStatus.PENDING), false);
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.REFUNDED, OrderStatus.PAID), false);
    assert.strictEqual(canTransitionOrderStatus(OrderStatus.REFUNDED, OrderStatus.PROCESSING), false);
  });

  test('assertValidOrderStatusTransition throws InvalidStateTransitionError on illegal move', () => {
    assert.throws(
      () => assertValidOrderStatusTransition(OrderStatus.PAID, OrderStatus.PENDING, 'ord_123'),
      (err: any) => err instanceof InvalidStateTransitionError && (err.errorCode === 'INVALID_STATE_TRANSITION' || err.code === 'INVALID_STATE_TRANSITION')
    );
  });

  // --- 2. PaymentStatus State Machine Rules ---
  console.log('\n💳 2. PaymentStatus State Machine Tests:');

  test('PaymentStatus.PENDING can transition to PROCESSING, PAID, FAILED', () => {
    assert.strictEqual(canTransitionPaymentStatus(PaymentStatus.PENDING, PaymentStatus.PROCESSING), true);
    assert.strictEqual(canTransitionPaymentStatus(PaymentStatus.PENDING, PaymentStatus.PAID), true);
    assert.strictEqual(canTransitionPaymentStatus(PaymentStatus.PENDING, PaymentStatus.FAILED), true);
    assert.strictEqual(canTransitionPaymentStatus(PaymentStatus.PENDING, PaymentStatus.PENDING), true);
  });

  test('PaymentStatus.FAILED can transition back to PENDING (retry) and PAID (retry success)', () => {
    assert.strictEqual(canTransitionPaymentStatus(PaymentStatus.FAILED, PaymentStatus.PENDING), true);
    assert.strictEqual(canTransitionPaymentStatus(PaymentStatus.FAILED, PaymentStatus.PROCESSING), true);
    assert.strictEqual(canTransitionPaymentStatus(PaymentStatus.FAILED, PaymentStatus.PAID), true);
    assert.strictEqual(canTransitionPaymentStatus(PaymentStatus.FAILED, PaymentStatus.FAILED), true);
  });

  test('PaymentStatus.PAID can only transition to PARTIALLY_REFUNDED or REFUNDED', () => {
    assert.strictEqual(canTransitionPaymentStatus(PaymentStatus.PAID, PaymentStatus.PARTIALLY_REFUNDED), true);
    assert.strictEqual(canTransitionPaymentStatus(PaymentStatus.PAID, PaymentStatus.REFUNDED), true);
    assert.strictEqual(canTransitionPaymentStatus(PaymentStatus.PAID, PaymentStatus.PAID), true);
  });

  test('PaymentStatus.PAID CANNOT transition to PENDING, PROCESSING, or FAILED', () => {
    assert.strictEqual(canTransitionPaymentStatus(PaymentStatus.PAID, PaymentStatus.PENDING), false);
    assert.strictEqual(canTransitionPaymentStatus(PaymentStatus.PAID, PaymentStatus.PROCESSING), false);
    assert.strictEqual(canTransitionPaymentStatus(PaymentStatus.PAID, PaymentStatus.FAILED), false);
  });

  test('assertValidPaymentStatusTransition throws InvalidStateTransitionError on illegal move', () => {
    assert.throws(
      () => assertValidPaymentStatusTransition(PaymentStatus.PAID, PaymentStatus.FAILED, 'ord_pay_123'),
      (err: any) => err instanceof InvalidStateTransitionError && (err.errorCode === 'INVALID_STATE_TRANSITION' || err.code === 'INVALID_STATE_TRANSITION')
    );
  });

  // --- 3. Status Normalization Tests ---
  console.log('\n🔄 3. Normalization Tests:');

  test('normalizes legacy strings to canonical enums', () => {
    assert.strictEqual(normalizeOrderStatus('pending'), OrderStatus.PENDING);
    assert.strictEqual(normalizeOrderStatus('paid'), OrderStatus.PAID);
    assert.strictEqual(normalizePaymentStatus('paid'), PaymentStatus.PAID);
    assert.strictEqual(normalizePaymentStatus('failed'), PaymentStatus.FAILED);
    assert.strictEqual(normalizePaymentStatus('unpaid'), PaymentStatus.PENDING);
  });

  // --- 4. OrderRepository Integration Tests ---
  console.log('\n🏛️ 4. OrderRepository Transition Guard Integration:');

  const repo = new MongoOrderRepository();
  const mockOrder: Order = {
    id: 'ord_test_trans',
    orderNumber: 'ORD-TRANS-001',
    status: OrderStatus.PENDING,
    paymentStatus: PaymentStatus.PENDING,
    customer: { name: 'John Doe', email: 'john@example.com' },
    items: [],
    subtotal: 1000,
    tax: 0,
    shipping: 0,
    total: 1000,
    currency: 'USD',
    payment: {
      provider: 'STRIPE' as any,
      paymentStatus: PaymentStatus.PENDING,
    },
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  await repo.create(mockOrder);

  await test('repo.updateStatus succeeds for valid PENDING -> PAID transition', async () => {
    const updated = await repo.updateStatus('ord_test_trans', OrderStatus.PAID, {
      paymentStatus: PaymentStatus.PAID,
    });
    assert(updated);
    assert.strictEqual(updated.status, OrderStatus.PAID);
    assert.strictEqual(updated.paymentStatus, PaymentStatus.PAID);
    assert.strictEqual(updated.payment?.paymentStatus, PaymentStatus.PAID);
  });

  await test('repo.updateStatus blocks illegal PAID -> PENDING transition', async () => {
    let errorCaught = false;
    try {
      await repo.updateStatus('ord_test_trans', OrderStatus.PENDING, {
        paymentStatus: PaymentStatus.PENDING,
      });
    } catch (err) {
      errorCaught = true;
      assert(err instanceof InvalidStateTransitionError);
    }
    assert.strictEqual(errorCaught, true, 'Illegal transition must be blocked by repository guard');
  });

  await test('repo.updateStatus blocks illegal PAID -> PAYMENT_FAILED transition', async () => {
    let errorCaught = false;
    try {
      await repo.updateStatus('ord_test_trans', OrderStatus.PAYMENT_FAILED, {
        paymentStatus: PaymentStatus.FAILED,
      });
    } catch (err) {
      errorCaught = true;
      assert(err instanceof InvalidStateTransitionError);
    }
    assert.strictEqual(errorCaught, true, 'Illegal transition must be blocked');
  });

  await test('repo.updateStatus allows valid PAID -> REFUNDED transition', async () => {
    const refunded = await repo.updateStatus('ord_test_trans', OrderStatus.REFUNDED, {
      paymentStatus: PaymentStatus.REFUNDED,
    });
    assert(refunded);
    assert.strictEqual(refunded.status, OrderStatus.REFUNDED);
    assert.strictEqual(refunded.paymentStatus, PaymentStatus.REFUNDED);
    assert.strictEqual(refunded.payment?.paymentStatus, PaymentStatus.REFUNDED);
  });

  console.log('\n================================================================');
  console.log(`🎉 ALL ${passed}/${total} STATE TRANSITION TESTS PASSED!`);
  console.log('================================================================\n');
}

runStateTransitionTests().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});

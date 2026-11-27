import assert from 'assert';
import { checkoutReservationService } from '../services/checkout-reservation.service.js';
import { orderService } from '../services/order.service.js';
import { orderRepository } from '../repositories/order.repository.js';
import { stripeService } from '../services/stripe.service.js';
import { OrderStatus, PaymentProvider } from '../constants/order-status.js';
import { Order, ReservationStatus } from '../types/index.js';

console.log('🧪 Starting Atomic Checkout Reservation Lock & Concurrency Test Suite...\n');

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

async function runTestSuite() {
  checkoutReservationService.clearFallbackStore();

  const mockDb = new Map<string, Order>();
  let stripeSessionCount = 0;
  const stripeSessions = new Map<string, any>();

  orderRepository.create = async (order: Order) => {
    mockDb.set(order.id, { ...order });
    return { ...order };
  };
  orderRepository.findById = async (id: string) => mockDb.get(id) || null;
  orderRepository.findActivePendingByFingerprint = async (customerId: string, fp: string) => {
    for (const ord of mockDb.values()) {
      if (
        ord.customer.customerId === customerId &&
        ord.cartFingerprint === fp &&
        (ord.status === OrderStatus.PENDING || ord.status === OrderStatus.PAYMENT_FAILED)
      ) {
        return ord;
      }
    }
    return null;
  };
  orderRepository.updateOrder = async (id: string, updates: Partial<Order>) => {
    const existing = mockDb.get(id);
    if (!existing) return null;
    const updated = { ...existing, ...updates };
    mockDb.set(id, updated);
    return updated;
  };
  orderRepository.updateStatus = async (id: string, status: OrderStatus, paymentUpdates?: any) => {
    const existing = mockDb.get(id);
    if (!existing) return null;
    const updated = { ...existing, status, payment: { ...existing.payment, ...paymentUpdates } };
    mockDb.set(id, updated);
    return updated;
  };

  const createMockSession = async (order: Order, customId?: string) => {
    stripeSessionCount++;
    const sessionId = customId || `cs_session_${stripeSessionCount}`;
    const clientSecret = `sec_${sessionId}`;
    const paymentIntentId = `pi_${sessionId}`;
    const sessionObj = {
      id: sessionId,
      status: 'open',
      payment_status: 'unpaid',
      mode: 'payment',
      client_secret: clientSecret,
      payment_intent: paymentIntentId,
      amount_total: order.total,
      currency: order.currency.toLowerCase(),
      expires_at: Math.floor(Date.now() / 1000) + 86400,
      metadata: { orderId: order.id },
    };
    stripeSessions.set(sessionId, sessionObj);
    return {
      sessionId,
      clientSecret,
      paymentIntentId,
    };
  };

  stripeService.createElementsCheckoutSession = (order: Order) => createMockSession(order);

  stripeService.getCheckoutSession = async (sessionId: string) => {
    const s = stripeSessions.get(sessionId);
    if (!s) throw new Error(`Stripe session ${sessionId} not found in mock store`);
    return s;
  };

  // Test 1: First request successfully acquires reservation
  await test('First request successfully acquires reservation', async () => {
    const res = await checkoutReservationService.acquireCheckoutReservation({
      userId: 'user_alpha',
      cartFingerprint: 'fp_cart_100',
      leaseSeconds: 30,
    });

    assert.strictEqual(res.acquired, true);
    if (res.acquired) {
      assert.ok(res.reservationId, 'reservationId must be defined');
      assert.ok(res.lockToken, 'lockToken must be defined');
      assert.ok(res.expiresAt.getTime() > Date.now(), 'expiresAt must be in the future');
    }
  });

  // Test 2: Second concurrent request for same user and fingerprint gets CHECKOUT_IN_PROGRESS
  await test('Second concurrent request for same user and fingerprint gets CHECKOUT_IN_PROGRESS', async () => {
    const res2 = await checkoutReservationService.acquireCheckoutReservation({
      userId: 'user_alpha',
      cartFingerprint: 'fp_cart_100',
    });

    assert.strictEqual(res2.acquired, false);
    if (!res2.acquired) {
      assert.strictEqual(res2.reason, 'CHECKOUT_IN_PROGRESS');
      assert.ok(res2.existingReservation, 'existingReservation details must be provided');
    }
  });

  // Test 3: Different users can acquire independent reservations
  await test('Different users can acquire independent reservations', async () => {
    const res3 = await checkoutReservationService.acquireCheckoutReservation({
      userId: 'user_beta',
      cartFingerprint: 'fp_cart_100',
    });

    assert.strictEqual(res3.acquired, true);
  });

  // Test 4: Different fingerprints for same user can acquire independent reservations
  await test('Different fingerprints for same user can acquire independent reservations', async () => {
    const res4 = await checkoutReservationService.acquireCheckoutReservation({
      userId: 'user_alpha',
      cartFingerprint: 'fp_cart_200',
    });

    assert.strictEqual(res4.acquired, true);
  });

  // Test 5: Expired reservation can be safely reclaimed
  await test('Expired reservation can be safely reclaimed via atomic CAS', async () => {
    // Acquire with 1 millisecond lease so it expires immediately
    const resShort = await checkoutReservationService.acquireCheckoutReservation({
      userId: 'user_gamma',
      cartFingerprint: 'fp_cart_300',
      leaseSeconds: 0.05, // 50ms
    });
    assert.strictEqual(resShort.acquired, true);

    // Wait 70ms for lock to expire
    await new Promise((r) => setTimeout(r, 70));

    // Reclaim expired lock
    const resReclaimed = await checkoutReservationService.acquireCheckoutReservation({
      userId: 'user_gamma',
      cartFingerprint: 'fp_cart_300',
      leaseSeconds: 30,
    });

    assert.strictEqual(resReclaimed.acquired, true);
    if (resShort.acquired && resReclaimed.acquired) {
      assert.notStrictEqual(resShort.lockToken, resReclaimed.lockToken, 'Reclaimed lock must have a new lockToken');
    }
  });

  // Test 6: Lock ownership/token validation works
  await test('Lock ownership and token validation works for completion', async () => {
    const res = await checkoutReservationService.acquireCheckoutReservation({
      userId: 'user_delta',
      cartFingerprint: 'fp_cart_400',
    });
    assert.strictEqual(res.acquired, true);
    if (!res.acquired) return;

    const completed = await checkoutReservationService.completeReservation({
      reservationId: res.reservationId,
      lockToken: res.lockToken,
      orderId: 'ord_123',
      stripeSessionId: 'cs_123',
    });

    assert.strictEqual(completed, true, 'Reservation must complete when lockToken matches');
    const doc = await checkoutReservationService.getReservation(res.reservationId);
    assert.strictEqual(doc?.status, ReservationStatus.COMPLETED);
    assert.strictEqual(doc?.orderId, 'ord_123');
    assert.strictEqual(doc?.stripeSessionId, 'cs_123');
  });

  // Test 7: A request cannot release or complete another request's lock
  await test('A request cannot release or complete another request lock with wrong lockToken', async () => {
    const res = await checkoutReservationService.acquireCheckoutReservation({
      userId: 'user_epsilon',
      cartFingerprint: 'fp_cart_500',
    });
    assert.strictEqual(res.acquired, true);
    if (!res.acquired) return;

    const fakeToken = 'wrong-token-uuid-1234';
    const releaseAttempt = await checkoutReservationService.releaseReservation({
      reservationId: res.reservationId,
      lockToken: fakeToken,
    });
    assert.strictEqual(releaseAttempt, false, 'Release with wrong token must fail');

    const completeAttempt = await checkoutReservationService.completeReservation({
      reservationId: res.reservationId,
      lockToken: fakeToken,
      orderId: 'ord_bad',
    });
    assert.strictEqual(completeAttempt, false, 'Complete with wrong token must fail');

    const doc = await checkoutReservationService.getReservation(res.reservationId);
    assert.strictEqual(doc?.status, ReservationStatus.LOCKED, 'Status must remain LOCKED');
  });

  // Test 8: Concurrent checkout requests do not create duplicate orders or duplicate Stripe Sessions
  await test('Concurrent checkout requests do not create duplicate orders or Stripe Sessions', async () => {
    checkoutReservationService.clearFallbackStore();
    stripeSessionCount = 0;

    const checkoutDto = {
      customer: { customerId: 'cust_concurrent_user', email: 'concurrent@example.com', name: 'Concurrent User' },
      items: [{ name: 'Test Widget', price: 5000, quantity: 1 }],
      currency: 'USD',
    };

    // Fire 2 concurrent checkouts simultaneously
    const [resA, resB] = await Promise.all([
      orderService.createElementsOrder(checkoutDto),
      orderService.createElementsOrder(checkoutDto),
    ]);

    // Exactly one Stripe session must be created
    assert.strictEqual(stripeSessionCount, 1, 'Only ONE Stripe Checkout Session should have been created');

    // Either one won and one got reused or checkout_in_progress
    const createdCount = [resA, resB].filter((r) => r.type === 'created').length;
    const reusedOrBusyCount = [resA, resB].filter((r) => r.type === 'reused' || r.type === 'checkout_in_progress').length;

    assert.strictEqual(createdCount, 1, 'Exactly one request must acquire lock and create');
    assert.strictEqual(reusedOrBusyCount, 1, 'The other concurrent request must reuse or receive checkout_in_progress');
  });

  // Test 9: Stripe error/timeout does not blindly create orphan sessions and safely releases lock
  await test('Stripe error during session creation safely releases lock allowing immediate retry', async () => {
    checkoutReservationService.clearFallbackStore();
    const failingDto = {
      customer: { customerId: 'cust_fail_user', email: 'fail@example.com', name: 'Fail User' },
      items: [{ name: 'Item', price: 2000, quantity: 1 }],
      currency: 'USD',
    };

    // Force Stripe creation to fail
    let attempts = 0;
    stripeService.createElementsCheckoutSession = async (order: Order) => {
      attempts++;
      if (attempts === 1) {
        throw new Error('Stripe API network timeout');
      }
      return createMockSession(order, 'cs_retry_success');
    };

    // First attempt should fail and release lock
    await assert.rejects(
      async () => {
        await orderService.createElementsOrder(failingDto);
      },
      /Stripe API network timeout/
    );

    // Second attempt immediately afterward should be able to acquire lock without being blocked
    const resRetry = await orderService.createElementsOrder(failingDto);
    assert.notStrictEqual(resRetry.type, 'checkout_in_progress', 'Should not be blocked by previous failed attempt');
    assert.strictEqual(resRetry.sessionId, 'cs_retry_success');

    // Restore standard mock creation
    stripeService.createElementsCheckoutSession = (order: Order) => createMockSession(order);
  });

  // Test 10: Existing valid Checkout Session is reused without acquiring a new reservation
  await test('Existing valid Checkout Session is reused without acquiring a new reservation', async () => {
    checkoutReservationService.clearFallbackStore();
    const reuseDto = {
      customer: { customerId: 'cust_reuse_user_10', email: 'reuse10@example.com', name: 'Reuse User 10' },
      items: [{ name: 'Item Reusable', price: 3000, quantity: 1 }],
      currency: 'USD',
    };

    // First call: creates order and session
    const firstCall = await orderService.createElementsOrder(reuseDto);
    assert.strictEqual(firstCall.type, 'created');

    // Second call: existing order has an active open session. Must reuse immediately!
    const secondCall = await orderService.createElementsOrder({
      ...reuseDto,
      orderId: firstCall.order?.id,
    });

    assert.strictEqual(secondCall.type, 'reused', 'Must reuse active session');
    assert.strictEqual(secondCall.sessionId, firstCall.sessionId, 'Session ID must match existing session');
  });

  // Test 11: Completed reservations do not permanently block future checkout attempts
  await test('Completed reservations do not permanently block future checkout attempts', async () => {
    checkoutReservationService.clearFallbackStore();
    const userId = 'user_future_checkout';
    const cartFingerprint = 'fp_identical_cart';

    // Attempt 1: Acquire and Complete
    const res1 = await checkoutReservationService.acquireCheckoutReservation({ userId, cartFingerprint });
    assert.strictEqual(res1.acquired, true);
    if (!res1.acquired) return;

    const completed = await checkoutReservationService.completeReservation({
      reservationId: res1.reservationId,
      lockToken: res1.lockToken,
      orderId: 'ord_1',
      stripeSessionId: 'cs_1',
    });
    assert.strictEqual(completed, true);

    // Attempt 2: User comes back later with same cart -> MUST be able to acquire new reservation
    const res2 = await checkoutReservationService.acquireCheckoutReservation({ userId, cartFingerprint });
    assert.strictEqual(res2.acquired, true, 'Subsequent checkout for same user and cart must acquire new lock');
    if (res2.acquired) {
      assert.notStrictEqual(res1.lockToken, res2.lockToken);
    }
  });

  console.log(`\n🎉 Results: ${passedTests}/${totalTests} Tests Passed Successfully!`);
}

runTestSuite().catch((err) => {
  console.error('Fatal test runner error:', err);
  process.exit(1);
});

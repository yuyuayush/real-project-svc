import { orderService } from '../services/order.service.js';
import { orderRepository } from '../repositories/order.repository.js';
import { stripeService } from '../services/stripe.service.js';
import { OrderStatus, PaymentStatus } from '../constants/order-status.js';
import { Order } from '../types/index.js';

async function runInProcessOrderReuseTests() {
  console.log('🧪 Starting Direct In-Process Order Reuse & Expiration Test Suite...\n');

  // We will test orderService directly using in-memory orderRepository mocks and stripeService stubs
  let mockOrders = new Map<string, Order>();

  // Mock orderRepository methods
  orderRepository.create = async (order: Order) => {
    mockOrders.set(order.id, { ...order });
    return { ...order };
  };

  orderRepository.findById = async (id: string) => {
    return mockOrders.get(id) || null;
  };

  orderRepository.findByIdempotencyKey = async (key: string, customerId?: string) => {
    for (const ord of mockOrders.values()) {
      if (ord.idempotencyKey === key && (!customerId || ord.customer.customerId === customerId)) {
        return ord;
      }
    }
    return null;
  };

  orderRepository.findLatestPendingByCustomerId = async (customerId: string) => {
    let latest: Order | null = null;
    for (const ord of mockOrders.values()) {
      if (ord.customer.customerId === customerId && ord.status === OrderStatus.PENDING) {
        if (!latest || ord.createdAt > latest.createdAt) {
          latest = ord;
        }
      }
    }
    return latest;
  };

  orderRepository.findActivePendingByFingerprint = async (customerId: string, cartFingerprint: string) => {
    for (const ord of mockOrders.values()) {
      if (
        ord.customer.customerId === customerId &&
        ord.cartFingerprint === cartFingerprint &&
        (ord.status === OrderStatus.PENDING || ord.status === OrderStatus.PAYMENT_FAILED)
      ) {
        return ord;
      }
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

  // State to simulate Stripe sessions
  let stripeSessions = new Map<string, any>();
  let sessionCounter = 1;

  stripeService.createElementsCheckoutSession = async (order: Order) => {
    const sessionId = `cs_test_${sessionCounter++}`;
    const paymentIntentId = `pi_test_${sessionId}`;
    const clientSecret = `${sessionId}_secret_abc123`;
    const sessionObj = {
      id: sessionId,
      status: 'open',
      payment_status: 'unpaid',
      mode: 'payment',
      client_secret: clientSecret,
      payment_intent: paymentIntentId,
      amount_total: order.total,
      currency: order.currency.toLowerCase(),
      expires_at: Math.floor(Date.now() / 1000) + 86400, // 24 hours in future
      metadata: { orderId: order.id },
    };
    stripeSessions.set(sessionId, sessionObj);
    return { clientSecret, sessionId, paymentIntentId };
  };

  stripeService.getCheckoutSession = async (sessionId: string) => {
    const session = stripeSessions.get(sessionId);
    if (!session) throw new Error(`Stripe session ${sessionId} not found`);
    return session;
  };

  // TEST 1: Initial checkout order creation
  console.log('1️⃣ Test: Initial Checkout Order Creation');
  const custId = 'user_test_999';
  const initialDto = {
    customer: {
      customerId: custId,
      name: 'Alice Smith',
      email: 'alice@example.com',
    },
    items: [
      {
        name: 'Wireless Mouse',
        price: 3000,
        quantity: 1,
      },
    ],
    currency: 'USD',
  };

  const result1 = await orderService.createElementsOrder(initialDto);
  if (result1.type === 'checkout_in_progress' || !result1.order) {
    throw new Error('Test 1 Failed: Unexpected checkout_in_progress');
  }
  console.log(`   Created Order ID: ${result1.order.id}`);
  console.log(`   Session ID: ${result1.sessionId}`);
  console.log(`   Client Secret: ${result1.clientSecret}`);
  console.log(`   Payment Intent ID: ${result1.paymentIntentId}`);

  if (!result1.order.id || !result1.sessionId || !result1.clientSecret || !result1.paymentIntentId) {
    throw new Error('Test 1 Failed: Missing initial order, session details or paymentIntentId');
  }

  const savedOrder1 = mockOrders.get(result1.order.id);
  if (savedOrder1?.payment?.stripePaymentIntentId !== result1.paymentIntentId) {
    throw new Error(`Test 1 Failed: stripePaymentIntentId was not saved in DB! Expected ${result1.paymentIntentId}, got ${savedOrder1?.payment?.stripePaymentIntentId}`);
  }
  if (
    result1.order.payment?.attempt !== 1 ||
    result1.order.checkoutAttempt !== 1 ||
    result1.order.attempt?.count !== 1 ||
    result1.order.attempt?.reason !== 'INITIAL_CHECKOUT'
  ) {
    throw new Error(
      `Test 1 Failed: Initial attempt was not set to 1! Got payment.attempt: ${result1.order.payment?.attempt}, checkoutAttempt: ${result1.order.checkoutAttempt}, attempt: ${JSON.stringify(result1.order.attempt)}`
    );
  }
  console.log('   ✅ Test 1 Passed: Initial order, session, paymentIntentId, attempt=1 and attempt object (reason: INITIAL_CHECKOUT) verified in DB.\n');

  // TEST 2: Second checkout attempt with active session (cart unchanged)
  // Expectation: MUST reuse the existing Order AND reuse the existing Stripe session & clientSecret & paymentIntentId
  console.log('2️⃣ Test: Second Checkout (Same Cart, Active Session)');
  const result2 = await orderService.createElementsOrder({
    ...initialDto,
    orderId: result1.order.id,
  });
  if (result2.type === 'checkout_in_progress' || !result2.order) {
    throw new Error('Test 2 Failed: Unexpected checkout_in_progress');
  }

  console.log(`   Reused Order ID: ${result2.order.id}`);
  console.log(`   Session ID: ${result2.sessionId}`);
  console.log(`   Client Secret: ${result2.clientSecret}`);
  console.log(`   Payment Intent ID: ${result2.paymentIntentId}`);

  if (result2.order.id !== result1.order.id) {
    throw new Error(`Test 2 Failed: Order was not reused! Expected ${result1.order.id}, got ${result2.order.id}`);
  }
  if (result2.sessionId !== result1.sessionId) {
    throw new Error(`Test 2 Failed: Active Stripe session was not reused! Expected ${result1.sessionId}, got ${result2.sessionId}`);
  }
  if (result2.clientSecret !== result1.clientSecret) {
    throw new Error('Test 2 Failed: Active clientSecret was not reused!');
  }
  if (result2.paymentIntentId !== result1.paymentIntentId) {
    throw new Error('Test 2 Failed: Active paymentIntentId was not preserved!');
  }
  console.log('   ✅ Test 2 Passed: Existing order and active Stripe session successfully reused without duplicates.\n');

  // TEST 3: User cart modified (amount/items changed)
  // Expectation: Under Cart Fingerprinting, items/amount changes yield a new fingerprint,
  // creating a fresh order and fresh session (or updating existing if matched).
  console.log('3️⃣ Test: Cart Modified with Higher Total');
  const modifiedDto = {
    customer: {
      customerId: custId,
      name: 'Alice Smith',
      email: 'alice@example.com',
    },
    items: [
      {
        name: 'Wireless Mouse',
        price: 3000,
        quantity: 1,
      },
      {
        name: 'USB-C Cable',
        price: 1500,
        quantity: 2,
      },
    ],
    currency: 'USD',
  };

  const result3 = await orderService.createElementsOrder(modifiedDto);
  if (result3.type === 'checkout_in_progress' || !result3.order) {
    throw new Error('Test 3 Failed: Unexpected checkout_in_progress');
  }
  console.log(`   Order ID for New Cart: ${result3.order.id}`);
  console.log(`   New Total: ${result3.order.total}`);
  console.log(`   New Session ID: ${result3.sessionId}`);

  if (result3.sessionId === result1.sessionId) {
    throw new Error('Test 3 Failed: Stale session was reused despite total change!');
  }
  if (result3.order.items.length !== 2) {
    throw new Error('Test 3 Failed: Order items were not properly recorded!');
  }
  console.log('   ✅ Test 3 Passed: Cart modification correctly generated new fingerprint and fresh Stripe session.\n');

  // TEST 4: Stripe Session Expired
  // Expectation: Reuses result3 order (same cart fingerprint), detects expired session, creates fresh session
  console.log('4️⃣ Test: Stripe Session Expired');
  const currentStripeSession = stripeSessions.get(result3.sessionId!);
  currentStripeSession.status = 'expired';

  const result4 = await orderService.createElementsOrder(modifiedDto);
  if (result4.type === 'checkout_in_progress' || !result4.order) {
    throw new Error('Test 4 Failed: Unexpected checkout_in_progress');
  }
  console.log(`   Reused Order ID: ${result4.order.id}`);
  console.log(`   Brand New Session ID: ${result4.sessionId}`);
  console.log(`   Brand New Client Secret: ${result4.clientSecret}`);

  if (result4.order.id !== result3.order.id) {
    throw new Error(`Test 4 Failed: Order was not reused! Expected ${result3.order.id}, got ${result4.order.id}`);
  }
  if (result4.sessionId === result3.sessionId) {
    throw new Error('Test 4 Failed: Expired Stripe session was incorrectly reused!');
  }
  if (!result4.clientSecret || result4.clientSecret === result3.clientSecret) {
    throw new Error('Test 4 Failed: Fresh clientSecret was not generated for expired session!');
  }
  if (
    result4.order.payment?.attempt !== 2 ||
    result4.order.checkoutAttempt !== 2 ||
    result4.order.attempt?.count !== 2 ||
    result4.order.attempt?.reason !== 'SESSION_EXPIRED_REPLACEMENT'
  ) {
    throw new Error(
      `Test 4 Failed: Attempt was not incremented to 2 on replacement session! Got payment.attempt: ${result4.order.payment?.attempt}, checkoutAttempt: ${result4.order.checkoutAttempt}, attempt: ${JSON.stringify(result4.order.attempt)}`
    );
  }
  console.log('   ✅ Test 4 Passed: Expired Stripe session correctly detected, fresh session created, attempt object incremented to count=2 with reason=SESSION_EXPIRED_REPLACEMENT.\n');

  // TEST 5: Stripe Session Expiration by timestamp (expires_at in the past)
  console.log('5️⃣ Test: Stripe Session Expired By Timestamp');
  const sessionToTimeExpire = stripeSessions.get(result4.sessionId!);
  sessionToTimeExpire.expires_at = Math.floor(Date.now() / 1000) - 10; // 10 seconds ago

  const result5 = await orderService.createElementsOrder(modifiedDto);
  if (result5.type === 'checkout_in_progress' || !result5.order) {
    throw new Error('Test 5 Failed: Unexpected checkout_in_progress');
  }
  if (result5.sessionId === result4.sessionId) {
    throw new Error('Test 5 Failed: Time-expired Stripe session was incorrectly reused!');
  }
  if (result5.order.id !== result3.order.id) {
    throw new Error(`Test 5 Failed: Order was not reused! Expected ${result3.order.id}, got ${result5.order.id}`);
  }
  if (
    result5.order.payment?.attempt !== 3 ||
    result5.order.checkoutAttempt !== 3 ||
    result5.order.attempt?.count !== 3 ||
    result5.order.attempt?.reason !== 'SESSION_EXPIRED_REPLACEMENT'
  ) {
    throw new Error(
      `Test 5 Failed: Attempt was not incremented to 3 on 2nd replacement session! Got payment.attempt: ${result5.order.payment?.attempt}, checkoutAttempt: ${result5.order.checkoutAttempt}, attempt: ${JSON.stringify(result5.order.attempt)}`
    );
  }
  console.log(`   Reused Order ID: ${result5.order.id}`);
  console.log(`   Fresh Session ID: ${result5.sessionId}`);
  console.log('   ✅ Test 5 Passed: Timestamp-expired session correctly replaced with fresh session, attempt incremented to 3.\n');

  // TEST 6: Insufficient Funds Payment Failure Recording & Retry Handling
  console.log('6️⃣ Test: Insufficient Funds Payment Failure Recording & Retry Handling');
  const failedOrder = await orderService.handlePaymentFailure({
    orderId: result5.order.id,
    stripePaymentIntentId: result5.paymentIntentId,
    failureReason: 'Your card has insufficient funds.',
    declineCode: 'insufficient_funds',
    errorCode: 'card_declined',
  });

  if (!failedOrder) {
    throw new Error('Test 6 Failed: handlePaymentFailure returned null');
  }
  if (failedOrder.status !== OrderStatus.PAYMENT_FAILED) {
    throw new Error(`Test 6 Failed: Expected status PAYMENT_FAILED, got ${failedOrder.status}`);
  }
  if (failedOrder.payment?.declineCode !== 'insufficient_funds') {
    throw new Error(`Test 6 Failed: payment.declineCode expected 'insufficient_funds', got ${failedOrder.payment?.declineCode}`);
  }
  if (failedOrder.attempt?.reason !== 'INSUFFICIENT_FUNDS') {
    throw new Error(`Test 6 Failed: attempt.reason expected 'INSUFFICIENT_FUNDS', got ${failedOrder.attempt?.reason}`);
  }
  if (failedOrder.attempt?.declineCode !== 'insufficient_funds') {
    throw new Error(`Test 6 Failed: attempt.declineCode expected 'insufficient_funds', got ${failedOrder.attempt?.declineCode}`);
  }
  if (failedOrder.attempt?.status !== 'FAILED') {
    throw new Error(`Test 6 Failed: attempt.status expected 'FAILED', got ${failedOrder.attempt?.status}`);
  }
  if (!failedOrder.attempt?.failure || failedOrder.attempt.failure.reason !== 'INSUFFICIENT_FUNDS') {
    throw new Error(`Test 6 Failed: attempt.failure object expected, got ${JSON.stringify(failedOrder.attempt?.failure)}`);
  }
  const lastHistory = failedOrder.attempt?.history?.[failedOrder.attempt.history.length - 1];
  if (!lastHistory || lastHistory.reason !== 'INSUFFICIENT_FUNDS' || lastHistory.declineCode !== 'insufficient_funds') {
    throw new Error(`Test 6 Failed: attempt.history does not contain insufficient funds record: ${JSON.stringify(lastHistory)}`);
  }
  console.log('   ✅ Test 6a Passed: Payment failure due to insufficient funds properly stored in order.attempt and order.payment.');

  // Customer retries checkout after adding funds or using new card
  const result6 = await orderService.createElementsOrder(modifiedDto);
  if (result6.type === 'checkout_in_progress' || !result6.order) {
    throw new Error('Test 6 Failed: Unexpected checkout_in_progress on retry');
  }
  if (result6.order.id !== result5.order.id) {
    throw new Error(`Test 6 Failed: Order was not reused on retry! Expected ${result5.order.id}, got ${result6.order.id}`);
  }
  if (result6.order.attempt?.count !== 4 || result6.order.attempt?.reason !== 'INSUFFICIENT_FUNDS_RETRY') {
    throw new Error(
      `Test 6 Failed: Expected attempt count 4 with reason 'INSUFFICIENT_FUNDS_RETRY', got: ${JSON.stringify(result6.order.attempt)}`
    );
  }
  console.log(`   Reused Order ID after insufficient funds: ${result6.order.id}`);
  console.log(`   New Attempt Count: ${result6.order.attempt?.count}, Reason: ${result6.order.attempt?.reason}`);
  console.log('   ✅ Test 6b Passed: Customer retry correctly reused order and set attempt reason to INSUFFICIENT_FUNDS_RETRY.\n');

  // TEST 7: Payment Success Sets paymentStatus to 'paid'
  console.log('7️⃣ Test: Successful Payment Updates payment.paymentStatus to PAID');
  const paidOrder = await orderService.handlePaymentSuccess({
    orderId: result6.order.id,
    stripeSessionId: result6.sessionId,
    stripePaymentIntentId: result6.paymentIntentId,
    receiptUrl: 'https://payflow.io/receipts/test',
  });
  if (!paidOrder) throw new Error('Test 7 Failed: handlePaymentSuccess returned null');
  if (paidOrder.status !== OrderStatus.PAID) {
    throw new Error(`Test 7 Failed: Expected status PAID, got ${paidOrder.status}`);
  }
  if (paidOrder.payment?.paymentStatus !== PaymentStatus.PAID && paidOrder.payment?.paymentStatus !== 'paid') {
    throw new Error(`Test 7 Failed: Expected payment.paymentStatus 'PAID', got ${paidOrder.payment?.paymentStatus}`);
  }
  if (paidOrder.payment?.sessionStatus !== 'complete') {
    throw new Error(`Test 7 Failed: Expected payment.sessionStatus 'complete', got ${paidOrder.payment?.sessionStatus}`);
  }
  if (paidOrder.attempt?.reason !== 'PAID') {
    throw new Error(`Test 7 Failed: Expected attempt.reason 'PAID', got ${paidOrder.attempt?.reason}`);
  }
  if (paidOrder.attempt?.status !== 'PAID') {
    throw new Error(`Test 7 Failed: Expected attempt.status 'PAID', got ${paidOrder.attempt?.status}`);
  }
  console.log('   ✅ Test 7 Passed: Order status PAID, payment.paymentStatus="paid", sessionStatus="complete", and attempt status="PAID", reason="PAID".\n');

  // TEST 8: Other Decline Reasons (Expired Card, Incorrect CVC, Lost Card) Stored in Attempt History
  console.log('8️⃣ Test: Other Decline Codes (Expired Card & Custom Declines) Stored in Attempt');
  const otherOrderDto = {
    ...modifiedDto,
    customer: { name: 'Bob Cardholder', email: 'bob@example.com', customerId: 'cus_bob_other' },
  };
  const result8 = await orderService.createElementsOrder(otherOrderDto);
  if (result8.type === 'checkout_in_progress' || !result8.order) {
    throw new Error('Test 8 Failed: Failed to create order for Test 8');
  }

  // 8a: Expired Card
  const expiredOrder = await orderService.handlePaymentFailure({
    orderId: result8.order.id,
    stripePaymentIntentId: result8.paymentIntentId,
    failureReason: 'Your card has expired.',
    declineCode: 'expired_card',
    errorCode: 'card_declined',
  });
  if (!expiredOrder) throw new Error('Test 8a Failed: handlePaymentFailure returned null');
  if (expiredOrder.attempt?.reason !== 'EXPIRED_CARD' || expiredOrder.attempt?.status !== 'FAILED') {
    throw new Error(`Test 8a Failed: Expected attempt reason EXPIRED_CARD, got ${expiredOrder.attempt?.reason}`);
  }
  if (expiredOrder.attempt?.failure?.reason !== 'EXPIRED_CARD' || expiredOrder.attempt?.failure?.errorCode !== 'card_declined') {
    throw new Error(`Test 8a Failed: failure object expected reason EXPIRED_CARD and errorCode card_declined: ${JSON.stringify(expiredOrder.attempt?.failure)}`);
  }
  const expiredHistory = expiredOrder.attempt?.history?.[expiredOrder.attempt.history.length - 1];
  if (!expiredHistory || expiredHistory.reason !== 'EXPIRED_CARD' || expiredHistory.errorCode !== 'card_declined') {
    throw new Error(`Test 8a Failed: history does not have EXPIRED_CARD: ${JSON.stringify(expiredHistory)}`);
  }
  console.log('   ✅ Test 8a Passed: Expired card decline correctly recorded in attempt and failure object.');

  // 8b: Custom decline code (e.g. lost_card)
  const lostCardOrder = await orderService.handlePaymentFailure({
    orderId: result8.order.id,
    stripePaymentIntentId: result8.paymentIntentId,
    failureReason: 'The card has been reported lost.',
    declineCode: 'lost_card',
    errorCode: 'card_declined',
  });
  if (!lostCardOrder) throw new Error('Test 8b Failed: handlePaymentFailure returned null');
  if (lostCardOrder.attempt?.reason !== 'LOST_CARD' || lostCardOrder.attempt?.status !== 'FAILED') {
    throw new Error(`Test 8b Failed: Expected attempt reason LOST_CARD, got ${lostCardOrder.attempt?.reason}`);
  }
  const lostHistory = lostCardOrder.attempt?.history?.[lostCardOrder.attempt.history.length - 1];
  if (!lostHistory || lostHistory.reason !== 'LOST_CARD' || lostHistory.declineCode !== 'lost_card') {
    throw new Error(`Test 8b Failed: history does not have LOST_CARD: ${JSON.stringify(lostHistory)}`);
  }
  console.log('   ✅ Test 8b Passed: Custom decline code (lost_card -> LOST_CARD) properly preserved in attempt history.\n');

  console.log('===========================================================');
  console.log('🎉 ALL IN-PROCESS ORDER REUSE & STRIPE TESTS PASSED 100%!');
  console.log('===========================================================');
  process.exit(0);
}

runInProcessOrderReuseTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});

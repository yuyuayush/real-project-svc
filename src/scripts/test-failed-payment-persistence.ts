import assert from 'assert';
import { orderService } from '../services/order.service.js';
import { orderRepository } from '../repositories/order.repository.js';
import { userRepository } from '../repositories/user.repository.js';
import { cartRepository } from '../repositories/cart.repository.js';
import { webhookService } from '../services/webhook.service.js';
import { WebhookEventModel } from '../models/webhook-event.schema.js';
import { OrderStatus, PaymentProvider, PaymentStatus, FulfillmentStatus } from '../constants/order-status.js';
import { Order } from '../types/index.js';

console.log('🧪 Starting Stripe Failed Payment Persistence & Attempt History Test Suite...\n');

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

function createBaseOrder(id: string, orderNumber: string): Order {
  return {
    id,
    orderNumber,
    userId: 'user_cust_123',
    status: OrderStatus.PENDING,
    paymentStatus: PaymentStatus.PENDING,
    fulfillmentStatus: FulfillmentStatus.UNFULFILLED,
    customer: {
      customerId: 'user_cust_123',
      stripeCustomerId: 'cus_test_123',
      name: 'John Doe',
      email: 'john@example.com',
    },
    items: [
      {
        id: 'prod_1',
        name: 'Enterprise Subscription',
        price: 5000,
        quantity: 1,
      },
    ],
    subtotal: 5000,
    tax: 0,
    shipping: 0,
    total: 5000,
    currency: 'USD',
    payment: {
      provider: PaymentProvider.STRIPE,
      paymentStatus: 'pending',
      attempt: 1,
    },
    attempt: {
      count: 1,
      reason: 'INITIAL_CHECKOUT',
      lastAttemptAt: new Date(),
      history: [],
    },
    checkoutAttempt: 1,
    cartFingerprint: 'fp_hash_test_12345',
    createdAt: new Date(),
    updatedAt: new Date(),
  };
}

async function runTestSuite() {
  const mockDb = new Map<string, Order>();
  const mockWebhookEvents = new Set<string>();

  // Mock orderRepository methods
  orderRepository.create = async (order: Order) => {
    mockDb.set(order.id, JSON.parse(JSON.stringify(order)));
    return JSON.parse(JSON.stringify(order));
  };

  orderRepository.findById = async (id: string) => {
    const ord = mockDb.get(id);
    return ord ? JSON.parse(JSON.stringify(ord)) : null;
  };

  orderRepository.findByPaymentIntentId = async (piId: string) => {
    for (const ord of mockDb.values()) {
      if (
        ord.payment?.stripePaymentIntentId === piId ||
        ord.attempt?.history?.some((h) => h.paymentIntentId === piId)
      ) {
        return JSON.parse(JSON.stringify(ord));
      }
    }
    return null;
  };

  orderRepository.findByChargeId = async (chargeId: string) => {
    for (const ord of mockDb.values()) {
      if (
        ord.payment?.stripeChargeId === chargeId ||
        ord.attempt?.history?.some((h) => h.chargeId === chargeId)
      ) {
        return JSON.parse(JSON.stringify(ord));
      }
    }
    return null;
  };

  userRepository.update = async () => null as any;
  cartRepository.clearCart = async () => true as any;

  orderRepository.updateCustomer = async (id: string, customer: Order['customer']) => {
    const existing = mockDb.get(id);
    if (!existing) return null;
    existing.customer = { ...customer };
    mockDb.set(id, JSON.parse(JSON.stringify(existing)));
    return JSON.parse(JSON.stringify(existing));
  };

  orderRepository.updateStatus = async (
    id: string,
    status: OrderStatus,
    paymentUpdates?: Partial<Order['payment']>
  ) => {
    const existing = mockDb.get(id);
    if (!existing) return null;
    const updated: Order = {
      ...existing,
      status,
      payment: {
        ...existing.payment,
        ...(paymentUpdates || {}),
      },
      updatedAt: new Date(),
    };
    mockDb.set(id, JSON.parse(JSON.stringify(updated)));
    return JSON.parse(JSON.stringify(updated));
  };

  orderRepository.updateOrder = async (id: string, updateData: Partial<Order>) => {
    const existing = mockDb.get(id);
    if (!existing) return null;
    const merged = {
      ...existing,
      ...updateData,
      payment: {
        ...existing.payment,
        ...(updateData.payment || {}),
      },
      attempt: {
        ...existing.attempt,
        ...(updateData.attempt || {}),
        failure: updateData.attempt?.failure
          ? { ...(updateData.attempt.failure) }
          : existing.attempt?.failure,
        history: updateData.attempt?.history
          ? [...updateData.attempt.history]
          : existing.attempt?.history || [],
      },
      updatedAt: new Date(),
    };
    mockDb.set(id, JSON.parse(JSON.stringify(merged)));
    return JSON.parse(JSON.stringify(merged));
  };

  // Mock WebhookEventModel
  WebhookEventModel.findOne = ((query: any) => {
    const eventId = query.eventId;
    return {
      lean: () => Promise.resolve(mockWebhookEvents.has(eventId) ? { eventId } : null),
    } as any;
  }) as any;

  WebhookEventModel.create = ((docs: any[]) => {
    for (const doc of docs) {
      if (mockWebhookEvents.has(doc.eventId)) {
        const err = new Error('E11000 duplicate key error');
        (err as any).code = 11000;
        throw err;
      }
      mockWebhookEvents.add(doc.eventId);
    }
    return Promise.resolve(docs) as any;
  }) as any;

  // --- Scenario 1: Insufficient funds payment failure ---
  await test('Scenario 1: Insufficient funds payment failure (declineCode: insufficient_funds)', async () => {
    const order = createBaseOrder('ord_sc1', 'ORD-SC1');
    mockDb.set(order.id, order);

    const updated = await orderService.handlePaymentFailure({
      orderId: order.id,
      stripePaymentIntentId: 'pi_test_sc1',
      stripeChargeId: 'ch_fail_sc1',
      failureReason: 'Your card has insufficient funds.',
      declineCode: 'insufficient_funds',
      errorCode: 'card_declined',
      amount: 5000,
      currency: 'USD',
      paymentMethodType: 'card',
    });

    assert(updated, 'Order must be updated');
    assert.strictEqual(updated.status, OrderStatus.PAYMENT_FAILED, 'Status must be PAYMENT_FAILED');
    assert(updated.payment?.paymentStatus === PaymentStatus.FAILED || updated.payment?.paymentStatus === 'failed', 'Payment status must be FAILED');
    assert.strictEqual(updated.attempt?.reason, 'INSUFFICIENT_FUNDS', 'Attempt reason must be INSUFFICIENT_FUNDS');
    assert.strictEqual(updated.attempt?.failure?.reason, 'INSUFFICIENT_FUNDS', 'Failure reason code must be INSUFFICIENT_FUNDS');
    assert.strictEqual(updated.attempt?.failure?.declineCode, 'insufficient_funds', 'Failure decline code must match');
  });

  // --- Scenario 2: Failed payment persistence in database ---
  await test('Scenario 2: Failed payment persistence in the database', async () => {
    const persisted = await orderRepository.findById('ord_sc1');
    assert(persisted, 'Order must exist in database');
    assert.strictEqual(persisted.status, OrderStatus.PAYMENT_FAILED, 'Database status must be PAYMENT_FAILED');
    assert(persisted.payment?.paymentStatus === PaymentStatus.FAILED || persisted.payment?.paymentStatus === 'failed', 'Database paymentStatus must be FAILED');
    assert(persisted.attempt?.failure, 'Failure object must be stored in database');
    assert.strictEqual(persisted.attempt?.failure?.reason, 'INSUFFICIENT_FUNDS');
  });

  // --- Scenario 3: Failure reason and decline code persistence ---
  await test('Scenario 3: Failure reason and decline code persistence across payment and attempt', async () => {
    const persisted = await orderRepository.findById('ord_sc1');
    assert(persisted);
    assert.strictEqual(persisted.payment?.failureReason, 'Your card has insufficient funds.');
    assert.strictEqual(persisted.payment?.declineCode, 'insufficient_funds');
    assert.strictEqual(persisted.payment?.errorCode, 'card_declined');
    assert.strictEqual(persisted.attempt?.failure?.failureReason, 'Your card has insufficient funds.');
    assert.strictEqual(persisted.attempt?.failure?.chargeId, 'ch_fail_sc1');
  });

  // --- Scenario 4: Payment attempt history insertion ---
  await test('Scenario 4: Payment attempt history insertion with all 12 required fields', async () => {
    const persisted = await orderRepository.findById('ord_sc1');
    assert(persisted);
    assert(persisted.attempt?.history && persisted.attempt.history.length === 1, 'Should have exactly 1 history entry');

    const historyEntry = persisted.attempt.history[0];
    assert.strictEqual(historyEntry.attemptNumber, 1, 'Attempt number must be 1');
    assert.strictEqual(historyEntry.status, 'FAILED', 'History status must be FAILED');
    assert.strictEqual(historyEntry.orderId, 'ord_sc1', 'Order ID must match');
    assert.strictEqual(historyEntry.paymentIntentId, 'pi_test_sc1', 'PaymentIntent ID must match');
    assert.strictEqual(historyEntry.chargeId, 'ch_fail_sc1', 'Charge ID must match');
    assert.strictEqual(historyEntry.reason, 'INSUFFICIENT_FUNDS', 'Reason must be INSUFFICIENT_FUNDS');
    assert.strictEqual(historyEntry.declineCode, 'insufficient_funds', 'Decline code must match');
    assert.strictEqual(historyEntry.failureCode, 'card_declined', 'Failure code must match');
    assert.strictEqual(historyEntry.failureReason, 'Your card has insufficient funds.', 'Failure message must match');
    assert.strictEqual(historyEntry.amount, 5000, 'Amount must be 5000');
    assert.strictEqual(historyEntry.currency, 'USD', 'Currency must be USD');
    assert.strictEqual(historyEntry.paymentMethodType, 'card', 'Payment method type must be card');
    assert(historyEntry.timestamp, 'Timestamp must exist');
  });

  // --- Scenario 5: Multiple failed attempts on same order ---
  await test('Scenario 5: Multiple failed attempts on the same order (Attempt 1 insufficient_funds, Attempt 2 card_declined)', async () => {
    // Attempt 2 on ord_sc1 fails with generic card_declined
    const updated = await orderService.handlePaymentFailure({
      orderId: 'ord_sc1',
      stripePaymentIntentId: 'pi_test_sc1',
      stripeChargeId: 'ch_fail_sc2',
      failureReason: 'Your card was declined.',
      declineCode: 'card_declined',
      errorCode: 'card_declined',
      amount: 5000,
      currency: 'USD',
      paymentMethodType: 'card',
    });

    assert(updated);
    assert.strictEqual(updated.attempt?.count, 2, 'Attempt count must be 2');
    assert.strictEqual(updated.attempt?.reason, 'CARD_DECLINED', 'Attempt reason must be CARD_DECLINED');
    assert.strictEqual(updated.attempt?.history?.length, 2, 'Must have 2 history entries');

    // Attempt 1 was preserved
    assert.strictEqual(updated.attempt.history[0].attemptNumber, 1);
    assert.strictEqual(updated.attempt.history[0].reason, 'INSUFFICIENT_FUNDS');
    assert.strictEqual(updated.attempt.history[0].chargeId, 'ch_fail_sc1');

    // Attempt 2 was appended
    assert.strictEqual(updated.attempt.history[1].attemptNumber, 2);
    assert.strictEqual(updated.attempt.history[1].reason, 'CARD_DECLINED');
    assert.strictEqual(updated.attempt.history[1].chargeId, 'ch_fail_sc2');
  });

  // --- Scenario 6: Failed payment followed by successful retry ---
  await test('Scenario 6: Failed payment followed by a successful retry (Attempt 1 FAILED, Attempt 2 FAILED, Attempt 3 SUCCEEDED)', async () => {
    // Attempt 3 on ord_sc1 succeeds
    const updated = await orderService.handlePaymentSuccess({
      orderId: 'ord_sc1',
      stripePaymentIntentId: 'pi_test_sc1',
      stripeChargeId: 'ch_success_sc3',
      amount: 5000,
      currency: 'USD',
      paymentMethodType: 'card',
    });

    assert(updated);
    assert.strictEqual(updated.status, OrderStatus.PAID, 'Status must transition to PAID');
    assert(updated.payment?.paymentStatus === PaymentStatus.PAID || updated.payment?.paymentStatus === 'paid', 'Payment status must be PAID');
    assert.strictEqual(updated.attempt?.reason, 'PAID', 'Attempt reason must be PAID');
    assert.strictEqual(updated.attempt?.status, 'PAID', 'Attempt status must be PAID');
    assert.strictEqual(updated.attempt?.count, 3, 'Attempt count must be 3');
    assert.strictEqual(updated.attempt?.history?.length, 3, 'Must have 3 history entries in order');

    // Verify history progression
    assert.strictEqual(updated.attempt.history[0].attemptNumber, 1);
    assert.strictEqual(updated.attempt.history[0].status, 'FAILED');
    assert.strictEqual(updated.attempt.history[0].reason, 'INSUFFICIENT_FUNDS');

    assert.strictEqual(updated.attempt.history[1].attemptNumber, 2);
    assert.strictEqual(updated.attempt.history[1].status, 'FAILED');
    assert.strictEqual(updated.attempt.history[1].reason, 'CARD_DECLINED');

    assert.strictEqual(updated.attempt.history[2].attemptNumber, 3);
    assert.strictEqual(updated.attempt.history[2].status, 'SUCCEEDED');
    assert.strictEqual(updated.attempt.history[2].reason, 'PAID');
    assert.strictEqual(updated.attempt.history[2].chargeId, 'ch_success_sc3');
  });

  // --- Scenario 7: Duplicate webhook delivery without duplicate attempt history ---
  await test('Scenario 7: Duplicate webhook delivery without duplicate attempt history (chargeId deduplication)', async () => {
    const beforeHistoryCount = (await orderRepository.findById('ord_sc1'))?.attempt?.history?.length;

    // Redeliver Attempt 3 success event with exact same chargeId
    const resuccess = await orderService.handlePaymentSuccess({
      orderId: 'ord_sc1',
      stripePaymentIntentId: 'pi_test_sc1',
      stripeChargeId: 'ch_success_sc3',
      amount: 5000,
      currency: 'USD',
    });

    assert(resuccess);
    assert.strictEqual(
      resuccess.attempt?.history?.length,
      beforeHistoryCount,
      'Duplicate success event with same chargeId must not append duplicate history entry'
    );

    // Redeliver Attempt 2 failure event with exact same chargeId
    const refailure = await orderService.handlePaymentFailure({
      orderId: 'ord_sc1',
      stripePaymentIntentId: 'pi_test_sc1',
      stripeChargeId: 'ch_fail_sc2',
      failureReason: 'Your card was declined.',
      declineCode: 'card_declined',
    });

    assert(refailure);
    assert.strictEqual(
      refailure.attempt?.history?.length,
      beforeHistoryCount,
      'Duplicate failure event with same chargeId must not append duplicate history entry'
    );
  });

  // --- Scenario 8: Order is never marked PAID after failed payment ---
  await test('Scenario 8: Order is never marked PAID after failed payment', async () => {
    const orderFail = createBaseOrder('ord_fail_check', 'ORD-FAIL-CHK');
    mockDb.set(orderFail.id, orderFail);

    const result = await orderService.handlePaymentFailure({
      orderId: orderFail.id,
      stripePaymentIntentId: 'pi_fail_check',
      stripeChargeId: 'ch_fail_check_1',
      failureReason: 'Fraudulent transaction blocked',
      declineCode: 'fraudulent',
    });

    assert(result);
    assert.notStrictEqual(result.status, OrderStatus.PAID, 'Status must NOT be PAID');
    assert.notStrictEqual(result.payment?.paymentStatus, PaymentStatus.PAID, 'Payment status must NOT be PAID');
    assert.strictEqual(result.status, OrderStatus.PAYMENT_FAILED);
    assert(result.payment?.paymentStatus === PaymentStatus.FAILED || result.payment?.paymentStatus === 'failed');
  });

  // --- Scenario 9: Successful retry marks order PAID while retaining previous failed attempts ---
  await test('Scenario 9: Successful retry marks order PAID while retaining all previous failed attempts in DB', async () => {
    // Retry ord_fail_check and succeed
    const paidResult = await orderService.handlePaymentSuccess({
      orderId: 'ord_fail_check',
      stripePaymentIntentId: 'pi_fail_check',
      stripeChargeId: 'ch_paid_check_2',
      amount: 5000,
      currency: 'USD',
    });

    assert(paidResult);
    assert.strictEqual(paidResult.status, OrderStatus.PAID);
    assert(paidResult.payment?.paymentStatus === PaymentStatus.PAID || paidResult.payment?.paymentStatus === 'paid');
    assert.strictEqual(paidResult.attempt?.history?.length, 2);
    assert.strictEqual(paidResult.attempt?.history[0].status, 'FAILED');
    assert.strictEqual(paidResult.attempt?.history[0].chargeId, 'ch_fail_check_1');
    assert.strictEqual(paidResult.attempt?.history[1].status, 'SUCCEEDED');
    assert.strictEqual(paidResult.attempt?.history[1].chargeId, 'ch_paid_check_2');
  });

  // --- Scenario 10: Missing optional failure details handled safely ---
  await test('Scenario 10: Missing optional failure details handled safely (nullish declineCode/errorCode)', async () => {
    const orderSparse = createBaseOrder('ord_sparse', 'ORD-SPARSE');
    mockDb.set(orderSparse.id, orderSparse);

    // Completely empty failure metadata
    const sparseResult = await orderService.handlePaymentFailure({
      orderId: orderSparse.id,
      stripePaymentIntentId: 'pi_sparse',
      // no declineCode, no errorCode, no stripeChargeId
    });

    assert(sparseResult);
    assert.strictEqual(sparseResult.status, OrderStatus.PAYMENT_FAILED);
    assert(sparseResult.payment?.paymentStatus === PaymentStatus.FAILED || sparseResult.payment?.paymentStatus === 'failed');
    assert(sparseResult.attempt?.failure, 'Failure object should exist');
    assert.strictEqual(sparseResult.attempt?.history?.length, 1);
    assert.strictEqual(sparseResult.attempt?.history[0].status, 'FAILED');
  });

  // --- Scenario 11: Webhook transaction execution and recovery ---
  await test('Scenario 11: Webhook transaction execution, charge.failed and payment_intent.payment_failed handling', async () => {
    const orderWebhook = createBaseOrder('ord_webhook', 'ORD-WEBHOOK');
    mockDb.set(orderWebhook.id, orderWebhook);

    // 1. payment_intent.payment_failed event
    const piFailedEvent = {
      id: 'evt_pi_failed_101',
      type: 'payment_intent.payment_failed',
      data: {
        object: {
          id: 'pi_webhook_failed',
          metadata: { orderId: 'ord_webhook' },
          amount: 5000,
          currency: 'usd',
          payment_method_types: ['card'],
          last_payment_error: {
            message: 'Your card has insufficient funds.',
            decline_code: 'insufficient_funds',
            code: 'card_declined',
            charge: 'ch_webhook_failed_101',
          },
        },
      },
    };

    const res1 = await webhookService.processStripeEvent(piFailedEvent as any);
    assert.strictEqual(res1.handled, true);

    const ordAfterPi = await orderRepository.findById('ord_webhook');
    assert.strictEqual(ordAfterPi?.status, OrderStatus.PAYMENT_FAILED);
    assert.strictEqual(ordAfterPi?.attempt?.reason, 'INSUFFICIENT_FUNDS');
    assert.strictEqual(ordAfterPi?.attempt?.history?.length, 1);

    // 2. charge.failed event for the SAME attempt (Stripe fires both charge.failed and payment_intent.payment_failed)
    const chargeFailedEvent = {
      id: 'evt_charge_failed_102',
      type: 'charge.failed',
      data: {
        object: {
          id: 'ch_webhook_failed_101', // same chargeId as above!
          payment_intent: 'pi_webhook_failed',
          metadata: { orderId: 'ord_webhook' },
          amount: 5000,
          currency: 'usd',
          failure_message: 'Your card has insufficient funds.',
          failure_code: 'insufficient_funds',
          outcome: { reason: 'insufficient_funds' },
          payment_method_details: { type: 'card' },
        },
      },
    };

    const res2 = await webhookService.processStripeEvent(chargeFailedEvent as any);
    assert.strictEqual(res2.handled, true);

    // Because chargeId was identical, attempt history was NOT duplicated!
    const ordAfterCharge = await orderRepository.findById('ord_webhook');
    assert.strictEqual(
      ordAfterCharge?.attempt?.history?.length,
      1,
      'Attempt history must be deduplicated across paired charge.failed and payment_intent.payment_failed events'
    );

    // 3. Webhook idempotency test: resending the EXACT same webhook event evt_pi_failed_101
    const resDuplicate = await webhookService.processStripeEvent(piFailedEvent as any);
    assert.strictEqual(resDuplicate.handled, true);
    assert.strictEqual(
      (await orderRepository.findById('ord_webhook'))?.attempt?.history?.length,
      1,
      'Webhook duplicate event must be dropped idempotently'
    );
  });

  console.log(`\n🎉 Results: ${passedTests}/${totalTests} tests passed!`);
  process.exit(passedTests === totalTests ? 0 : 1);
}

runTestSuite().catch((err) => {
  console.error('Fatal test error:', err);
  process.exit(1);
});

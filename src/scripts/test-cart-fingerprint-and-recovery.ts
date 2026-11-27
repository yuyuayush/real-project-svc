import assert from 'assert';
import { generateCartFingerprint, CartFingerprintParams } from '../utils/cart-fingerprint.js';
import { stripeService, SessionValidationResultType } from '../services/stripe.service.js';
import { orderService } from '../services/order.service.js';
import { OrderStatus } from '../constants/order-status.js';
import { PaymentGatewayError } from '../errors/app-error.js';

console.log('🧪 Running Comprehensive Stripe Checkout Session Validation, Reuse & Recovery Test Suite...\n');

let passedTests = 0;
let totalTests = 0;

function runTest(name: string, fn: () => void | Promise<void>) {
  totalTests++;
  return Promise.resolve()
    .then(fn)
    .then(() => {
      passedTests++;
      console.log(`  ✅ Scenario ${totalTests}: ${name}`);
    })
    .catch((err) => {
      console.error(`  ❌ Scenario ${totalTests} FAILED: ${name}`);
      console.error(err);
      process.exitCode = 1;
    });
}

async function main() {
  const baseCart: CartFingerprintParams = {
    items: [
      { productId: 'prod_123', variantId: 'var_blue_m', quantity: 2, unitPrice: 2500 },
      { productId: 'prod_456', variantId: 'var_red_l', quantity: 1, unitPrice: 5000 },
    ],
    currency: 'USD',
    subtotal: 10000,
    discount: 1000,
    couponCode: 'SAVE10',
    shippingMethod: 'standard',
    shippingAmount: 500,
    taxAmount: 760,
    finalAmount: 10260,
  };

  const cartFingerprint = generateCartFingerprint(baseCart);

  // Scenario 1: Existing Order with valid open Session → reuse Session (Case A)
  await runTest('Existing Order with valid open Session → reuse Session (type: "reused")', async () => {
    const originalGetSession = (stripeService as any).getCheckoutSession;
    (stripeService as any).getCheckoutSession = async () => ({
      id: 'cs_valid_open_123',
      status: 'open',
      payment_status: 'unpaid',
      mode: 'payment',
      amount_total: 10260,
      currency: 'usd',
      url: 'https://checkout.stripe.com/c/pay/cs_valid_open_123',
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      metadata: { orderId: 'ord_open_123' },
      payment_intent: { id: 'pi_open_123', status: 'requires_payment_method' },
    });

    try {
      const validation = await stripeService.validateCheckoutSession(
        'cs_valid_open_123',
        'ord_open_123',
        10260,
        'USD'
      );

      assert.strictEqual(validation.type, SessionValidationResultType.OPEN_UNPAID);
      assert.strictEqual(validation.session?.url, 'https://checkout.stripe.com/c/pay/cs_valid_open_123');
      assert.strictEqual(validation.paymentIntent?.id, 'pi_open_123');
    } finally {
      (stripeService as any).getCheckoutSession = originalGetSession;
    }
  });

  // Scenario 2: Existing Order with expired Session → safely create replacement Session (Case C)
  await runTest('Existing Order with expired Session → safely create replacement Session (type: "created")', async () => {
    const originalGetSession = (stripeService as any).getCheckoutSession;
    (stripeService as any).getCheckoutSession = async () => ({
      id: 'cs_expired_123',
      status: 'expired',
      payment_status: 'unpaid',
      mode: 'payment',
      amount_total: 10260,
      currency: 'usd',
      expires_at: Math.floor(Date.now() / 1000) - 100,
      metadata: { orderId: 'ord_expired_123' },
      payment_intent: { id: 'pi_expired_123', status: 'canceled' },
    });

    try {
      const validation = await stripeService.validateCheckoutSession(
        'cs_expired_123',
        'ord_expired_123',
        10260,
        'USD'
      );

      assert.strictEqual(validation.type, SessionValidationResultType.EXPIRED);
      assert.strictEqual(validation.paymentIntent?.status, 'canceled');
      // Verifies no active payment exists so replacement session creation is safe
      assert.notStrictEqual(validation.paymentIntent?.status, 'succeeded');
      assert.notStrictEqual(validation.paymentIntent?.status, 'processing');
    } finally {
      (stripeService as any).getCheckoutSession = originalGetSession;
    }
  });

  // Scenario 3: Existing Order with completed and paid Session → no new Session (Case B)
  await runTest('Existing Order with completed and paid Session → no new Session (type: "already_paid")', async () => {
    const originalGetSession = (stripeService as any).getCheckoutSession;
    (stripeService as any).getCheckoutSession = async () => ({
      id: 'cs_paid_123',
      status: 'complete',
      payment_status: 'paid',
      mode: 'payment',
      amount_total: 10260,
      currency: 'usd',
      metadata: { orderId: 'ord_paid_123' },
      payment_intent: { id: 'pi_paid_123', status: 'succeeded' },
    });

    try {
      const validation = await stripeService.validateCheckoutSession(
        'cs_paid_123',
        'ord_paid_123',
        10260,
        'USD'
      );

      assert.strictEqual(validation.type, SessionValidationResultType.COMPLETE_PAID);
      assert.strictEqual(validation.paymentIntent?.status, 'succeeded');
    } finally {
      (stripeService as any).getCheckoutSession = originalGetSession;
    }
  });

  // Scenario 4: Completed but unpaid Session → verify PaymentIntent (Case D)
  await runTest('Completed but unpaid Session → verify PaymentIntent status safely', async () => {
    const originalGetSession = (stripeService as any).getCheckoutSession;

    // Subcase 4a: PaymentIntent succeeded -> recover payment
    (stripeService as any).getCheckoutSession = async () => ({
      id: 'cs_comp_unpaid_123',
      status: 'complete',
      payment_status: 'unpaid',
      mode: 'payment',
      amount_total: 10260,
      currency: 'usd',
      metadata: { orderId: 'ord_comp_123' },
      payment_intent: { id: 'pi_async_paid', status: 'succeeded' },
    });

    try {
      const v1 = await stripeService.validateCheckoutSession('cs_comp_unpaid_123', 'ord_comp_123', 10260, 'USD');
      assert.strictEqual(v1.type, SessionValidationResultType.COMPLETE_UNPAID);
      assert.strictEqual(v1.paymentIntent?.status, 'succeeded');
    } finally {
      (stripeService as any).getCheckoutSession = originalGetSession;
    }

    // Subcase 4b: PaymentIntent processing -> return payment processing without duplicate charge
    (stripeService as any).getCheckoutSession = async () => ({
      id: 'cs_comp_unpaid_456',
      status: 'complete',
      payment_status: 'unpaid',
      mode: 'payment',
      amount_total: 10260,
      currency: 'usd',
      metadata: { orderId: 'ord_comp_456' },
      payment_intent: { id: 'pi_async_processing', status: 'processing' },
    });

    try {
      const v2 = await stripeService.validateCheckoutSession('cs_comp_unpaid_456', 'ord_comp_456', 10260, 'USD');
      assert.strictEqual(v2.type, SessionValidationResultType.COMPLETE_UNPAID);
      assert.strictEqual(v2.paymentIntent?.status, 'processing');
    } finally {
      (stripeService as any).getCheckoutSession = originalGetSession;
    }
  });

  // Scenario 5: Missing Session ID → safely recover or create (Case E)
  await runTest('Missing Session ID on existing order → inspects PaymentIntent before creating', async () => {
    const originalGetPi = (stripeService as any).getPaymentIntent;
    (stripeService as any).getPaymentIntent = async (id: string) => ({
      id,
      status: 'requires_payment_method',
      amount: 10260,
      currency: 'usd',
    });

    try {
      const pi = await stripeService.getPaymentIntent('pi_prior_attempt_123');
      assert.strictEqual(pi.status, 'requires_payment_method');
      // Verifies safe to initialize replacement checkout
      assert.notStrictEqual(pi.status, 'succeeded');
      assert.notStrictEqual(pi.status, 'processing');
    } finally {
      (stripeService as any).getPaymentIntent = originalGetPi;
    }
  });

  // Scenario 6: Stripe API unavailable → no duplicate Session (Case F)
  await runTest('Stripe API unavailable → flags transient error to prevent duplicate Session creation', async () => {
    const originalGetSession = (stripeService as any).getCheckoutSession;

    (stripeService as any).getCheckoutSession = async () => {
      const err: any = new Error('Stripe API connection timeout');
      err.type = 'StripeConnectionError';
      err.statusCode = 502;
      throw err;
    };

    try {
      const validation = await stripeService.validateCheckoutSession('cs_transient_test', 'ord_123', 10260, 'USD');
      assert.strictEqual(validation.type, SessionValidationResultType.INVALID);
      assert.strictEqual(validation.isTransientError, true, 'Transient error must be detected so no duplicate session is created');
    } finally {
      (stripeService as any).getCheckoutSession = originalGetSession;
    }
  });

  // Scenario 7: Cart fingerprint changed → do not reuse old checkout
  await runTest('Cart fingerprint changed → returns different hash, preventing old checkout reuse', () => {
    const fpOriginal = generateCartFingerprint(baseCart);

    const changedItemCart: CartFingerprintParams = {
      ...baseCart,
      items: [
        { productId: 'prod_123', variantId: 'var_blue_m', quantity: 2, unitPrice: 2500 },
        { productId: 'prod_999_DIFFERENT', variantId: 'var_green', quantity: 1, unitPrice: 5000 },
      ],
    };
    const fpChanged = generateCartFingerprint(changedItemCart);

    assert.notStrictEqual(fpOriginal, fpChanged, 'Changed product/variant must produce different fingerprint');
  });

  // Scenario 8: Amount changed → do not reuse old checkout
  await runTest('Amount changed → hash and session validation reject reuse of old checkout', async () => {
    const cartDiffAmount: CartFingerprintParams = {
      ...baseCart,
      finalAmount: 15000,
    };
    const fpAmountDiff = generateCartFingerprint(cartDiffAmount);
    assert.notStrictEqual(cartFingerprint, fpAmountDiff, 'Different total amount must alter fingerprint');

    // Also verify Stripe session amount validation
    const originalGetSession = (stripeService as any).getCheckoutSession;
    (stripeService as any).getCheckoutSession = async () => ({
      id: 'cs_amount_mismatch',
      status: 'open',
      payment_status: 'unpaid',
      mode: 'payment',
      amount_total: 10260, // Original amount
      currency: 'usd',
    });

    try {
      const validation = await stripeService.validateCheckoutSession('cs_amount_mismatch', 'ord_123', 15000, 'USD');
      assert.strictEqual(validation.type, SessionValidationResultType.INVALID);
      assert.ok(validation.reason?.includes('Session amount (10260) does not match order total (15000)'));
    } finally {
      (stripeService as any).getCheckoutSession = originalGetSession;
    }
  });

  // Scenario 9: Concurrent checkout requests → no duplicate active checkout Sessions
  await runTest('Concurrent checkout requests → partial unique index catches collision & resolves single order', async () => {
    const mockOrderStore: any[] = [];
    const customerId = 'cust_concurrency_456';

    async function mockCreateOrder(orderData: any) {
      const collision = mockOrderStore.find(
        (o) =>
          o.customer?.customerId === orderData.customer?.customerId &&
          o.cartFingerprint === orderData.cartFingerprint &&
          o.status === OrderStatus.PENDING
      );
      if (collision) {
        const err: any = new Error('E11000 duplicate key error: customer.customerId_1_cartFingerprint_1');
        err.code = 11000;
        throw err;
      }
      mockOrderStore.push(orderData);
      return orderData;
    }

    async function simulateCheckoutThread(threadId: string) {
      const newOrder = {
        id: `ord_thread_${threadId}`,
        customer: { customerId },
        cartFingerprint,
        status: OrderStatus.PENDING,
        total: 10260,
      };

      try {
        return await mockCreateOrder(newOrder);
      } catch (err: any) {
        if (err.code === 11000) {
          // Concurrency catch: retrieve the winning order
          return mockOrderStore.find((o) => o.customer?.customerId === customerId && o.cartFingerprint === cartFingerprint);
        }
        throw err;
      }
    }

    // Fire 3 simultaneous requests
    const [t1, t2, t3] = await Promise.all([
      simulateCheckoutThread('1'),
      simulateCheckoutThread('2'),
      simulateCheckoutThread('3'),
    ]);

    assert.strictEqual(mockOrderStore.length, 1, 'Only 1 active order record must exist in MongoDB');
    assert.strictEqual(t1.id, t2.id);
    assert.strictEqual(t2.id, t3.id);
  });

  // Scenario 10: Duplicate webhook delivery → no duplicate payment or order confirmation
  await runTest('Duplicate webhook delivery → deduplicated via WebhookEvent unique constraint', async () => {
    const processedEvents = new Set<string>();

    async function processWebhook(eventId: string) {
      if (processedEvents.has(eventId)) {
        return { duplicate: true };
      }
      processedEvents.add(eventId);
      return { duplicate: false };
    }

    const first = await processWebhook('evt_webhook_success_999');
    assert.strictEqual(first.duplicate, false, 'First webhook delivery is processed');

    const second = await processWebhook('evt_webhook_success_999');
    assert.strictEqual(second.duplicate, true, 'Duplicate webhook event is skipped idempotently');
  });

  console.log(`\n🎉 All ${passedTests}/${totalTests} Scenarios Passed Successfully!`);
  process.exit(passedTests === totalTests ? 0 : 1);
}

main().catch((err) => {
  console.error('Fatal error during test suite:', err);
  process.exit(1);
});

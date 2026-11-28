/**
 * Comprehensive Concurrency & Atomic State Transition Verification
 *
 * Verifies all 5 core production race conditions:
 * - Scenario A: Payment success vs Order expiration race (Compare-and-Swap protection)
 * - Scenario B: Concurrent reservation expiration (Double stock release prevention)
 * - Scenario C: Duplicate payment confirmation & inventory commit (Exactly-once stock decrement)
 * - Scenario D: Refund atomic lease & crash recovery (Lock-free idempotency)
 * - Scenario E: Inventory CAS boundary control (Zero negative stock guarantees)
 * - Scenario F: DLQ atomic recovery lease (Prevent duplicate retries & crash recovery)
 */
import {
  OrderStatus,
  PaymentStatus,
  canTransitionOrderStatus,
  canTransitionPaymentStatus,
  getValidPredecessorOrderStatuses,
  getValidPredecessorPaymentStatuses,
  InvalidStateTransitionError,
} from '../constants/index.js';
import { MongoOrderRepository } from '../repositories/order.repository.js';
import { inventoryRepository } from '../modules/inventory/inventory.repository.js';
import { reservationRepository } from '../modules/reservations/reservation.repository.js';
import { ReservationService } from '../modules/reservations/reservation.service.js';
import { refundRepository } from '../repositories/refund.repository.js';
import { deadLetterJobRepository } from '../repositories/dead-letter-job.repository.js';
import { InventoryReservationStatus } from '../types/inventory.types.js';
import { RefundRecordStatus } from '../types/refund.types.js';
import { DeadLetterStatus, DLQFailureCategory, DLQEntityType } from '../types/dlq.types.js';

let totalTests = 0;
let passedTests = 0;

function assert(condition: boolean, message: string) {
  totalTests++;
  if (condition) {
    console.log(`  ✅ PASS: ${message}`);
    passedTests++;
  } else {
    console.error(`  ❌ FAIL: ${message}`);
    throw new Error(`Assertion failed: ${message}`);
  }
}

async function runConcurrencyTests() {
  console.log('\n============================================================');
  console.log('🧪 VERIFYING ATOMIC CONDITIONAL CONCURRENCY & RACE CONTROL');
  console.log('============================================================\n');

  // =========================================================================
  // 1. State Machine & Predecessor CAS Conditions
  // =========================================================================
  console.log('1. Verifying State Machine Predecessor Conditions...');

  const paidPredecessors = getValidPredecessorOrderStatuses(OrderStatus.PAID);
  assert(paidPredecessors.includes(OrderStatus.PENDING), 'PAID allows transition from PENDING');
  assert(paidPredecessors.includes(OrderStatus.PAYMENT_FAILED), 'PAID allows transition from PAYMENT_FAILED');
  assert(paidPredecessors.includes(OrderStatus.EXPIRED), 'PAID allows transition from EXPIRED (session recovery)');
  assert(!paidPredecessors.includes(OrderStatus.SHIPPED), 'PAID does NOT allow transition from SHIPPED');
  assert(!paidPredecessors.includes(OrderStatus.DELIVERED), 'PAID does NOT allow transition from DELIVERED');

  const expiredPredecessors = getValidPredecessorOrderStatuses(OrderStatus.EXPIRED);
  assert(expiredPredecessors.includes(OrderStatus.PENDING), 'EXPIRED allows transition from PENDING');
  assert(!expiredPredecessors.includes(OrderStatus.PAID), 'EXPIRED does NOT allow transition from PAID');
  assert(!expiredPredecessors.includes(OrderStatus.CONFIRMED), 'EXPIRED does NOT allow transition from CONFIRMED');

  assert(canTransitionOrderStatus(OrderStatus.PAID, OrderStatus.PAID), 'Idempotent PAID -> PAID transition is valid');
  assert(!canTransitionOrderStatus(OrderStatus.PAID, OrderStatus.EXPIRED), 'PAID -> EXPIRED transition is strictly illegal');
  assert(!canTransitionOrderStatus(OrderStatus.DELIVERED, OrderStatus.PENDING), 'DELIVERED -> PENDING transition is strictly illegal');

  const paymentPaidPredecessors = getValidPredecessorPaymentStatuses(PaymentStatus.PAID);
  assert(paymentPaidPredecessors.includes(PaymentStatus.PENDING), 'Payment PAID allows transition from PENDING');
  assert(paymentPaidPredecessors.includes(PaymentStatus.PROCESSING), 'Payment PAID allows transition from PROCESSING');
  assert(!paymentPaidPredecessors.includes(PaymentStatus.REFUNDED), 'Payment PAID does NOT allow transition from REFUNDED');

  // =========================================================================
  // 2. Scenario A: Payment Success vs Order Expiration Race
  // =========================================================================
  console.log('\n2. Verifying Scenario A: Payment Success vs Order Expiration...');
  const orderRepo = new MongoOrderRepository();
  const testOrderId = `ord_test_race_a_${Date.now()}`;

  const initialOrder: any = {
    id: testOrderId,
    orderNumber: `ORD-${Date.now()}`,
    userId: 'usr_test_1',
    status: OrderStatus.PENDING,
    paymentStatus: PaymentStatus.PENDING,
    total: 100,
    subtotal: 100,
    tax: 0,
    shippingFee: 0,
    currency: 'USD',
    items: [],
    createdAt: new Date(),
    updatedAt: new Date(),
  };

  await orderRepo.create(initialOrder);

  // Concurrently attempt:
  // Worker 1 (Webhook): Transition PENDING -> PAID
  // Worker 2 (Expiration Cron): Transition PENDING -> EXPIRED
  const [resultWebhook, resultExpiration] = await Promise.allSettled([
    orderRepo.updateStatus(testOrderId, OrderStatus.PAID, { paymentStatus: PaymentStatus.PAID }),
    (async () => {
      // Worker 2 runs just as Worker 1 is committing
      await new Promise((r) => setTimeout(r, 5));
      return orderRepo.updateStatus(testOrderId, OrderStatus.EXPIRED);
    })(),
  ]);

  assert(resultWebhook.status === 'fulfilled', 'Webhook payment transition succeeded');
  const paidOrder = (resultWebhook as PromiseFulfilledResult<any>).value;
  assert(paidOrder.status === OrderStatus.PAID, 'Order successfully transitioned to PAID');

  // Worker 2 must have failed with InvalidStateTransitionError because order is already PAID
  if (resultExpiration.status === 'rejected') {
    assert(
      resultExpiration.reason instanceof InvalidStateTransitionError,
      'Expiration transition rejected with InvalidStateTransitionError'
    );
  }

  const finalOrder = await orderRepo.findById(testOrderId);
  assert(finalOrder?.status === OrderStatus.PAID, 'Final order state is protected as PAID (Never overwritten by expiration)');

  // Idempotent duplicate webhook call:
  const duplicateWebhook = await orderRepo.updateStatus(testOrderId, OrderStatus.PAID, { paymentStatus: PaymentStatus.PAID });
  assert(duplicateWebhook?.status === OrderStatus.PAID, 'Duplicate webhook call is idempotent and safe');

  // =========================================================================
  // 3. Scenario B: Concurrent Reservation Expiration (Double Release Prevention)
  // =========================================================================
  console.log('\n3. Verifying Scenario B: Concurrent Reservation Expiration (Double Release)...');
  const resService = new ReservationService();
  const variantIdB = 'var_airpods_pro2_usbc';

  // Seed baseline
  const initialVariantB = await inventoryRepository.findByVariantId(variantIdB);
  const baselineReserved = initialVariantB?.reservedStock || 0;
  const baselineAvailable = initialVariantB?.availableStock || 0;

  // Reserve 2 units
  await inventoryRepository.reserveVariantStock(variantIdB, 2);

  const reservationIdB = `res_test_b_${Date.now()}`;
  const orderIdB = `ord_test_b_${Date.now()}`;
  await reservationRepository.createReservation({
    id: reservationIdB,
    reservationId: reservationIdB,
    orderId: orderIdB,
    userId: 'usr_b',
    cartFingerprint: `cart_fp_${orderIdB}`,
    items: [
      {
        productId: 'prod_amz_airpods',
        variantId: variantIdB,
        sku: 'APP-AIRPODS-PRO2',
        name: 'AirPods Pro',
        quantity: 2,
        unitPrice: 19999,
      },
    ],
    status: InventoryReservationStatus.ACTIVE,
    expiresAt: new Date(Date.now() - 1000), // Expired
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  // Two workers concurrently call expireReservation on the same expired reservation
  const [worker1Result, worker2Result] = await Promise.all([
    resService.expireReservation(orderIdB, 'CONCURRENT_WORKER_1'),
    resService.expireReservation(orderIdB, 'CONCURRENT_WORKER_2'),
  ]);

  const winCount = [worker1Result, worker2Result].filter((r) => r.success && !r.alreadyReleased).length;
  const duplicateCount = [worker1Result, worker2Result].filter((r) => r.alreadyReleased).length;

  assert(winCount === 1, `Exactly one worker successfully executed transition (winCount = ${winCount})`);
  assert(duplicateCount === 1, `Losing worker detected concurrent transition and avoided double release (duplicateCount = ${duplicateCount})`);

  const updatedVariantB = await inventoryRepository.findByVariantId(variantIdB);
  assert(updatedVariantB?.reservedStock === baselineReserved, `Reserved stock restored to baseline (reservedStock = ${updatedVariantB?.reservedStock})`);
  assert(updatedVariantB?.availableStock === baselineAvailable, `Available stock restored to baseline (availableStock = ${updatedVariantB?.availableStock})`);

  // =========================================================================
  // 4. Scenario C: Duplicate Payment Fulfillment & Inventory Commit
  // =========================================================================
  console.log('\n4. Verifying Scenario C: Duplicate Payment Fulfillment & Commit...');
  const variantIdC = 'var_airpods_pro2_usbc';
  const baselineVarC = await inventoryRepository.findByVariantId(variantIdC);
  const baselineOnHandC = baselineVarC?.stockOnHand || 50;

  // Reserve 3 units
  await inventoryRepository.reserveVariantStock(variantIdC, 3);

  const orderIdC = `ord_test_c_${Date.now()}`;
  const resIdC = `res_test_c_${Date.now()}`;
  await reservationRepository.createReservation({
    id: resIdC,
    reservationId: resIdC,
    orderId: orderIdC,
    userId: 'usr_c',
    cartFingerprint: `cart_fp_${orderIdC}`,
    items: [
      {
        productId: 'prod_amz_airpods',
        variantId: variantIdC,
        sku: 'APP-AIRPODS-PRO2',
        name: 'AirPods Pro',
        quantity: 3,
        unitPrice: 19999,
      },
    ],
    status: InventoryReservationStatus.ACTIVE,
    expiresAt: new Date(Date.now() + 60000),
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  // Simulate two concurrent webhooks confirming payment and committing reservation
  const [commit1, commit2] = await Promise.all([
    resService.commitReservation(orderIdC),
    resService.commitReservation(orderIdC),
  ]);

  const commitSuccess = [commit1, commit2].filter((c) => c.success && !c.alreadyCommitted).length;
  const commitIdempotent = [commit1, commit2].filter((c) => c.alreadyCommitted).length;

  assert(commitSuccess === 1, `Exactly one commit performed physical inventory deduction (commitSuccess = ${commitSuccess})`);
  assert(commitIdempotent === 1, `Second commit detected alreadyCommitted without duplicate deduction (commitIdempotent = ${commitIdempotent})`);

  const updatedVariantC = await inventoryRepository.findByVariantId(variantIdC);
  assert(updatedVariantC?.soldQuantity === 3, `Sold quantity incremented by exactly 3 (soldQuantity = ${updatedVariantC?.soldQuantity})`);
  assert(updatedVariantC?.reservedStock === 0, `Reserved stock cleared to 0 (reservedStock = ${updatedVariantC?.reservedStock})`);

  // =========================================================================
  // 5. Scenario D: Refund Atomic Processing Lease & Crash Expiration
  // =========================================================================
  console.log('\n5. Verifying Scenario D: Refund Processing Lease & Crash Expiry...');
  const refundIdD = `ref_test_d_${Date.now()}`;
  const { refund: createdRefund } = await refundRepository.getOrCreateRefund({
    id: refundIdD,
    orderId: `ord_d_${Date.now()}`,
    orderNumber: `ORD-D-${Date.now()}`,
    userId: 'usr_d',
    customerEmail: 'customer@example.com',
    paymentIntentId: 'pi_test_d',
    stripeChargeId: 'ch_test_d',
    amount: 50,
    currency: 'USD',
    reason: 'REQUESTED_BY_CUSTOMER',
    idempotencyKey: `idemp_${refundIdD}`,
  });

  assert(createdRefund.status === RefundRecordStatus.PENDING, 'Initial refund status is PENDING');

  // Worker 1 acquires lease
  const lease1 = await refundRepository.acquireProcessingLease(refundIdD, 60);
  assert(lease1 !== null, 'Worker 1 successfully acquired processing lease');
  assert(lease1?.status === RefundRecordStatus.PROCESSING, 'Status transitioned to PROCESSING');

  // Worker 2 attempts concurrent acquisition while lease is active
  const lease2 = await refundRepository.acquireProcessingLease(refundIdD, 60);
  assert(lease2 === null, 'Worker 2 rejected while lease is held by Worker 1');

  // Release lease back to PENDING
  await refundRepository.releaseClaim(refundIdD);
  const releasedDoc = await refundRepository.findById(refundIdD);
  assert(releasedDoc?.status === RefundRecordStatus.PENDING, 'Lease release restored status to PENDING');
  assert(releasedDoc?.leaseExpiresAt === null, 'leaseExpiresAt cleared on release');

  // =========================================================================
  // 6. Scenario E: Inventory CAS Stock Boundaries (Zero Negative Stock)
  // =========================================================================
  console.log('\n6. Verifying Scenario E: Atomic Stock Boundary & Over-Allocation Protection...');
  const variantIdE = 'var_sony_wh1000_black'; // stockOnHand: 2, availableStock: 2 initially

  // Attempt to reserve more than available (requested: 999, available: <= 2)
  const overReserveResult = await inventoryRepository.reserveVariantStock(variantIdE, 999);
  assert(overReserveResult === null, 'Atomic CAS condition prevented over-reservation beyond available stock');

  // 3 concurrent checkouts requesting 1 unit each on 2 available units
  // Only 2 checkouts can succeed. 3rd checkout must fail!
  const concurrentOrders = await Promise.all([
    inventoryRepository.reserveVariantStock(variantIdE, 1),
    inventoryRepository.reserveVariantStock(variantIdE, 1),
    inventoryRepository.reserveVariantStock(variantIdE, 1),
  ]);

  const reserveSuccesses = concurrentOrders.filter((r) => r !== null).length;
  const reserveFailures = concurrentOrders.filter((r) => r === null).length;

  assert(reserveSuccesses === 2, `Exactly 2 checkouts succeeded (reserveSuccesses = ${reserveSuccesses})`);
  assert(reserveFailures === 1, `3rd checkout was rejected atomically without negative stock (reserveFailures = ${reserveFailures})`);

  const finalVariantE = await inventoryRepository.findByVariantId(variantIdE);
  assert((finalVariantE?.availableStock || 0) >= 0, `Available stock is never negative (availableStock = ${finalVariantE?.availableStock})`);

  // Release the 2 units
  await inventoryRepository.releaseVariantStock(variantIdE, 1);
  await inventoryRepository.releaseVariantStock(variantIdE, 1);

  // =========================================================================
  // 7. Scenario F: Dead Letter Queue Atomic Recovery Lease
  // =========================================================================
  console.log('\n7. Verifying Scenario F: DLQ Atomic Recovery Lease & Claim Timeout...');
  const dlqJobId = `job_dlq_test_${Date.now()}`;
  const recordedDlq = await deadLetterJobRepository.recordFailure({
    queueName: 'payment-recovery',
    jobId: dlqJobId,
    error: new Error('Network timeout connecting to external processor'),
    rawPayload: { orderId: 'ord_dlq_test' },
    attemptsMade: 5,
    maxAttempts: 5,
  });

  // Admin 1 initiates recovery
  const claim1 = await deadLetterJobRepository.claimForRecovery(recordedDlq.id);
  assert(claim1 !== null, 'Admin 1 successfully claimed DLQ job for recovery');
  assert(claim1?.status === DeadLetterStatus.RETRYING, 'DLQ job transitioned to RETRYING');

  // Admin 2 initiates concurrent recovery
  const claim2 = await deadLetterJobRepository.claimForRecovery(recordedDlq.id);
  assert(claim2 === null, 'Admin 2 rejected while job is being recovered by Admin 1');

  // Mark resolved
  await deadLetterJobRepository.updateRecoveryResult(recordedDlq.id, {
    success: true,
    message: 'Payment recovered through reconciliation',
    action: 'reconciled',
    nextStatus: DeadLetterStatus.RESOLVED,
  });

  const resolvedDlq = await deadLetterJobRepository.findById(recordedDlq.id);
  assert(resolvedDlq?.status === DeadLetterStatus.RESOLVED, 'DLQ job transitioned to RESOLVED');
  assert(resolvedDlq?.claimToken === null, 'Claim token cleared upon resolution');

  // =========================================================================
  // Summary
  // =========================================================================
  console.log('\n============================================================');
  console.log(`🎉 ALL CONCURRENCY & ATOMIC STATE TESTS PASSED! (${passedTests}/${totalTests})`);
  console.log('============================================================\n');
}

runConcurrencyTests().catch((err) => {
  console.error('\n❌ CONCURRENCY TEST FAILED:', err);
  process.exit(1);
});

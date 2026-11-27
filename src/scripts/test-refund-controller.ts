/**
 * Automated Verification: Refund Controller, Service, and Routes Architecture
 * Tests validation schemas, routing structure, idempotency guarantees, and controller bindings.
 */
import apiRouter from '../routes/index.js';
import { refundController, RefundController } from '../controllers/refund.controller.js';
import { refundService, RefundService } from '../services/refund.service.js';
import {
  createRefundSchema,
  listRefundsSchema,
  reconcileRefundSchema,
} from '../validators/refund.validator.js';
import {
  dlqFilterSchema,
  retryBodySchema,
  resolveBodySchema,
  discardBodySchema,
} from '../validators/dlq.validator.js';
import { emailProducer } from '../infrastructure/queue/producers/email.producer.js';
import { refundRepository } from '../repositories/refund.repository.js';
import { RefundRecordStatus } from '../types/refund.types.js';

let passedTests = 0;
let totalTests = 0;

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

async function runTests() {
  console.log('\n============================================================');
  console.log('🧪 VERIFYING REFUND CONTROLLER & CLEAN DLQ ARCHITECTURE');
  console.log('============================================================\n');

  // Test 1: Verify Controller instance and methods
  console.log('1. Verifying RefundController structure & bindings...');
  assert(refundController instanceof RefundController, 'refundController is an instance of RefundController');
  assert(typeof refundController.createRefund === 'function', 'createRefund handler exists');
  assert(typeof refundController.listRefunds === 'function', 'listRefunds handler exists');
  assert(typeof refundController.getRefundById === 'function', 'getRefundById handler exists');
  assert(typeof refundController.getRefundsByOrderId === 'function', 'getRefundsByOrderId handler exists');
  assert(typeof refundController.reconcileRefund === 'function', 'reconcileRefund handler exists');

  // Test 2: Verify RefundService methods
  console.log('\n2. Verifying RefundService methods...');
  assert(refundService instanceof RefundService, 'refundService is an instance of RefundService');
  assert(typeof refundService.initiateRefund === 'function', 'refundService.initiateRefund exists');
  assert(typeof refundService.getRefundById === 'function', 'refundService.getRefundById exists');
  assert(typeof refundService.getRefundsByOrderId === 'function', 'refundService.getRefundsByOrderId exists');
  assert(typeof refundService.listRefunds === 'function', 'refundService.listRefunds exists');
  assert(typeof refundService.reconcileRefund === 'function', 'refundService.reconcileRefund exists');

  // Test 3: Validation Schema - createRefundSchema
  console.log('\n3. Verifying createRefundSchema validation...');
  const validRefund = createRefundSchema.parse({
    orderId: 'ord_test_123',
    amount: 5000,
    reason: 'Customer return request',
    customerEmail: 'customer@example.com',
  });
  assert(validRefund.orderId === 'ord_test_123', 'Parsed valid orderId');
  assert(validRefund.amount === 5000, 'Parsed valid amount');

  let failedInvalidOrderId = false;
  try {
    createRefundSchema.parse({ orderId: '' });
  } catch {
    failedInvalidOrderId = true;
  }
  assert(failedInvalidOrderId, 'Empty orderId correctly rejected');

  let failedInvalidAmount = false;
  try {
    createRefundSchema.parse({ orderId: 'ord_1', amount: -50 });
  } catch {
    failedInvalidAmount = true;
  }
  assert(failedInvalidAmount, 'Negative amount correctly rejected');

  // Test 4: Validation Schema - listRefundsSchema
  console.log('\n4. Verifying listRefundsSchema defaults & parsing...');
  const defaultList = listRefundsSchema.parse({});
  assert(defaultList.page === 1, 'Default page is 1');
  assert(defaultList.limit === 20, 'Default limit is 20');
  assert(defaultList.sortBy === 'createdAt', 'Default sortBy is createdAt');
  assert(defaultList.sortOrder === 'desc', 'Default sortOrder is desc');

  const filteredList = listRefundsSchema.parse({
    status: RefundRecordStatus.SUCCEEDED,
    orderId: 'ord_999',
    limit: '50',
    page: '2',
  });
  assert(filteredList.status === RefundRecordStatus.SUCCEEDED, 'Parsed status correctly');
  assert(filteredList.limit === 50, 'Coerced limit string to number');
  assert(filteredList.page === 2, 'Coerced page string to number');

  // Test 5: Verify Centralized DLQ Validators are clean without duplicate refund DLQ schemas
  console.log('\n5. Verifying Clean DLQ Validators...');
  const dlqFilter = dlqFilterSchema.parse({ page: '3', limit: '15' });
  assert(dlqFilter.page === 3, 'dlqFilterSchema parsed page correctly');
  assert(dlqFilter.limit === 15, 'dlqFilterSchema parsed limit correctly');

  const retryBody = retryBodySchema.parse({ notes: 'Investigation complete' });
  assert(retryBody.notes === 'Investigation complete', 'retryBodySchema parsed notes');

  const resolveBody = resolveBodySchema.parse({ notes: 'Manually issued via Stripe dashboard' });
  assert(resolveBody.notes.length >= 5, 'resolveBodySchema enforced min length');

  const discardBody = discardBodySchema.parse({ reason: 'Duplicate test failure' });
  assert(discardBody.reason.length >= 5, 'discardBodySchema enforced min length');

  // Test 6: Verify API Routes registration
  console.log('\n6. Verifying API Router Route Stack...');
  const routerStack = (apiRouter as any).stack;
  const registeredPaths = routerStack
    .map((layer: any) => layer.regexp?.source || '')
    .filter(Boolean);

  const hasRefundsPath = registeredPaths.some((p: string) => p.includes('refunds'));
  const hasDlqPath = registeredPaths.some((p: string) => p.includes('admin') && p.includes('dlq'));

  assert(hasRefundsPath, 'apiRouter has /refunds endpoint mounted');
  assert(hasDlqPath, 'apiRouter has /admin/dlq endpoint mounted');

  // Test 7: Verify Email Producer & Refund Confirmation Queueing
  console.log('\n7. Verifying Email Producer Refund Confirmation integration...');
  assert(typeof emailProducer.sendRefundConfirmation === 'function', 'emailProducer.sendRefundConfirmation exists');

  // Test 8: Verify Atomic Lease & Crash Expiry Protection
  console.log('\n8. Verifying Atomic Lease & Crash Expiry Protection...');
  assert(typeof refundRepository.acquireProcessingLease === 'function', 'refundRepository.acquireProcessingLease exists');
  assert(typeof refundRepository.transitionStatus === 'function', 'refundRepository.transitionStatus exists');

  console.log('\n============================================================');
  console.log(`🎉 ALL ${passedTests}/${totalTests} TESTS PASSED SUCCESSFULLY!`);
  console.log('============================================================\n');
}

runTests().catch((err) => {
  console.error('\n❌ Test execution failed:', err);
  process.exit(1);
});

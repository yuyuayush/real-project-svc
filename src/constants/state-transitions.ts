import { OrderStatus, PaymentStatus } from './enums.js';
import { BadRequestError } from '../shared/errors/index.js';

/**
 * Domain error thrown when an illegal status transition is attempted
 * on an Order or Payment entity.
 */
export class InvalidStateTransitionError extends BadRequestError {
  public readonly code = 'INVALID_STATE_TRANSITION';

  constructor(entity: 'Order' | 'Payment', from: string, to: string, entityId?: string) {
    const idMsg = entityId ? ` for ${entity.toLowerCase()} '${entityId}'` : '';
    super(
      `Illegal ${entity.toLowerCase()} status transition from '${from}' to '${to}'${idMsg}`,
      'INVALID_STATE_TRANSITION',
      { entity, from, to, entityId }
    );
  }
}

/**
 * Valid state transitions for OrderStatus.
 * Controls the permissible lifecycle progression for e-commerce orders:
 *
 * PENDING -> [PAID, CONFIRMED, PAYMENT_FAILED, CANCELLED, EXPIRED]
 * PAYMENT_FAILED -> [PENDING, PAID, CONFIRMED, CANCELLED, EXPIRED] (allows checkout retry)
 * PAID / CONFIRMED -> [PROCESSING, SHIPPED, REFUNDED] (strictly prevents returning to PENDING or CANCELLED)
 * PROCESSING -> [SHIPPED, DELIVERED, REFUNDED, CANCELLED]
 * SHIPPED -> [DELIVERED, REFUNDED]
 * DELIVERED -> [REFUNDED]
 * CANCELLED -> [] (terminal)
 * EXPIRED -> [PENDING] (session recovery)
 * REFUNDED -> [] (terminal)
 */
export const ORDER_STATUS_TRANSITIONS: Record<OrderStatus, readonly OrderStatus[]> = {
  [OrderStatus.PENDING]: [
    OrderStatus.PENDING,
    OrderStatus.PAID,
    OrderStatus.CONFIRMED,
    OrderStatus.PAYMENT_FAILED,
    OrderStatus.CANCELLED,
    OrderStatus.EXPIRED,
    OrderStatus.REFUND_PENDING,
  ],
  [OrderStatus.PAYMENT_FAILED]: [
    OrderStatus.PAYMENT_FAILED,
    OrderStatus.PENDING,
    OrderStatus.PAID,
    OrderStatus.CONFIRMED,
    OrderStatus.CANCELLED,
    OrderStatus.EXPIRED,
    OrderStatus.REFUND_PENDING,
  ],
  [OrderStatus.PAID]: [
    OrderStatus.PAID,
    OrderStatus.CONFIRMED,
    OrderStatus.PROCESSING,
    OrderStatus.SHIPPED,
    OrderStatus.REFUND_PENDING,
    OrderStatus.REFUNDED,
  ],
  [OrderStatus.CONFIRMED]: [
    OrderStatus.CONFIRMED,
    OrderStatus.PAID,
    OrderStatus.PROCESSING,
    OrderStatus.SHIPPED,
    OrderStatus.CANCELLED,
    OrderStatus.REFUND_PENDING,
    OrderStatus.REFUNDED,
  ],
  [OrderStatus.PROCESSING]: [
    OrderStatus.PROCESSING,
    OrderStatus.SHIPPED,
    OrderStatus.DELIVERED,
    OrderStatus.CANCELLED,
    OrderStatus.REFUND_PENDING,
    OrderStatus.REFUNDED,
  ],
  [OrderStatus.SHIPPED]: [
    OrderStatus.SHIPPED,
    OrderStatus.DELIVERED,
    OrderStatus.REFUND_PENDING,
    OrderStatus.REFUNDED,
  ],
  [OrderStatus.DELIVERED]: [
    OrderStatus.DELIVERED,
    OrderStatus.REFUND_PENDING,
    OrderStatus.REFUNDED,
  ],
  [OrderStatus.CANCELLED]: [
    OrderStatus.CANCELLED,
  ],
  [OrderStatus.EXPIRED]: [
    OrderStatus.EXPIRED,
    OrderStatus.PENDING,
    OrderStatus.PAID,
    OrderStatus.CANCELLED,
    OrderStatus.REFUND_PENDING,
  ],
  [OrderStatus.REFUND_PENDING]: [
    OrderStatus.REFUND_PENDING,
    OrderStatus.REFUNDED,
    OrderStatus.CANCELLED,
  ],
  [OrderStatus.REFUNDED]: [
    OrderStatus.REFUNDED,
  ],
};

/**
 * Valid state transitions for PaymentStatus.
 * Controls the monetary settlement lifecycle for payment intents and charges:
 *
 * PENDING -> [PROCESSING, PAID, FAILED, REFUNDED]
 * PROCESSING -> [PAID, FAILED, REFUNDED]
 * FAILED -> [PENDING, PROCESSING, PAID] (allows customer payment retry)
 * PAID -> [PARTIALLY_REFUNDED, REFUNDED] (strictly prevents returning to PENDING, PROCESSING, or FAILED)
 * PARTIALLY_REFUNDED -> [REFUNDED]
 * REFUNDED -> [] (terminal)
 */
export const PAYMENT_STATUS_TRANSITIONS: Record<PaymentStatus, readonly PaymentStatus[]> = {
  [PaymentStatus.PENDING]: [
    PaymentStatus.PENDING,
    PaymentStatus.PROCESSING,
    PaymentStatus.PAID,
    PaymentStatus.FAILED,
    PaymentStatus.REFUND_PENDING,
    PaymentStatus.REFUNDED,
  ],
  [PaymentStatus.PROCESSING]: [
    PaymentStatus.PROCESSING,
    PaymentStatus.PAID,
    PaymentStatus.FAILED,
    PaymentStatus.REFUND_PENDING,
    PaymentStatus.REFUNDED,
  ],
  [PaymentStatus.FAILED]: [
    PaymentStatus.FAILED,
    PaymentStatus.PENDING,
    PaymentStatus.PROCESSING,
    PaymentStatus.PAID,
    PaymentStatus.REFUND_PENDING,
  ],
  [PaymentStatus.PAID]: [
    PaymentStatus.PAID,
    PaymentStatus.PARTIALLY_REFUNDED,
    PaymentStatus.REFUND_PENDING,
    PaymentStatus.REFUNDED,
  ],
  [PaymentStatus.PARTIALLY_REFUNDED]: [
    PaymentStatus.PARTIALLY_REFUNDED,
    PaymentStatus.REFUND_PENDING,
    PaymentStatus.REFUNDED,
  ],
  [PaymentStatus.REFUND_PENDING]: [
    PaymentStatus.REFUND_PENDING,
    PaymentStatus.REFUNDED,
    PaymentStatus.FAILED,
  ],
  [PaymentStatus.REFUNDED]: [
    PaymentStatus.REFUNDED,
  ],
};

/**
 * Normalizes any string representation or enum to a canonical OrderStatus.
 */
export function normalizeOrderStatus(status?: string | OrderStatus | null): OrderStatus {
  if (!status) return OrderStatus.PENDING;
  const upper = String(status).trim().toUpperCase();
  if (Object.values(OrderStatus).includes(upper as OrderStatus)) {
    return upper as OrderStatus;
  }
  return status as OrderStatus;
}

/**
 * Normalizes any string representation or enum to a canonical PaymentStatus.
 */
export function normalizePaymentStatus(status?: string | PaymentStatus | null): PaymentStatus {
  if (!status) return PaymentStatus.PENDING;
  const upper = String(status).trim().toUpperCase();
  if (upper === 'UNPAID') return PaymentStatus.PENDING;
  if (Object.values(PaymentStatus).includes(upper as PaymentStatus)) {
    return upper as PaymentStatus;
  }
  return status as PaymentStatus;
}

/**
 * Evaluates whether an order status transition from `from` to `to` is legally permitted.
 * Idempotent transitions (from === to) are always permitted.
 */
export function canTransitionOrderStatus(
  from: OrderStatus | string | undefined,
  to: OrderStatus | string
): boolean {
  if (!from) return true; // Initial creation
  const normalizedFrom = normalizeOrderStatus(from);
  const normalizedTo = normalizeOrderStatus(to);

  // Idempotent duplicate events are safe
  if (normalizedFrom === normalizedTo) return true;

  const allowed = ORDER_STATUS_TRANSITIONS[normalizedFrom];
  if (!allowed) return true;
  return allowed.includes(normalizedTo);
}

/**
 * Asserts that an order status transition is valid, throwing InvalidStateTransitionError if rejected.
 */
export function assertValidOrderStatusTransition(
  from: OrderStatus | string | undefined,
  to: OrderStatus | string,
  orderId?: string
): void {
  if (!canTransitionOrderStatus(from, to)) {
    throw new InvalidStateTransitionError('Order', String(from), String(to), orderId);
  }
}

/**
 * Evaluates whether a payment status transition from `from` to `to` is legally permitted.
 * Idempotent transitions (from === to) are always permitted.
 */
export function canTransitionPaymentStatus(
  from: PaymentStatus | string | undefined,
  to: PaymentStatus | string
): boolean {
  if (!from) return true; // Initial creation
  const normalizedFrom = normalizePaymentStatus(from);
  const normalizedTo = normalizePaymentStatus(to);

  // Idempotent duplicate events are safe
  if (normalizedFrom === normalizedTo) return true;

  const allowed = PAYMENT_STATUS_TRANSITIONS[normalizedFrom];
  if (!allowed) return true;
  return allowed.includes(normalizedTo);
}

/**
 * Asserts that a payment status transition is valid, throwing InvalidStateTransitionError if rejected.
 */
export function assertValidPaymentStatusTransition(
  from: PaymentStatus | string | undefined,
  to: PaymentStatus | string,
  orderId?: string
): void {
  if (!canTransitionPaymentStatus(from, to)) {
    throw new InvalidStateTransitionError('Payment', String(from), String(to), orderId);
  }
}

/**
 * Returns all valid predecessor OrderStatuses that are allowed to transition into `targetStatus`.
 * Used for building atomic MongoDB conditional queries: `{ status: { $in: getValidPredecessorOrderStatuses(target) } }`.
 */
export function getValidPredecessorOrderStatuses(targetStatus: OrderStatus | string): OrderStatus[] {
  const normalizedTarget = normalizeOrderStatus(targetStatus);
  const predecessors: OrderStatus[] = [];
  for (const [fromStatus, allowedTransitions] of Object.entries(ORDER_STATUS_TRANSITIONS)) {
    if ((allowedTransitions as readonly OrderStatus[]).includes(normalizedTarget)) {
      predecessors.push(fromStatus as OrderStatus);
    }
  }
  return predecessors;
}

/**
 * Returns all valid predecessor PaymentStatuses that are allowed to transition into `targetStatus`.
 * Used for building atomic MongoDB conditional queries: `{ paymentStatus: { $in: getValidPredecessorPaymentStatuses(target) } }`.
 */
export function getValidPredecessorPaymentStatuses(targetStatus: PaymentStatus | string): PaymentStatus[] {
  const normalizedTarget = normalizePaymentStatus(targetStatus);
  const predecessors: PaymentStatus[] = [];
  for (const [fromStatus, allowedTransitions] of Object.entries(PAYMENT_STATUS_TRANSITIONS)) {
    if ((allowedTransitions as readonly PaymentStatus[]).includes(normalizedTarget)) {
      predecessors.push(fromStatus as PaymentStatus);
    }
  }
  return predecessors;
}


import { Order, OrderAttemptHistory } from './order.types.js';
import { OrderStatus } from '../constants/order-status.js';
import type { ClientSession } from 'mongoose';

export interface IOrderRepository {
  create(order: Order, session?: ClientSession): Promise<Order>;
  findById(id: string, session?: ClientSession): Promise<Order | null>;
  findByIdempotencyKey(idempotencyKey: string, customerId?: string, session?: ClientSession): Promise<Order | null>;
  findByOrderNumber(orderNumber: string, session?: ClientSession): Promise<Order | null>;
  findByUserId?(userId: string, limit?: number, session?: ClientSession): Promise<Order[]>;
  findByStripeSessionId(sessionId: string, session?: ClientSession): Promise<Order | null>;
  findByPaymentIntentId(paymentIntentId: string, session?: ClientSession): Promise<Order | null>;
  findByChargeId?(chargeId: string, session?: ClientSession): Promise<Order | null>;
  findByTransactionId?(transactionId: string, session?: ClientSession): Promise<Order | null>;
  findLatestPendingByCustomerId(customerId: string, session?: ClientSession): Promise<Order | null>;
  findActivePendingByFingerprint(customerId: string, cartFingerprint: string, session?: ClientSession): Promise<Order | null>;
  findStalePendingOrders(cutoffDate: Date, limit?: number, session?: ClientSession): Promise<Order[]>;
  findFailedOrdersForReconciliation(sinceDate: Date, limit?: number, session?: ClientSession): Promise<Order[]>;
  recordPaymentAttempt?(attempt: OrderAttemptHistory, session?: ClientSession): Promise<void>;
  findPaymentAttemptsByOrderId?(orderId: string, session?: ClientSession): Promise<OrderAttemptHistory[]>;
  updateOrder(id: string, updateData: Partial<Order>, session?: ClientSession): Promise<Order | null>;
  updatePaymentDetails?(
    id: string,
    paymentUpdates: Partial<Order['payment']>,
    session?: ClientSession
  ): Promise<Order | null>;
  updateStatus(
    id: string,
    status: OrderStatus,
    paymentUpdates?: Partial<Order['payment']>,
    session?: ClientSession
  ): Promise<Order | null>;
  updateCustomer(id: string, customer: Order['customer'], session?: ClientSession): Promise<Order | null>;
  delete?(id: string, session?: ClientSession): Promise<boolean>;
  listAll(limit?: number): Promise<Order[]>;
}

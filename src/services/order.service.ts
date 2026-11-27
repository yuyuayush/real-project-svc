import { Order, CreateOrderDTO } from '../types/index.js';
import {
  orderCheckoutService,
  ProcessCheckoutResult,
  CheckoutFlowMode,
  ProcessCheckoutOptions,
} from './order/order-checkout.service.js';
import {
  orderFulfillmentService,
  PaymentSuccessData,
  PaymentFailureData,
  RefundSuccessData,
  ChargeDetailsUpdateData,
} from './order/order-fulfillment.service.js';
import { orderQueryService } from './order/order-query.service.js';
import { orderRepository } from '../repositories/order.repository.js';
import { refundService } from './refund.service.js';
import { refundProducer } from '../infrastructure/queue/producers/refund.producer.js';
import { OrderStatus, PaymentStatus } from '../constants/order-status.js';
import { NotFoundError, BadRequestError } from '../shared/errors/index.js';

export * from './order/index.js';
export type {
  CreateOrderDTO,
  CheckoutFlowMode,
  ProcessCheckoutOptions,
  ProcessCheckoutResult,
  PaymentSuccessData,
  PaymentFailureData,
  RefundSuccessData,
  ChargeDetailsUpdateData,
};

/**
 * Unified OrderService Facade.
 * Coordinates domain sub-services located in ./order/:
 * - OrderCheckoutService: Cart normalization, SHA-256 fingerprinting, session reuse & recovery
 * - OrderFulfillmentService: Payment success, failure, refund webhook reconciliation & notifications
 * - OrderQueryService: Order queries, address updates, return session verification
 */
export class OrderService {
  // Checkout operations
  async createCheckoutOrder(
    dto: CreateOrderDTO,
    successUrl?: string,
    cancelUrl?: string
  ): Promise<ProcessCheckoutResult> {
    return orderCheckoutService.createCheckoutOrder(dto, successUrl, cancelUrl);
  }

  async createElementsOrder(
    dto: CreateOrderDTO,
    returnUrl?: string
  ): Promise<ProcessCheckoutResult> {
    return orderCheckoutService.createElementsOrder(dto, returnUrl);
  }

  async createPaymentIntentOrder(
    dto: CreateOrderDTO,
    idempotencyKey?: string
  ): Promise<ProcessCheckoutResult> {
    return orderCheckoutService.createPaymentIntentOrder(dto, idempotencyKey);
  }

  async createPaymentSessionForOrder(
    orderId: string,
    options?: { successUrl?: string; cancelUrl?: string }
  ) {
    return orderCheckoutService.createPaymentSessionForOrder(orderId, options);
  }

  // Payment fulfillment & Webhook handlers
  async handlePaymentSuccess(data: PaymentSuccessData): Promise<Order | null> {
    return orderFulfillmentService.handlePaymentSuccess(data);
  }

  async handlePaymentFailure(data: PaymentFailureData): Promise<Order | null> {
    return orderFulfillmentService.handlePaymentFailure(data);
  }

  async handleRefundSuccess(data: RefundSuccessData): Promise<Order | null> {
    return orderFulfillmentService.handleRefundSuccess(data);
  }

  async handlePaymentCancel(
    orderId: string,
    reason?: string,
    session?: any
  ): Promise<Order | null> {
    return orderFulfillmentService.handlePaymentCancel(orderId, reason, session);
  }

  async updatePaymentInformation(data: ChargeDetailsUpdateData): Promise<Order | null> {
    return orderFulfillmentService.updatePaymentInformation(data);
  }

  async simulatePaymentSuccess(orderId: string, paymentMethod: string = 'card'): Promise<Order | null> {
    return orderFulfillmentService.simulatePaymentSuccess(orderId, paymentMethod);
  }

  // Order queries & address updates
  async getOrder(orderId: string): Promise<Order> {
    return orderQueryService.getOrder(orderId);
  }

  async listOrders(limit?: number): Promise<Order[]> {
    return orderQueryService.listOrders(limit);
  }

  async updateOrderAddress(
    orderId: string,
    address: Order['customer']['address'],
    customerName?: string,
    phone?: string
  ): Promise<Order | null> {
    return orderQueryService.updateOrderAddress(orderId, address, customerName, phone);
  }

  async verifyAndCompleteSession(sessionId?: string, orderId?: string): Promise<Order> {
    return orderQueryService.verifyAndCompleteSession(sessionId, orderId);
  }

  async requestOrderReturn(
    orderId: string,
    reason?: string
  ): Promise<{ order: Order; jobId: string }> {
    const result = await refundService.initiateRefund({
      orderId,
      reason: reason || 'Customer requested return',
      initiatedBy: 'customer_return_request',
    });

    const order = await orderRepository.findById(orderId);
    return {
      order: order!,
      jobId: result.jobId || '',
    };
  }
}

export const orderService = new OrderService();

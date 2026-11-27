import { Order } from '../../types/index.js';
import { OrderStatus } from '../../constants/order-status.js';
import { orderRepository } from '../../repositories/order.repository.js';
import { stripeService } from '../stripe.service.js';
import { NotFoundError } from '../../errors/app-error.js';
import { logger } from '../../config/logger.js';
import { orderFulfillmentService } from './order-fulfillment.service.js';

/**
 * Service handling order querying, retrieval, address updates,
 * and returning customer Stripe session verification.
 */
export class OrderQueryService {
  /**
   * Get Order by ID
   */
  async getOrder(orderId: string): Promise<Order> {
    const order = await orderRepository.findById(orderId);
    if (!order) {
      throw new NotFoundError(`Order with ID ${orderId} not found`);
    }
    return order;
  }

  /**
   * List recent orders
   */
  async listOrders(limit: number = 50): Promise<Order[]> {
    return orderRepository.listAll(limit);
  }

  /**
   * Update delivery address and customer info on an existing order
   */
  async updateOrderAddress(
    orderId: string,
    address: Order['customer']['address'],
    customerName?: string,
    phone?: string
  ): Promise<Order | null> {
    const order = await this.getOrder(orderId);
    const updatedCustomer = {
      ...order.customer,
      name: customerName || order.customer.name,
      phone: phone || order.customer.phone,
      address,
    };
    const shippingAddress = address
      ? {
          fullName: customerName || order.customer.name,
          phone: phone || order.customer.phone,
          line1: address.line1,
          line2: address.line2,
          city: address.city,
          state: address.state,
          postalCode: address.postalCode,
          country: address.country || 'US',
        }
      : undefined;

    await orderRepository.updateOrder(orderId, {
      customer: updatedCustomer,
      ...(shippingAddress ? { shippingAddress } : {}),
    });

    return orderRepository.updateCustomer(orderId, updatedCustomer);
  }

  /**
   * Verify and complete session upon return from Stripe Checkout
   */
  async verifyAndCompleteSession(sessionId?: string, orderId?: string): Promise<Order> {
    let order: Order | null = null;

    if (orderId) {
      order = await orderRepository.findById(orderId);
    }
    if (!order && sessionId) {
      order = await orderRepository.findByStripeSessionId(sessionId);
    }

    if (!order) {
      throw new NotFoundError('Order not found');
    }

    if (order.status === OrderStatus.PAID) {
      return order;
    }

    // Verify payment completion directly with Stripe PaymentIntent API
    const targetPiId =
      (sessionId && sessionId.startsWith('pi_') ? sessionId : undefined) ||
      order.payment?.stripePaymentIntentId;

    if (targetPiId) {
      try {
        const pi = await stripeService.getPaymentIntent(targetPiId);
        if (pi && (pi.status === 'succeeded' || pi.status === 'processing')) {
          const stripeCustomerId =
            typeof pi.customer === 'string'
              ? pi.customer
              : pi.customer?.id;

          const updated = await orderFulfillmentService.handlePaymentSuccess({
            orderId: order.id,
            stripePaymentIntentId: pi.id,
            stripeCustomerId,
            paymentMethodType: pi.payment_method_types?.[0] || 'card',
          });
          if (updated) return updated;
        }
      } catch (piErr) {
        logger.error({ piErr, paymentIntentId: targetPiId }, 'Stripe PaymentIntent verification failed');
      }
    }

    return order;
  }
}

export const orderQueryService = new OrderQueryService();

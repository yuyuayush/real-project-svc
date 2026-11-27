import { v4 as uuidv4 } from 'uuid';
import mongoose from 'mongoose';
import { Order, OrderItem, CustomerInfo, CreateOrderDTO } from '../../types/index.js';
import { OrderStatus, PaymentProvider, PaymentStatus } from '../../constants/order-status.js';
import { orderRepository } from '../../repositories/order.repository.js';
import { userRepository } from '../../repositories/user.repository.js';
import { stripeService } from '../stripe.service.js';
import { generateCartFingerprint } from '../../utils/cart-fingerprint.js';
import { generateOrderNumber } from '../../utils/formatters.js';
import { BadRequestError, NotFoundError } from '../../errors/app-error.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { emitOrderCreated } from '../../config/socket.js';
import { withDatabaseTransaction } from './order-transaction.util.js';
import { orderFulfillmentService } from './order-fulfillment.service.js';
import { inventoryService } from '../inventory/inventory.service.js';
import { reservationService } from '../../modules/reservations/reservation.service.js';
import { reservationRepository } from '../../modules/reservations/reservation.repository.js';

export type CheckoutFlowMode = 'hosted' | 'elements';

export interface ProcessCheckoutOptions {
  successUrl?: string;
  cancelUrl?: string;
  returnUrl?: string;
}

export type ProcessCheckoutResult =
  | {
      type: 'reused' | 'created' | 'already_paid' | 'payment_processing';
      order: Order;
      clientSecret?: string;
      paymentIntentId?: string;
      isAlreadyPaid: boolean;
      message?: string;
      checkoutUrl?: string;
      sessionId?: string;
    }
  | {
      type: 'checkout_in_progress';
      order?: Order;
      clientSecret?: string;
      paymentIntentId?: string;
      isAlreadyPaid: boolean;
      message: string;
      checkoutUrl?: string;
      sessionId?: string;
    };

/**
 * Service orchestrating the checkout pipeline using Stripe PaymentIntent:
 * 1. Normalized cart pricing and deterministic backend calculation
 * 2. SHA-256 cart fingerprint generation
 * 3. Customer resolution and Stripe Customer association
 * 4. Existing pending order and PaymentIntent validation & reuse
 * 5. Replacement PaymentIntent creation with scoped idempotency keys
 * 6. Concurrency collision resolution via partial unique index (E11000)
 * 7. Active inventory reservation integration
 */
export class OrderCheckoutService {
  private async resolveStripeCustomerId(customer: CustomerInfo): Promise<string | undefined> {
    if (customer.stripeCustomerId) return customer.stripeCustomerId;

    let user = customer.customerId ? await userRepository.findById(customer.customerId) : null;
    if (!user && customer.email) {
      user = await userRepository.findByEmail(customer.email);
    }

    if (user) {
      if (!customer.customerId) {
        customer.customerId = user.id;
      }

      if (user.stripeCustomerId) {
        return user.stripeCustomerId;
      }

      try {
        const stripeCustomer = await stripeService.createCustomer({
          email: user.email,
          name: user.name || customer.name,
          phone: (typeof user.phone === 'string' ? user.phone : undefined) || customer.phone,
          metadata: { userId: user.id },
        });

        await userRepository.update(user.id, { stripeCustomerId: stripeCustomer.id });
        user.stripeCustomerId = stripeCustomer.id;
        return stripeCustomer.id;
      } catch (err) {
        logger.warn({ err, userId: user.id }, 'Failed to create Stripe customer for user during order creation');
      }
    }

    return undefined;
  }

  /**
   * Helper to ensure active inventory reservation exists for an order.
   * If existing reservation expired or absent, checks stock and re-reserves atomically.
   */
  private async ensureActiveReservation(order: Order): Promise<void> {
    if (!order.items || order.items.length === 0) return;

    const existingRes = await reservationRepository.findByOrderId(order.id);
    const isResActive =
      existingRes &&
      (existingRes.status === 'ACTIVE' || (existingRes.status as any) === 'RESERVED');

    if (!isResActive) {
      // Validate stock availability before creating/renewing reservation
      const availability = await inventoryService.checkAvailability(
        order.items.map((i) => ({
          productId: i.productId || i.id,
          variantId: i.variantId,
          quantity: i.quantity,
        }))
      );
      if (!availability.available) {
        const first = availability.items.find((it) => it.available < it.requested) || availability.items[0];
        throw new BadRequestError(
          `Insufficient stock for '${first?.name || 'Item'}' (${first?.sku || 'N/A'}): requested ${first?.requested}, but only ${first?.available} in stock.`
        );
      }

      await reservationService.createReservation({
        orderId: order.id,
        userId: order.userId || order.customer?.customerId || 'guest',
        cartFingerprint: order.cartFingerprint || `pay_${order.id}`,
        items: order.items.map((it) => ({
          variantId: it.variantId || it.productId || it.id,
          productId: it.productId || it.id,
          quantity: it.quantity,
          price: it.price || it.unitPrice || 0,
        })),
        leaseMinutes: 30,
      });
    }
  }

  /**
   * Helper to locate an existing PENDING order to reuse for checkout.
   * Reuse only when:
   * - Same customer (authenticated customerId)
   * - Same cart fingerprint
   * - Same final calculated amount and currency
   * - Order status is eligible (PENDING / PAYMENT_FAILED)
   * - Order checkout has not expired
   */
  private async findReusablePendingOrder(
    dto: CreateOrderDTO,
    cartFingerprint: string,
    total: number,
    currency: string,
    session?: mongoose.ClientSession
  ): Promise<Order | null> {
    let order: Order | null = null;

    if (dto.orderId) {
      const found = await orderRepository.findById(dto.orderId, session);
      if (
        found &&
        (found.status === OrderStatus.PENDING || found.status === OrderStatus.PAYMENT_FAILED) &&
        found.cartFingerprint === cartFingerprint &&
        found.total === total &&
        found.currency.toUpperCase() === currency.toUpperCase()
      ) {
        order = found;
      }
    }

    if (!order && dto.customer?.customerId) {
      const found = await orderRepository.findActivePendingByFingerprint(
        dto.customer.customerId,
        cartFingerprint,
        session
      );
      if (
        found &&
        (found.status === OrderStatus.PENDING || found.status === OrderStatus.PAYMENT_FAILED) &&
        found.total === total &&
        found.currency.toUpperCase() === currency.toUpperCase()
      ) {
        order = found;
      }
    }

    if (!order && dto.idempotencyKey) {
      const found = await orderRepository.findByIdempotencyKey(
        dto.idempotencyKey,
        dto.customer?.customerId,
        session
      );
      if (
        found &&
        (found.status === OrderStatus.PENDING || found.status === OrderStatus.PAYMENT_FAILED) &&
        found.cartFingerprint === cartFingerprint &&
        found.total === total &&
        found.currency.toUpperCase() === currency.toUpperCase()
      ) {
        order = found;
      }
    }

    if (order) {
      if (order.expiresAt && new Date(order.expiresAt).getTime() <= Date.now()) {
        logger.info({ orderId: order.id }, '🕒 Pending order checkout expired. Marking order as EXPIRED.');
        await orderRepository.updateStatus(order.id, OrderStatus.EXPIRED);
        return null;
      }
      return order;
    }

    return null;
  }

  /**
   * Unified orchestrator for Order Checkout execution via Stripe PaymentIntent.
   */
  async processCheckoutOrder(
    dto: CreateOrderDTO,
    _options: ProcessCheckoutOptions = {}
  ): Promise<ProcessCheckoutResult> {
    if (!dto.items || dto.items.length === 0) {
      throw new BadRequestError('An order must have at least one item');
    }

    const items: OrderItem[] = dto.items.map((item) => ({
      id: item.id || (item.name ? `item_${Buffer.from(item.name).toString('hex').slice(0, 16)}` : uuidv4()),
      variantId: item.variantId || undefined,
      name: item.name,
      description: item.description,
      price: Math.round(item.price),
      quantity: Math.max(1, item.quantity),
      imageUrl: item.imageUrl,
    }));

    const subtotal = items.reduce((sum, item) => sum + item.price * item.quantity, 0);
    const discount = dto.discount !== undefined ? Math.round(dto.discount) : 0;
    const shipping = dto.shippingFee !== undefined ? Math.round(dto.shippingFee) : (subtotal > 5000 ? 0 : 500);
    const shippingMethod = dto.shippingMethod || 'standard';
    const couponCode = dto.couponCode || undefined;
    const taxRate = dto.taxRate !== undefined ? dto.taxRate : 0.08;
    const taxableAmount = Math.max(0, subtotal - discount);
    const tax = Math.round(taxableAmount * taxRate);
    const total = taxableAmount + shipping + tax;
    const currency = (dto.currency || env.STRIPE_CURRENCY).toUpperCase();

    // 1. Generate SHA-256 cart fingerprint using normalized backend values
    const cartFingerprint = generateCartFingerprint({
      items: items.map((i) => ({
        productId: i.id,
        variantId: i.variantId,
        quantity: i.quantity,
        unitPrice: i.price,
      })),
      currency,
      subtotal,
      discount,
      couponCode,
      shippingMethod,
      shippingAmount: shipping,
      taxAmount: tax,
      finalAmount: total,
    });

    const stripeCustomerId = await this.resolveStripeCustomerId(dto.customer);
    const customer: CustomerInfo = {
      ...dto.customer,
      ...(stripeCustomerId && { stripeCustomerId }),
    };

    // 2. Check whether the customer already has an active eligible checkout order
    const existingOrder = await this.findReusablePendingOrder(dto, cartFingerprint, total, currency);

    if (existingOrder) {
      logger.info(
        { orderId: existingOrder.id, orderNumber: existingOrder.orderNumber, cartFingerprint },
        '♻️ Found existing eligible pending order for PaymentIntent checkout'
      );

      const existingPiId = existingOrder.payment?.stripePaymentIntentId;
      if (existingPiId) {
        try {
          const pi = await stripeService.getPaymentIntent(existingPiId);

          // Case A: Already paid
          if (pi.status === 'succeeded') {
            logger.info({ orderId: existingOrder.id, paymentIntentId: existingPiId }, '✅ Existing PaymentIntent is already paid');
            const confirmedOrder = await orderFulfillmentService.handlePaymentSuccess({
              orderId: existingOrder.id,
              stripePaymentIntentId: pi.id,
              stripeCustomerId: typeof pi.customer === 'string' ? pi.customer : pi.customer?.id,
              amount: pi.amount,
              currency: pi.currency?.toUpperCase(),
            });

            return {
              type: 'already_paid',
              order: confirmedOrder || existingOrder,
              clientSecret: pi.client_secret || '',
              paymentIntentId: pi.id,
              sessionId: pi.id,
              isAlreadyPaid: true,
            };
          }

          // Case B: Payment is processing
          if (pi.status === 'processing') {
            return {
              type: 'payment_processing',
              order: existingOrder,
              clientSecret: pi.client_secret || '',
              paymentIntentId: pi.id,
              sessionId: pi.id,
              isAlreadyPaid: false,
            };
          }

          // Case C: Reusable PaymentIntent
          const isReusableStatus =
            pi.status === 'requires_payment_method' ||
            pi.status === 'requires_confirmation' ||
            pi.status === 'requires_action';
          const isAmountMatch = pi.amount === total && pi.currency.toLowerCase() === currency.toLowerCase();

          if (isReusableStatus && isAmountMatch && pi.client_secret) {
            await this.ensureActiveReservation(existingOrder);

            logger.info(
              { orderId: existingOrder.id, paymentIntentId: existingPiId },
              '♻️ Reusing active Stripe PaymentIntent'
            );

            return {
              type: 'reused',
              order: existingOrder,
              clientSecret: pi.client_secret,
              paymentIntentId: pi.id,
              sessionId: pi.id,
              isAlreadyPaid: false,
            };
          }
        } catch (piErr) {
          logger.warn({ piErr, existingPiId }, 'Existing PaymentIntent check failed, creating replacement');
        }
      }

      // Existing order exists, but PaymentIntent is missing, cancelled, or expired: create replacement
      const prevAttempt =
        Number((existingOrder.metadata as any)?.checkoutAttempt) ||
        existingOrder.checkoutAttempt ||
        existingOrder.payment?.attempt ||
        1;
      const attempt = prevAttempt + 1;

      await this.ensureActiveReservation(existingOrder);

      const piRes = await stripeService.createPaymentIntent(existingOrder, attempt);

      const updatedAttempt = {
        count: attempt,
        status: 'INITIATED',
        reason: 'SESSION_EXPIRED_REPLACEMENT',
        lastAttemptAt: new Date(),
        history: existingOrder.attempt?.history || [],
      };

      await orderRepository.updateStatus(existingOrder.id, OrderStatus.PENDING, {
        stripePaymentIntentId: piRes.paymentIntentId,
        paymentStatus: PaymentStatus.PENDING,
        attempt,
      });
      await orderRepository.updateOrder(existingOrder.id, {
        checkoutAttempt: attempt,
        attempt: updatedAttempt as any,
        metadata: {
          ...existingOrder.metadata,
          checkoutAttempt: String(attempt),
        },
      });

      return {
        type: 'created',
        order: {
          ...existingOrder,
          checkoutAttempt: attempt,
          attempt: updatedAttempt as any,
          payment: {
            ...existingOrder.payment,
            attempt,
            stripePaymentIntentId: piRes.paymentIntentId,
            paymentStatus: PaymentStatus.PENDING,
          },
        },
        clientSecret: piRes.clientSecret,
        paymentIntentId: piRes.paymentIntentId,
        sessionId: piRes.paymentIntentId,
        isAlreadyPaid: false,
      };
    }

    // 3. Create a new Order in MongoDB
    const orderId = uuidv4();
    const orderNumber = generateOrderNumber();
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);

    const newOrder: Order = {
      id: orderId,
      orderNumber,
      status: OrderStatus.PENDING,
      customer,
      items,
      subtotal,
      discount,
      couponCode,
      shippingMethod,
      tax,
      shipping,
      total,
      currency,
      cartFingerprint,
      expiresAt,
      idempotencyKey: dto.idempotencyKey,
      checkoutAttempt: 1,
      attempt: {
        count: 1,
        status: 'INITIATED',
        reason: 'INITIAL_CHECKOUT',
        lastAttemptAt: new Date(),
        history: [],
      },
      payment: {
        provider: PaymentProvider.STRIPE,
        paymentStatus: PaymentStatus.PENDING,
        attempt: 1,
      },
      metadata: {
        ...dto.metadata,
        checkoutAttempt: '1',
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    let createdOrder: Order;
    try {
      createdOrder = await withDatabaseTransaction(async (session) => {
        return orderRepository.create(newOrder, session);
      });
      emitOrderCreated(createdOrder);
    } catch (err: unknown) {
      if (err && typeof err === 'object' && 'code' in err && (err as { code: number }).code === 11000) {
        logger.info(
          { customerId: customer.customerId, cartFingerprint },
          'Concurrent order creation caught via unique index (E11000). Resolving winning order.'
        );
        if (customer.customerId) {
          let concurrentOrder = await orderRepository.findActivePendingByFingerprint(
            customer.customerId,
            cartFingerprint
          );
          if (!concurrentOrder && dto.idempotencyKey) {
            concurrentOrder = await orderRepository.findByIdempotencyKey(
              dto.idempotencyKey,
              customer.customerId
            );
          }
          if (concurrentOrder) {
            createdOrder = concurrentOrder;
          } else {
            throw err;
          }
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }

    // If concurrent order already has a valid payment intent, reuse it
    if (createdOrder.payment?.stripePaymentIntentId) {
      try {
        const pi = await stripeService.getPaymentIntent(createdOrder.payment.stripePaymentIntentId);
        if (
          (pi.status === 'requires_payment_method' ||
            pi.status === 'requires_confirmation' ||
            pi.status === 'requires_action') &&
          pi.client_secret
        ) {
          return {
            type: 'reused',
            order: createdOrder,
            clientSecret: pi.client_secret,
            paymentIntentId: createdOrder.payment.stripePaymentIntentId,
            sessionId: createdOrder.payment.stripePaymentIntentId,
            isAlreadyPaid: false,
          };
        }
      } catch {
        // Non-blocking
      }
    }

    // 4. Ensure inventory reservation is active for the created order
    await this.ensureActiveReservation(createdOrder);

    // 5. Create PaymentIntent in Stripe
    let piRes: { clientSecret: string; paymentIntentId: string };
    try {
      piRes = await stripeService.createPaymentIntent(createdOrder, 1);
    } catch (stripeErr) {
      logger.error(
        { err: stripeErr, orderId: createdOrder.id, orderNumber: createdOrder.orderNumber },
        '💥 Stripe PaymentIntent creation failed. Executing compensating transaction (PAYMENT_FAILED)'
      );
      await orderRepository
        .updateStatus(createdOrder.id, OrderStatus.PAYMENT_FAILED, {
          failureReason:
            stripeErr instanceof Error ? stripeErr.message : 'Stripe PaymentIntent initialization failed',
        })
        .catch((compErr) => {
          logger.error({ compErr, orderId: createdOrder.id }, 'Failed to execute compensating status update');
        });
      throw stripeErr;
    }

    await orderRepository.updateStatus(createdOrder.id, OrderStatus.PENDING, {
      stripePaymentIntentId: piRes.paymentIntentId,
      paymentStatus: PaymentStatus.PENDING,
    });

    return {
      type: 'created',
      order: {
        ...createdOrder,
        payment: {
          ...createdOrder.payment,
          stripePaymentIntentId: piRes.paymentIntentId,
          paymentStatus: PaymentStatus.PENDING,
        },
      },
      clientSecret: piRes.clientSecret,
      paymentIntentId: piRes.paymentIntentId,
      sessionId: piRes.paymentIntentId,
      isAlreadyPaid: false,
    };
  }

  /**
   * Create an Order with Stripe PaymentIntent (standard flow)
   */
  async createPaymentIntentOrder(
    dto: CreateOrderDTO,
    _idempotencyKey?: string
  ): Promise<ProcessCheckoutResult> {
    return this.processCheckoutOrder(dto);
  }

  /**
   * Alias for createPaymentIntentOrder
   */
  async createElementsOrder(
    dto: CreateOrderDTO,
    returnUrl?: string
  ): Promise<ProcessCheckoutResult> {
    return this.processCheckoutOrder(dto, { returnUrl });
  }

  /**
   * Alias for createPaymentIntentOrder
   */
  async createCheckoutOrder(
    dto: CreateOrderDTO,
    successUrl?: string,
    cancelUrl?: string
  ): Promise<ProcessCheckoutResult> {
    return this.processCheckoutOrder(dto, { successUrl, cancelUrl });
  }

  /**
   * Generates or refreshes a Stripe PaymentIntent for an existing PENDING order.
   * Ensures active inventory reservation before generating the client secret.
   */
  async createPaymentSessionForOrder(
    orderId: string,
    _options?: { successUrl?: string; cancelUrl?: string }
  ): Promise<{
    orderId: string;
    orderNumber: string;
    total: number;
    currency: string;
    clientSecret?: string;
    paymentIntentId?: string;
    sessionId?: string;
    checkoutUrl?: string;
    isAlreadyPaid: boolean;
  }> {
    const order = await orderRepository.findById(orderId);
    if (!order) {
      throw new NotFoundError(`Order '${orderId}' not found`);
    }

    if (order.status === OrderStatus.PAID || order.paymentStatus === PaymentStatus.PAID) {
      return {
        orderId: order.id,
        orderNumber: order.orderNumber,
        total: order.total,
        currency: order.currency,
        isAlreadyPaid: true,
      };
    }

    if (
      order.status !== OrderStatus.PENDING &&
      order.status !== OrderStatus.PAYMENT_FAILED
    ) {
      throw new BadRequestError(`Cannot initiate payment for order in status '${order.status}'`);
    }

    // 1. Ensure inventory reservation is active
    await this.ensureActiveReservation(order);

    // 2. Validate existing PaymentIntent or generate fresh PaymentIntent
    let clientSecret: string | undefined;
    let paymentIntentId: string | undefined;

    if (order.payment?.stripePaymentIntentId) {
      try {
        const pi = await stripeService.getPaymentIntent(order.payment.stripePaymentIntentId);
        if (
          pi.status === 'requires_payment_method' ||
          pi.status === 'requires_confirmation' ||
          pi.status === 'requires_action'
        ) {
          clientSecret = pi.client_secret || undefined;
          paymentIntentId = pi.id;
        } else if (pi.status === 'succeeded') {
          return {
            orderId: order.id,
            orderNumber: order.orderNumber,
            total: order.total,
            currency: order.currency,
            clientSecret: pi.client_secret || undefined,
            paymentIntentId: pi.id,
            sessionId: pi.id,
            isAlreadyPaid: true,
          };
        }
      } catch (err) {
        logger.warn({ err, piId: order.payment.stripePaymentIntentId }, 'Existing PaymentIntent lookup failed');
      }
    }

    if (!clientSecret) {
      const attempt = (order.checkoutAttempt || 1) + 1;
      const piRes = await stripeService.createPaymentIntent(order, attempt);
      clientSecret = piRes.clientSecret;
      paymentIntentId = piRes.paymentIntentId;

      await orderRepository.updateStatus(order.id, OrderStatus.PENDING, {
        stripePaymentIntentId: paymentIntentId,
        paymentStatus: PaymentStatus.PENDING,
        attempt,
      });
      await orderRepository.updateOrder(order.id, {
        checkoutAttempt: attempt,
      });
    }

    return {
      orderId: order.id,
      orderNumber: order.orderNumber,
      total: order.total,
      currency: order.currency,
      clientSecret,
      paymentIntentId,
      sessionId: paymentIntentId,
      isAlreadyPaid: false,
    };
  }
}

export const orderCheckoutService = new OrderCheckoutService();

import { v4 as uuidv4 } from 'uuid';
import mongoose from 'mongoose';
import {
  Order,
  OrderAttemptReason,
  OrderAttemptHistory,
  OrderAttemptDetails,
  OrderAttemptFailure,
  CustomerAddress,
} from '../../types/index.js';
import { OrderStatus, PaymentStatus, FulfillmentStatus } from '../../constants/order-status.js';
import { orderRepository } from '../../repositories/order.repository.js';
import { userRepository } from '../../repositories/user.repository.js';
import { cartRepository } from '../../repositories/cart.repository.js';
import { emailProducer } from '../../infrastructure/queue/producers/email.producer.js';
import { invoiceService } from '../invoice/invoice.service.js';
import { productService } from '../product.service.js';
import { inventoryService } from '../inventory/inventory.service.js';
import { stripeService } from '../stripe.service.js';
import { emitOrderUpdated, emitPaymentSuccess } from '../../config/socket.js';
import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { withDatabaseTransaction } from './order-transaction.util.js';

export interface PaymentSuccessData {
  stripeSessionId?: string;
  stripePaymentIntentId?: string;
  stripeChargeId?: string;
  stripeCustomerId?: string;
  transactionId?: string;
  balanceTransactionId?: string;
  receiptUrl?: string;
  paymentMethodType?: string;
  amount?: number;
  currency?: string;
  orderId?: string;
  attemptId?: string;
  shippingAddress?: CustomerAddress;
  shippingName?: string;
  shippingPhone?: string;
  session?: mongoose.ClientSession;
}

export interface PaymentFailureData {
  stripeSessionId?: string;
  stripePaymentIntentId?: string;
  stripeChargeId?: string;
  transactionId?: string;
  balanceTransactionId?: string;
  orderId?: string;
  failureReason?: string;
  failureMessage?: string;
  declineCode?: string;
  errorCode?: string;
  failureCode?: string;
  amount?: number;
  currency?: string;
  paymentMethodType?: string;
  attemptId?: string;
  session?: mongoose.ClientSession;
}

export interface ChargeDetailsUpdateData {
  orderId?: string;
  stripePaymentIntentId?: string;
  stripeChargeId: string;
  transactionId?: string;
  balanceTransactionId?: string;
  receiptUrl?: string;
  paymentMethodType?: string;
  session?: mongoose.ClientSession;
}

export interface RefundSuccessData {
  stripePaymentIntentId?: string;
  stripeChargeId?: string;
  refundId?: string;
  refundAmount?: number;
  reason?: string;
  orderId?: string;
  session?: mongoose.ClientSession;
}

/**
 * Service handling post-payment lifecycle events:
 * - Order confirmation and status transitions (PAID, PAYMENT_FAILED, REFUNDED)
 * - Persisting customer Stripe details
 * - Clearing active carts upon payment completion
 * - Real-time socket events and email notifications
 */
export class OrderFulfillmentService {
  /**
   * Handle Payment Success (called by Stripe Webhook or immediate verification)
   */
  async handlePaymentSuccess(data: PaymentSuccessData): Promise<Order | null> {


    const executeDbOperations = async (session?: mongoose.ClientSession) => {
      let order: Order | null = null;

      if (data.orderId) {
        order = await orderRepository.findById(data.orderId, session);
      }
      if (!order && data.stripeSessionId) {
        order = await orderRepository.findByStripeSessionId(data.stripeSessionId, session);
      }
      if (!order && data.stripePaymentIntentId) {
        order = await orderRepository.findByPaymentIntentId(data.stripePaymentIntentId, session);
      }
      if (!order && data.stripeChargeId && orderRepository.findByChargeId) {
        order = await orderRepository.findByChargeId(data.stripeChargeId, session);
      }
      if (!order && (data.transactionId || data.balanceTransactionId) && orderRepository.findByTransactionId) {
        order = await orderRepository.findByTransactionId((data.transactionId || data.balanceTransactionId)!, session);
      }

      if (!order) {
        logger.warn({ data }, '⚠️ Order not found for payment success webhook');
        return null;
      }

      if (order.status === OrderStatus.PAID) {
        logger.info({ orderNumber: order.orderNumber }, 'ℹ️ Order already marked as PAID (Idempotent call)');
        // Ensure paymentStatus is synchronized to PaymentStatus.PAID if missing
        if (order.payment?.paymentStatus !== PaymentStatus.PAID || order.attempt?.status !== 'PAID') {
          await orderRepository.updateStatus(
            order.id,
            OrderStatus.PAID,
            { paymentStatus: PaymentStatus.PAID, sessionStatus: 'complete' },
            session
          );
          order.payment.paymentStatus = PaymentStatus.PAID;
          order.payment.sessionStatus = 'complete';

          if (order.attempt && order.attempt.status !== 'PAID') {
            const updatedAttempt: OrderAttemptDetails = {
              ...order.attempt,
              status: 'PAID',
              reason: 'PAID',
              failure: undefined,
              failureReason: undefined,
              failureMessage: undefined,
              declineCode: undefined,
              errorCode: undefined,
              failureCode: undefined,
              lastAttemptAt: new Date(),
            };
            await orderRepository.updateOrder(order.id, { attempt: updatedAttempt }, session);
            order.attempt = updatedAttempt;
          }
        }
        return order;
      }

      // Resolve user to update with Stripe Customer ID and clear cart
      let customerIdToUpdate = order.customer?.customerId;
      if (!customerIdToUpdate && order.customer?.email) {
        const existingUser = await userRepository.findByEmail(order.customer.email);
        if (existingUser) {
          customerIdToUpdate = existingUser.id;
        }
      }

      // Check for duplicate / idempotent success
      const previousActualAttempts = (order.attempt?.history || []).filter((h) => h.status !== 'INITIATED');
      const isDuplicateSuccess = previousActualAttempts.some(
        (entry) =>
          (data.stripeChargeId && entry.chargeId && entry.chargeId === data.stripeChargeId) ||
          (data.attemptId && entry.attemptId && entry.attemptId === data.attemptId) ||
          entry.status === 'SUCCEEDED' ||
          entry.status === 'PAID'
      );

      const prevAttemptCount =
        order.attempt?.count || order.checkoutAttempt || order.payment?.attempt || 0;
      const currentAttemptCount = isDuplicateSuccess
        ? order.attempt?.count || previousActualAttempts.length || 1
        : Math.max(prevAttemptCount, previousActualAttempts.length + 1);
      const attemptId =
        data.attemptId || data.stripeChargeId || `att_success_${order.id}_${currentAttemptCount}`;
      const transactionId =
        data.transactionId ||
        data.balanceTransactionId ||
        data.stripeChargeId ||
        data.stripePaymentIntentId ||
        order.payment?.transactionId;
      const balanceTransactionId = data.balanceTransactionId || order.payment?.balanceTransactionId;

      const historyEntry: OrderAttemptHistory = {
        attemptId,
        attemptNumber: currentAttemptCount,
        orderId: order.id,
        status: 'SUCCEEDED',
        transactionId,
        balanceTransactionId,
        sessionId: data.stripeSessionId || order.payment?.stripeSessionId,
        paymentIntentId: data.stripePaymentIntentId || order.payment?.stripePaymentIntentId,
        chargeId: data.stripeChargeId || order.payment?.stripeChargeId,
        reason: 'PAID',
        amount: data.amount || order.total,
        currency: data.currency || order.currency,
        paymentMethodType: data.paymentMethodType || order.payment?.paymentMethodType || 'card',
        timestamp: new Date(),
      };

      const prevAttempt = order.attempt || {
        count: currentAttemptCount,
        status: 'INITIATED',
        reason: 'INITIAL_CHECKOUT',
        lastAttemptAt: order.createdAt || new Date(),
        history: [],
      };

      const updatedAttempt: OrderAttemptDetails = {
        ...prevAttempt,
        count: currentAttemptCount,
        status: 'PAID',
        reason: 'PAID',
        failure: undefined,
        failureReason: undefined,
        failureMessage: undefined,
        declineCode: undefined,
        errorCode: undefined,
        failureCode: undefined,
        lastAttemptAt: new Date(),
        history: isDuplicateSuccess ? order.attempt?.history : [...previousActualAttempts, historyEntry],
      };

      // 1. Mark Order as PAID and record payment settlement details
      const updated = await orderRepository.updateStatus(
        order.id,
        OrderStatus.PAID,
        {
          transactionId,
          balanceTransactionId,
          stripeSessionId: data.stripeSessionId || order.payment.stripeSessionId,
          stripePaymentIntentId: data.stripePaymentIntentId || order.payment.stripePaymentIntentId,
          stripeChargeId: data.stripeChargeId || order.payment.stripeChargeId,
          receiptUrl: data.receiptUrl,
          paymentMethodType: data.paymentMethodType || order.payment.paymentMethodType || 'card',
          paymentStatus: PaymentStatus.PAID,
          sessionStatus: 'complete',
          paidAt: new Date(),
          attempt: currentAttemptCount,
        },
        session
      );

      if (!updated) {
        throw new Error(`Failed to update order ${order.id} status to PAID`);
      }

      await orderRepository.updateOrder(
        order.id,
        {
          paymentStatus: PaymentStatus.PAID,
          attempt: updatedAttempt,
          checkoutAttempt: currentAttemptCount,
        },
        session
      );
      updated.paymentStatus = PaymentStatus.PAID;
      updated.attempt = updatedAttempt;
      updated.checkoutAttempt = currentAttemptCount;

      // 2. Persist stripeCustomerId to the User document
      if (data.stripeCustomerId && customerIdToUpdate) {
        await userRepository.update(
          customerIdToUpdate,
          { stripeCustomerId: data.stripeCustomerId },
          session
        );
      }

      // 3. Persist stripeCustomerId to Order customer info if missing
      if (data.stripeCustomerId && !order.customer?.stripeCustomerId) {
        await orderRepository.updateCustomer(
          order.id,
          {
            ...order.customer,
            stripeCustomerId: data.stripeCustomerId,
            ...(customerIdToUpdate && !order.customer?.customerId ? { customerId: customerIdToUpdate } : {}),
          },
          session
        );
      }

      // 4. Persist delivery address if provided by Stripe Checkout
      if (data.shippingAddress && (!order.customer.address || !order.customer.address.line1)) {
        const addrUpdate = {
          'customer.address': data.shippingAddress,
          shippingAddress: {
            fullName: data.shippingName || order.customer.name,
            phone: data.shippingPhone || order.customer.phone,
            ...data.shippingAddress,
          },
        };
        await orderRepository.updateOrder(order.id, addrUpdate, session);
        order.customer.address = data.shippingAddress;
        order.shippingAddress = addrUpdate.shippingAddress as any;
      }

      // 5. Clear active cart for the customer in MongoDB
      if (customerIdToUpdate) {
        await cartRepository.clearCart(customerIdToUpdate, session);
      }

      // 5. Commit inventory reservation and deduct physical stockOnHand & reservedStock
      const paymentIntentId = data.stripePaymentIntentId || order.payment?.stripePaymentIntentId;
      const commitResult = await inventoryService.commitReservation(order.id, {
        paymentIntentId,
        session,
      });

      if (commitResult.shortage) {
        logger.error(
          { orderId: order.id, reason: commitResult.reason },
          '🚨 Critical inventory shortage detected upon delayed payment confirmation'
        );
        await orderRepository.updateOrder(
          order.id,
          {
            metadata: {
              ...order.metadata,
              inventoryShortageOnPayment: 'true',
              shortageReason: commitResult.reason || 'Insufficient physical inventory',
              shortageRecordedAt: new Date().toISOString(),
            },
          },
          session
        );
      }

      // Legacy product catalog sync fallback
      if (order.items && order.items.length > 0) {
        const deductionItems = order.items.map((item) => ({
          productId: item.productId || item.id,
          quantity: item.quantity || 1,
        }));
        await productService.deductStock(deductionItems, session).catch((pErr) => {
          logger.warn({ pErr, orderId: order.id }, 'Non-blocking warning syncing legacy product catalog stock');
        });
        logger.info(
          { orderId: order.id, itemCount: deductionItems.length },
          '📦 Committed stock for order items on payment success'
        );
      }

      return updated;
    };

    // If caller passed an existing transaction session (from Webhook), reuse it; otherwise create one 
    const updatedOrder = data.session
      ? await executeDbOperations(data.session)
      : await withDatabaseTransaction(executeDbOperations);

    if (!updatedOrder) return null;

    emitOrderUpdated(updatedOrder);
    emitPaymentSuccess({
      orderId: updatedOrder.id,
      orderNumber: updatedOrder.orderNumber,
      amount: updatedOrder.total,
      currency: updatedOrder.currency,
      customer: {
        name: updatedOrder.customer.name,
        email: updatedOrder.customer.email,
      },
      paymentMethod: updatedOrder.payment.paymentMethodType,
    });

    logger.info(
      {
        orderId: updatedOrder.id,
        orderNumber: updatedOrder.orderNumber,
        customer: updatedOrder.customer.email,
        total: updatedOrder.total,
      },
      '💳 Payment confirmed! Processing order and sending email receipt via Resend'
    );

    // Enqueue order confirmation receipt via BullMQ background queue
    await emailProducer.sendOrderReceipt(updatedOrder).catch((err) => {
      logger.error({ err, orderId: updatedOrder.id }, 'Non-blocking error enqueuing order receipt email');
    });

    // Automatically generate invoice snapshot and PDF for paid order (offloads heavy PDF rendering to BullMQ invoice queue in production)
    await invoiceService.generateInvoiceForOrder(updatedOrder, { asyncPdf: env.NODE_ENV !== 'test' }).catch((err) => {
      logger.error({ err, orderId: updatedOrder.id }, 'Non-blocking error generating invoice for paid order');
    });

    return updatedOrder;
  }

  /**
   * Handle Payment Failure (called by Webhook or checkout confirmation verification)
   */
  async handlePaymentFailure(data: PaymentFailureData): Promise<Order | null> {
    const executeDbOperations = async (session?: mongoose.ClientSession) => {
      let order: Order | null = null;
      if (data.orderId) {
        order = await orderRepository.findById(data.orderId, session);
      }
      if (!order && data.stripeSessionId) {
        order = await orderRepository.findByStripeSessionId(data.stripeSessionId, session);
      }
      if (!order && data.stripePaymentIntentId) {
        order = await orderRepository.findByPaymentIntentId(data.stripePaymentIntentId, session);
      }
      if (!order && data.stripeChargeId && orderRepository.findByChargeId) {
        order = await orderRepository.findByChargeId(data.stripeChargeId, session);
      }
      if (!order && (data.transactionId || data.balanceTransactionId) && orderRepository.findByTransactionId) {
        order = await orderRepository.findByTransactionId((data.transactionId || data.balanceTransactionId)!, session);
      }
      if (!order && data.stripeChargeId && orderRepository.findByChargeId) {
        order = await orderRepository.findByChargeId(data.stripeChargeId, session);
      }

      if (!order) {
        logger.warn({ data }, '⚠️ Order not found for payment failure webhook');
        return null;
      }

      // Check for duplicate / idempotent failure attempt
      const previousActualAttempts = (order.attempt?.history || []).filter((h) => h.status !== 'INITIATED');
      const isDuplicateAttempt = previousActualAttempts.some((entry) => {
        if (data.stripeChargeId && entry.chargeId && entry.chargeId === data.stripeChargeId) {
          return true;
        }
        if (data.attemptId && entry.attemptId && entry.attemptId === data.attemptId) {
          return true;
        }
        if (
          data.stripePaymentIntentId &&
          entry.paymentIntentId === data.stripePaymentIntentId &&
          entry.status === 'FAILED' &&
          entry.declineCode === data.declineCode &&
          entry.errorCode === data.errorCode &&
          Math.abs(new Date(entry.timestamp).getTime() - Date.now()) < 5000
        ) {
          return true;
        }
        return false;
      });

      if (isDuplicateAttempt) {
        logger.info(
          { orderId: order.id, chargeId: data.stripeChargeId, paymentIntentId: data.stripePaymentIntentId },
          'ℹ️ Duplicate payment failure attempt already recorded in history (Idempotent call)'
        );
        return order;
      }

      const rawDecline = (data.declineCode || '').toLowerCase().trim();
      const rawError = (data.errorCode || data.failureCode || '').toLowerCase().trim();
      const rawReason = (data.failureReason || data.failureMessage || '').toLowerCase().trim();

      let failureReasonCode: OrderAttemptReason;

      if (rawDecline === 'insufficient_funds' || rawError === 'insufficient_funds' || /insufficient\s+funds/i.test(rawReason)) {
        failureReasonCode = 'INSUFFICIENT_FUNDS';
      } else if (rawDecline === 'expired_card' || rawError === 'expired_card' || /expired/i.test(rawReason)) {
        failureReasonCode = 'EXPIRED_CARD';
      } else if (rawDecline === 'incorrect_cvc' || rawError === 'incorrect_cvc' || /cvc|security code/i.test(rawReason)) {
        failureReasonCode = 'INCORRECT_CVC';
      } else if (rawDecline === 'incorrect_number' || rawError === 'incorrect_number' || /card number/i.test(rawReason)) {
        failureReasonCode = 'INCORRECT_NUMBER';
      } else if (rawDecline === 'processing_error' || rawError === 'processing_error' || /processing error/i.test(rawReason)) {
        failureReasonCode = 'PROCESSING_ERROR';
      } else if (
        rawDecline === 'authentication_required' ||
        rawError === 'authentication_required' ||
        rawError === 'payment_intent_authentication_failure' ||
        /authentication/i.test(rawReason)
      ) {
        failureReasonCode = 'AUTHENTICATION_REQUIRED';
      } else if (data.declineCode) {
        failureReasonCode = data.declineCode.toUpperCase().replace(/[-\s]+/g, '_') as OrderAttemptReason;
      } else if (rawDecline === 'card_declined' || rawError === 'card_declined' || /card was declined/i.test(rawReason)) {
        failureReasonCode = 'CARD_DECLINED';
      } else if (data.errorCode || data.failureCode) {
        failureReasonCode = (data.errorCode || data.failureCode)!.toUpperCase().replace(/[-\s]+/g, '_') as OrderAttemptReason;
      } else if (data.failureReason || data.failureMessage) {
        failureReasonCode = 'PAYMENT_FAILED';
      } else {
        failureReasonCode = 'CARD_DECLINED';
      }

      const prevAttemptCount =
        order.attempt?.count || order.checkoutAttempt || order.payment?.attempt || 0;
      const currentAttemptCount = Math.max(
        prevAttemptCount,
        previousActualAttempts.length + 1
      );
      const attemptId =
        data.attemptId || data.stripeChargeId || `att_fail_${order.id}_${currentAttemptCount}`;

      const failureObject: OrderAttemptFailure = {
        reason: failureReasonCode,
        declineCode: data.declineCode,
        errorCode: data.errorCode || data.failureCode,
        failureCode: data.failureCode || data.errorCode,
        failureReason: data.failureReason || data.failureMessage,
        failureMessage: data.failureMessage || data.failureReason,
        chargeId: data.stripeChargeId,
        failedAt: new Date(),
      };

      const transactionId =
        data.transactionId ||
        data.stripeChargeId ||
        data.stripePaymentIntentId ||
        order.payment?.transactionId;

      const historyEntry: OrderAttemptHistory = {
        attemptId,
        attemptNumber: currentAttemptCount,
        orderId: order.id,
        status: 'FAILED',
        transactionId,
        sessionId: data.stripeSessionId || order.payment?.stripeSessionId,
        paymentIntentId: data.stripePaymentIntentId || order.payment?.stripePaymentIntentId,
        chargeId: data.stripeChargeId,
        reason: failureReasonCode,
        failureCode: data.failureCode || data.errorCode,
        errorCode: data.errorCode || data.failureCode,
        declineCode: data.declineCode,
        failureMessage: data.failureMessage || data.failureReason,
        failureReason: data.failureReason || data.failureMessage,
        amount: data.amount || order.total,
        currency: data.currency || order.currency,
        paymentMethodType: data.paymentMethodType || order.payment?.paymentMethodType || 'card',
        timestamp: new Date(),
      };

      const prevAttempt = order.attempt || {
        count: currentAttemptCount,
        status: 'INITIATED',
        reason: 'INITIAL_CHECKOUT',
        lastAttemptAt: order.createdAt || new Date(),
        history: [],
      };

      const updatedAttempt: OrderAttemptDetails = {
        ...prevAttempt,
        count: currentAttemptCount,
        status: 'FAILED',
        reason: failureReasonCode,
        failureReason: data.failureReason || data.failureMessage,
        failureMessage: data.failureMessage || data.failureReason,
        declineCode: data.declineCode,
        errorCode: data.errorCode || data.failureCode,
        failureCode: data.failureCode || data.errorCode,
        failure: failureObject,
        lastAttemptAt: new Date(),
        history: [...previousActualAttempts, historyEntry],
      };

      const updatedOrder = await orderRepository.updateStatus(
        order.id,
        OrderStatus.PAYMENT_FAILED,
        {
          transactionId,
          failureReason: data.failureReason || data.failureMessage,
          failureMessage: data.failureMessage || data.failureReason,
          declineCode: data.declineCode,
          errorCode: data.errorCode || data.failureCode,
          failureCode: data.failureCode || data.errorCode,
          paymentStatus: PaymentStatus.FAILED,
          stripePaymentIntentId: data.stripePaymentIntentId || order.payment?.stripePaymentIntentId,
          stripeChargeId: data.stripeChargeId || order.payment?.stripeChargeId,
          paymentMethodType: data.paymentMethodType || order.payment?.paymentMethodType || 'card',
          attempt: currentAttemptCount,
        },
        session
      );

      if (updatedOrder) {
        await orderRepository.updateOrder(
          order.id,
          {
            paymentStatus: PaymentStatus.FAILED,
            attempt: updatedAttempt,
            checkoutAttempt: currentAttemptCount,
          },
          session
        );
        updatedOrder.paymentStatus = PaymentStatus.FAILED;
        updatedOrder.attempt = updatedAttempt;
        updatedOrder.checkoutAttempt = currentAttemptCount;
      }

      return updatedOrder;
    };

    const updatedOrder = data.session
      ? await executeDbOperations(data.session)
      : await withDatabaseTransaction(executeDbOperations);

    if (updatedOrder) {
      emitOrderUpdated(updatedOrder);
      logger.warn(
        {
          orderNumber: updatedOrder.orderNumber,
          reason: data.failureReason || data.failureMessage,
          declineCode: data.declineCode,
          attemptReason: updatedOrder.attempt?.reason,
          attemptCount: updatedOrder.attempt?.count,
        },
        '⚠️ Order marked as PAYMENT_FAILED with attempt details'
      );
      await emailProducer.sendPaymentFailureAlert(updatedOrder, data.failureReason || data.failureMessage).catch(() => {});
    }

    return updatedOrder;
  }

  /**
   * Handle Payment Refund (called by Webhook)
   */
  async handleRefundSuccess(data: RefundSuccessData): Promise<Order | null> {
    let order: Order | null = null;
    if (data.orderId) {
      order = await orderRepository.findById(data.orderId, data.session);
    }
    if (!order && data.stripePaymentIntentId) {
      order = await orderRepository.findByPaymentIntentId(data.stripePaymentIntentId, data.session);
    }

    if (!order) {
      logger.warn({ data }, '⚠️ Order not found for refund webhook');
      return null;
    }

    if (order.status === OrderStatus.REFUNDED) {
      logger.info({ orderNumber: order.orderNumber }, 'ℹ️ Order already marked as REFUNDED (Idempotent call)');
      return order;
    }

    const updatedOrder = await orderRepository.updateStatus(
      order.id,
      OrderStatus.REFUNDED,
      {
        refundId: data.refundId,
        refundAmount: data.refundAmount || order.total,
        refundedAt: new Date(),
        refundReason: data.reason || 'Requested by customer',
        paymentStatus: PaymentStatus.REFUNDED,
      },
      data.session
    );

    if (updatedOrder) {
      logger.info(
        { orderNumber: updatedOrder.orderNumber, refundAmount: data.refundAmount },
        '💸 Refund confirmed! Updating database and sending refund confirmation email via Resend'
      );
      await emailProducer.sendRefundConfirmation(updatedOrder, data.refundAmount, data.reason).catch(() => { });

      // Restore inventory / stock for refunded items
      if (updatedOrder.items && updatedOrder.items.length > 0) {
        const restoreItems = updatedOrder.items.map((item) => ({
          productId: item.productId || item.id,
          quantity: item.quantity || 1,
        }));
        await productService.restoreStock(restoreItems, data.session).catch((err) => {
          logger.error({ err, orderId: updatedOrder.id }, 'Non-blocking error restoring stock for refunded order');
        });
      }

      // Generate Credit Note for refunded order
      await invoiceService
        .generateCreditNoteForRefund({
          orderId: updatedOrder.id,
          orderNumber: updatedOrder.orderNumber,
          userId: updatedOrder.userId || updatedOrder.customer?.customerId,
          refundId: data.refundId,
          refundAmount: data.refundAmount || updatedOrder.total,
          currency: updatedOrder.currency,
          reason: data.reason,
        })
        .catch((err) => {
          logger.error({ err, orderId: updatedOrder.id }, 'Non-blocking error generating credit note for refund');
        });
    }

    return updatedOrder;
  }

  /**
   * Update Payment Details for a charge event (e.g. charge.succeeded, charge.updated)
   * Updates only payment information (transactionId, balanceTransactionId, stripeChargeId, receiptUrl, paymentMethodType)
   * without re-triggering heavy order fulfillment, customer receipts, or cart clearing.
   */
  async updatePaymentInformation(data: ChargeDetailsUpdateData): Promise<Order | null> {
    const executeDbOperations = async (session?: mongoose.ClientSession) => {
      let order: Order | null = null;
      if (data.orderId) {
        order = await orderRepository.findById(data.orderId, session);
      }
      if (!order && data.stripePaymentIntentId) {
        order = await orderRepository.findByPaymentIntentId(data.stripePaymentIntentId, session);
      }
      if (!order && data.stripeChargeId && orderRepository.findByChargeId) {
        order = await orderRepository.findByChargeId(data.stripeChargeId, session);
      }
      if (!order && (data.transactionId || data.balanceTransactionId) && orderRepository.findByTransactionId) {
        order = await orderRepository.findByTransactionId((data.transactionId || data.balanceTransactionId)!, session);
      }

      if (!order) {
        logger.warn({ data }, '⚠️ Order not found for charge payment information update');
        return null;
      }

      const transactionId = data.transactionId || data.balanceTransactionId || data.stripeChargeId;
      const balanceTransactionId = data.balanceTransactionId;

      const paymentUpdates: Partial<Order['payment']> = {
        stripeChargeId: data.stripeChargeId,
        ...(transactionId ? { transactionId } : {}),
        ...(balanceTransactionId ? { balanceTransactionId } : {}),
        ...(data.receiptUrl ? { receiptUrl: data.receiptUrl } : {}),
        ...(data.paymentMethodType ? { paymentMethodType: data.paymentMethodType } : {}),
      };

      const updated = orderRepository.updatePaymentDetails
        ? await orderRepository.updatePaymentDetails(order.id, paymentUpdates, session)
        : await orderRepository.updateOrder(order.id, { payment: { ...order.payment, ...paymentUpdates } }, session);

      // Also update latest attempt history record with transactionId and chargeId if matching
      if (order.attempt?.history && order.attempt.history.length > 0) {
        const history = [...order.attempt.history];
        const lastIndex = history.length - 1;
        const lastEntry = { ...history[lastIndex] };
        if (lastEntry.status === 'SUCCEEDED' || lastEntry.status === 'PAID' || !lastEntry.chargeId) {
          lastEntry.chargeId = data.stripeChargeId;
          if (transactionId) lastEntry.transactionId = transactionId;
          if (balanceTransactionId) lastEntry.balanceTransactionId = balanceTransactionId;
          history[lastIndex] = lastEntry;
          await orderRepository.updateOrder(order.id, { attempt: { ...order.attempt, history } }, session);
        }
      }

      logger.info(
        { orderId: order.id, orderNumber: order.orderNumber, chargeId: data.stripeChargeId, transactionId },
        '💳 Order payment details & transaction ID updated from charge event'
      );

      return updated;
    };

    return data.session
      ? await executeDbOperations(data.session)
      : await withDatabaseTransaction(executeDbOperations);
  }

  /**
   * Handle Payment Cancel or Safe Expiration:
   * - Cancels cancellable Stripe PaymentIntent (preventing late charges)
   * - Safely releases inventory reservation (RESERVED -> RELEASED)
   * - Updates order status to CANCELLED or EXPIRED
   */
  async handlePaymentCancel(
    orderId: string,
    reason: string = 'PAYMENT_CANCELLED',
    session?: mongoose.ClientSession
  ): Promise<Order | null> {
    const executeDbOperations = async (dbSession?: mongoose.ClientSession) => {
      const order = await orderRepository.findById(orderId, dbSession);
      if (!order) {
        logger.warn({ orderId }, '⚠️ Order not found for payment cancellation');
        return null;
      }

      // Never cancel/release a PAID order
      if (order.status === OrderStatus.PAID) {
        logger.info({ orderId }, 'ℹ️ Order is already PAID; ignoring payment cancellation request');
        return order;
      }

      // 1. Cancel Stripe PaymentIntent if it is in a cancellable state
      if (order.payment?.stripePaymentIntentId) {
        await stripeService.cancelPaymentIntent(order.payment.stripePaymentIntentId).catch((cancelErr) => {
          logger.warn({ cancelErr, orderId }, 'Non-blocking warning cancelling Stripe PaymentIntent');
        });
      }

      // 2. Safely release inventory reservation back to available stock
      await inventoryService.releaseReservation(order.id, reason, { session: dbSession });

      // 3. Update order status
      const targetStatus = reason.includes('EXPIRED') ? OrderStatus.EXPIRED : OrderStatus.CANCELLED;
      const updated = await orderRepository.updateStatus(
        order.id,
        targetStatus,
        {
          failureReason: reason,
          paymentStatus: PaymentStatus.PENDING,
          sessionStatus: 'expired',
        },
        dbSession
      );

      return updated;
    };

    const cancelledOrder = session
      ? await executeDbOperations(session)
      : await withDatabaseTransaction(executeDbOperations);

    if (cancelledOrder) {
      emitOrderUpdated(cancelledOrder);
    }
    return cancelledOrder;
  }

  /**
   * Instant mock payment confirmation for testing checkout and real-time sockets
   */
  async simulatePaymentSuccess(orderId: string, paymentMethod: string = 'card'): Promise<Order | null> {
    return this.handlePaymentSuccess({
      orderId,
      paymentMethodType: paymentMethod,
      stripeChargeId: `ch_sim_${uuidv4().replace(/-/g, '').slice(0, 16)}`,
      receiptUrl: `https://payflow.io/receipts/${orderId}`,
    });
  }
}

export const orderFulfillmentService = new OrderFulfillmentService();

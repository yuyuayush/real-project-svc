import mongoose, { ClientSession } from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { Order, OrderAttemptHistory, type IOrderRepository } from '../types/index.js';
import { OrderModel } from '../models/order.schema.js';
import { PaymentAttemptModel } from '../models/payment-attempt.schema.js';
import {
  OrderStatus,
  PaymentStatus,
  FulfillmentStatus,
  assertValidOrderStatusTransition,
  assertValidPaymentStatusTransition,
  normalizeOrderStatus,
  normalizePaymentStatus,
  getValidPredecessorOrderStatuses,
  getValidPredecessorPaymentStatuses,
  InvalidStateTransitionError,
} from '../constants/index.js';
import { logger } from '../config/logger.js';
import { isDatabaseConnected } from '../config/database.js';

export type { IOrderRepository };

const MAX_EMBEDDED_ATTEMPTS = 10;

export class MongoOrderRepository implements IOrderRepository {
  private fallbackMap = new Map<string, Order>();

  async create(order: Order, session?: ClientSession): Promise<Order> {
    const userId = order.userId || order.customer?.customerId;
    const paymentStatus =
      order.paymentStatus ||
      (order.status === OrderStatus.PAID || order.payment?.paymentStatus === 'paid'
        ? PaymentStatus.PAID
        : order.status === OrderStatus.PAYMENT_FAILED || order.payment?.paymentStatus === 'failed'
        ? PaymentStatus.FAILED
        : PaymentStatus.PENDING);
    const fulfillmentStatus = order.fulfillmentStatus || FulfillmentStatus.UNFULFILLED;

    // Normalize snapshot items
    const normalizedItems = (order.items || []).map((item) => {
      const uPrice = typeof item.unitPrice === 'number' ? item.unitPrice : item.price;
      const qty = typeof item.quantity === 'number' ? item.quantity : 1;
      const tPrice = typeof item.totalPrice === 'number' ? item.totalPrice : uPrice * qty;
      return {
        ...item,
        productId: item.productId || item.id,
        price: uPrice,
        unitPrice: uPrice,
        quantity: qty,
        totalPrice: tPrice,
        image: item.image || item.imageUrl,
        imageUrl: item.imageUrl || item.image,
      };
    });

    // Bound embedded attempt history if present
    const boundedAttempt = order.attempt
      ? {
          ...order.attempt,
          history: (order.attempt.history || []).slice(-MAX_EMBEDDED_ATTEMPTS),
        }
      : undefined;

    const orderToCreate: Order = {
      ...order,
      userId,
      paymentStatus,
      fulfillmentStatus,
      items: normalizedItems,
      attempt: boundedAttempt || order.attempt,
    };

    if (!isDatabaseConnected()) {
      this.fallbackMap.set(orderToCreate.id, orderToCreate);
      return orderToCreate;
    }

    let createdDoc: unknown;
    if (session) {
      const [created] = await OrderModel.create([{ ...orderToCreate }], { session });
      createdDoc = created.toJSON();
    } else {
      const created = await OrderModel.create({ ...orderToCreate });
      createdDoc = created.toJSON();
    }

    // Persist attempts to PaymentAttemptModel in background or session
    if (order.attempt?.history && order.attempt.history.length > 0) {
      for (const att of order.attempt.history) {
        await this.recordPaymentAttempt({ ...att, orderId: order.id }, session).catch((err) => {
          logger.warn({ err, orderId: order.id }, 'Non-blocking error recording initial payment attempt');
        });
      }
    }

    return createdDoc as Order;
  }

  async findById(id: string, session?: ClientSession): Promise<Order | null> {
    if (!isDatabaseConnected()) {
      return this.fallbackMap.get(id) || null;
    }
    const doc = await OrderModel.findOne({ id }, null, session ? { session } : {}).lean();
    return doc ? (doc as unknown as Order) : null;
  }

  async findByIdempotencyKey(
    idempotencyKey: string,
    customerId?: string,
    session?: ClientSession
  ): Promise<Order | null> {
    if (!isDatabaseConnected()) {
      for (const ord of this.fallbackMap.values()) {
        if (ord.idempotencyKey === idempotencyKey) {
          if (!customerId || ord.customer?.customerId === customerId) {
            return ord;
          }
        }
      }
      return null;
    }
    const query: Record<string, unknown> = { idempotencyKey };
    if (customerId) {
      query['customer.customerId'] = customerId;
    }
    const doc = await OrderModel.findOne(query, null, session ? { session } : {}).lean();
    return doc ? (doc as unknown as Order) : null;
  }

  async findByOrderNumber(orderNumber: string, session?: ClientSession): Promise<Order | null> {
    if (!isDatabaseConnected()) {
      for (const ord of this.fallbackMap.values()) {
        if (ord.orderNumber === orderNumber) {
          return ord;
        }
      }
      return null;
    }
    const doc = await OrderModel.findOne({ orderNumber }, null, session ? { session } : {}).lean();
    return doc ? (doc as unknown as Order) : null;
  }

  async findByUserId(userId: string, limit: number = 50, session?: ClientSession): Promise<Order[]> {
    const docs = await OrderModel.find(
      { $or: [{ userId }, { 'customer.customerId': userId }] },
      null,
      session ? { session } : {}
    )
      .sort({ createdAt: -1 })
      .limit(limit)
      .lean();
    return docs as unknown as Order[];
  }

  async findByStripeSessionId(sessionId: string, session?: ClientSession): Promise<Order | null> {
    const doc = await OrderModel.findOne(
      {
        $or: [
          { 'payment.stripeSessionId': sessionId },
          { 'attempt.history.sessionId': sessionId },
        ],
      },
      null,
      session ? { session } : {}
    ).lean();
    return doc ? (doc as unknown as Order) : null;
  }

  async findByPaymentIntentId(paymentIntentId: string, session?: ClientSession): Promise<Order | null> {
    if (!isDatabaseConnected()) {
      for (const ord of this.fallbackMap.values()) {
        if (
          ord.payment?.stripePaymentIntentId === paymentIntentId ||
          ord.attempt?.history?.some((h) => h.paymentIntentId === paymentIntentId)
        ) {
          return ord;
        }
      }
      return null;
    }
    const doc = await OrderModel.findOne(
      {
        $or: [
          { 'payment.stripePaymentIntentId': paymentIntentId },
          { 'attempt.history.paymentIntentId': paymentIntentId },
        ],
      },
      null,
      session ? { session } : {}
    ).lean();
    return doc ? (doc as unknown as Order) : null;
  }

  async findByChargeId(chargeId: string, session?: ClientSession): Promise<Order | null> {
    const doc = await OrderModel.findOne(
      {
        $or: [
          { 'payment.stripeChargeId': chargeId },
          { 'attempt.history.chargeId': chargeId },
        ],
      },
      null,
      session ? { session } : {}
    ).lean();
    return doc ? (doc as unknown as Order) : null;
  }

  async findByTransactionId(transactionId: string, session?: ClientSession): Promise<Order | null> {
    const doc = await OrderModel.findOne(
      {
        $or: [
          { 'payment.transactionId': transactionId },
          { 'payment.balanceTransactionId': transactionId },
          { 'attempt.history.transactionId': transactionId },
          { 'attempt.history.balanceTransactionId': transactionId },
        ],
      },
      null,
      session ? { session } : {}
    ).lean();
    return doc ? (doc as unknown as Order) : null;
  }

  async findLatestPendingByCustomerId(customerId: string, session?: ClientSession): Promise<Order | null> {
    const doc = await OrderModel.findOne(
      {
        'customer.customerId': customerId,
        status: OrderStatus.PENDING,
      },
      null,
      session ? { session } : {}
    )
      .sort({ createdAt: -1 })
      .lean();
    return doc ? (doc as unknown as Order) : null;
  }

  async findActivePendingByFingerprint(
    customerId: string,
    cartFingerprint: string,
    session?: ClientSession
  ): Promise<Order | null> {
    const doc = await OrderModel.findOne(
      {
        $or: [
          { 'customer.customerId': customerId },
          { userId: customerId },
          { 'customer.email': customerId.toLowerCase() },
        ],
        cartFingerprint,
        status: { $in: [OrderStatus.PENDING, OrderStatus.PAYMENT_FAILED] },
      },
      null,
      session ? { session } : {}
    )
      .sort({ createdAt: -1 })
      .lean();
    return doc ? (doc as unknown as Order) : null;
  }

  async findStalePendingOrders(
    cutoffDate: Date,
    limit: number = 50,
    session?: ClientSession
  ): Promise<Order[]> {
    if (!isDatabaseConnected()) {
      const results: Order[] = [];
      const now = new Date();
      for (const ord of this.fallbackMap.values()) {
        if (ord.status === OrderStatus.PENDING) {
          const ordExpiry = (ord as any).expiresAt ? new Date((ord as any).expiresAt) : null;
          const ordCreated = ord.createdAt ? new Date(ord.createdAt) : new Date();
          if ((ordExpiry && ordExpiry <= now) || ordCreated <= cutoffDate) {
            results.push(ord);
          }
        }
      }
      return results.slice(0, limit);
    }

    const docs = await OrderModel.find(
      {
        status: OrderStatus.PENDING,
        $or: [
          { expiresAt: { $lte: new Date() } },
          { createdAt: { $lte: cutoffDate } },
        ],
      },
      null,
      session ? { session } : {}
    )
      .sort({ createdAt: 1 })
      .limit(limit)
      .lean();
    return docs as unknown as Order[];
  }

  async findFailedOrdersForReconciliation(
    sinceDate: Date,
    limit: number = 50,
    session?: ClientSession
  ): Promise<Order[]> {
    if (!isDatabaseConnected()) {
      const results: Order[] = [];
      for (const ord of this.fallbackMap.values()) {
        if (
          ord.status === OrderStatus.PAYMENT_FAILED ||
          ord.status === OrderStatus.EXPIRED ||
          ord.status === OrderStatus.CANCELLED
        ) {
          const updated = ord.updatedAt ? new Date(ord.updatedAt) : new Date();
          if (updated >= sinceDate) {
            results.push(ord);
          }
        }
      }
      return results.slice(0, limit);
    }

    const docs = await OrderModel.find(
      {
        status: {
          $in: [
            OrderStatus.PAYMENT_FAILED,
            OrderStatus.EXPIRED,
            OrderStatus.CANCELLED,
          ],
        },
        updatedAt: { $gte: sinceDate },
      },
      null,
      session ? { session } : {}
    )
      .sort({ updatedAt: -1 })
      .limit(limit)
      .lean();
    return docs as unknown as Order[];
  }

  async recordPaymentAttempt(attempt: OrderAttemptHistory, session?: ClientSession): Promise<void> {
    if (!isDatabaseConnected() || !attempt.orderId) return;

    const attemptId = attempt.attemptId || attempt.chargeId || `att_${attempt.orderId}_${attempt.attemptNumber}`;
    const amount = typeof attempt.amount === 'number' ? attempt.amount : 0;
    const currency = attempt.currency || 'USD';

    await PaymentAttemptModel.findOneAndUpdate(
      {
        $or: [
          { attemptId },
          { orderId: attempt.orderId, attemptNumber: attempt.attemptNumber },
        ],
      },
      {
        $setOnInsert: {
          id: uuidv4(),
          attemptId,
          orderId: attempt.orderId,
          attemptNumber: attempt.attemptNumber,
        },
        $set: {
          status: attempt.status,
          transactionId: attempt.transactionId,
          balanceTransactionId: attempt.balanceTransactionId,
          sessionId: attempt.sessionId,
          paymentIntentId: attempt.paymentIntentId,
          chargeId: attempt.chargeId,
          reason: attempt.reason,
          failureCode: attempt.failureCode,
          errorCode: attempt.errorCode,
          declineCode: attempt.declineCode,
          failureMessage: attempt.failureMessage,
          failureReason: attempt.failureReason,
          amount,
          currency,
          paymentMethodType: attempt.paymentMethodType || 'card',
          timestamp: attempt.timestamp || new Date(),
        },
      },
      {
        upsert: true,
        new: true,
        ...(session ? { session } : {}),
      }
    ).catch((err) => {
      // Ignore duplicate key collision gracefully
      if (err && typeof err === 'object' && 'code' in err && (err as { code: number }).code === 11000) {
        logger.debug({ attemptId }, 'Payment attempt already recorded (idempotent upsert)');
      } else {
        logger.warn({ err, attemptId }, 'Failed to record standalone payment attempt');
      }
    });
  }

  async findPaymentAttemptsByOrderId(
    orderId: string,
    session?: ClientSession
  ): Promise<OrderAttemptHistory[]> {
    const docs = await PaymentAttemptModel.find({ orderId }, null, session ? { session } : {})
      .sort({ attemptNumber: 1 })
      .lean();
    return docs.map((doc) => ({
      attemptId: doc.attemptId,
      attemptNumber: doc.attemptNumber,
      orderId: doc.orderId,
      status: doc.status,
      sessionId: doc.sessionId,
      paymentIntentId: doc.paymentIntentId,
      chargeId: doc.chargeId,
      reason: doc.reason,
      failureCode: doc.failureCode,
      errorCode: doc.errorCode,
      declineCode: doc.declineCode,
      failureMessage: doc.failureMessage,
      failureReason: doc.failureReason,
      amount: doc.amount,
      currency: doc.currency,
      paymentMethodType: doc.paymentMethodType,
      timestamp: doc.timestamp,
    }));
  }

  async updateOrder(
    id: string,
    updateData: Partial<Order>,
    session?: ClientSession
  ): Promise<Order | null> {
    const cleanUpdate: Partial<Order> = { ...updateData };

    // If attempt is being updated, bound the embedded history to MAX_EMBEDDED_ATTEMPTS
    // and record the attempt entries into PaymentAttemptModel
    if (cleanUpdate.attempt) {
      const fullHistory = cleanUpdate.attempt.history || [];
      if (fullHistory.length > MAX_EMBEDDED_ATTEMPTS) {
        cleanUpdate.attempt = {
          ...cleanUpdate.attempt,
          history: fullHistory.slice(-MAX_EMBEDDED_ATTEMPTS),
        };
      }

      // Record latest attempts to standalone PaymentAttempt collection
      for (const att of fullHistory) {
        await this.recordPaymentAttempt({ ...att, orderId: id }, session).catch((err) => {
          logger.warn({ err, orderId: id }, 'Error recording payment attempt during updateOrder');
        });
      }
    }

    if (!isDatabaseConnected()) {
      const existing = this.fallbackMap.get(id);
      if (!existing) return null;
      Object.assign(existing, cleanUpdate, { updatedAt: new Date() });
      this.fallbackMap.set(id, existing);
      return existing;
    }

    const options = { new: true, lean: true, ...(session ? { session } : {}) };
    const updated = await OrderModel.findOneAndUpdate(
      { id },
      { $set: { ...cleanUpdate, updatedAt: new Date() } },
      options
    );
    return updated ? (updated as unknown as Order) : null;
  }

  async updatePaymentDetails(
    id: string,
    paymentUpdates: Partial<Order['payment']>,
    session?: ClientSession
  ): Promise<Order | null> {
    if (!isDatabaseConnected()) {
      const existing = this.fallbackMap.get(id);
      if (!existing) return null;
      existing.payment = { ...existing.payment, ...paymentUpdates } as any;
      existing.updatedAt = new Date();
      this.fallbackMap.set(id, existing);
      return existing;
    }

    const updateData: Record<string, unknown> = {
      updatedAt: new Date(),
    };

    for (const [key, value] of Object.entries(paymentUpdates)) {
      if (value !== undefined) {
        updateData[`payment.${key}`] = value;
      }
    }

    const options = { new: true, lean: true, ...(session ? { session } : {}) };
    const updated = await OrderModel.findOneAndUpdate(
      { id },
      { $set: updateData },
      options
    );

    return updated ? (updated as unknown as Order) : null;
  }

  async updateStatus(
    id: string,
    status: OrderStatus,
    paymentUpdates?: Partial<Order['payment']>,
    session?: ClientSession
  ): Promise<Order | null> {
    // 1. Resolve canonical target payment status using PaymentStatus enum
    let targetPaymentStatus: PaymentStatus | undefined;
    const rawPaymentStatus = paymentUpdates?.paymentStatus as string | undefined;
    const lowerRaw = rawPaymentStatus?.toLowerCase();

    if (
      status === OrderStatus.PAID ||
      paymentUpdates?.paymentStatus === PaymentStatus.PAID ||
      lowerRaw === 'paid'
    ) {
      targetPaymentStatus = PaymentStatus.PAID;
    } else if (
      status === OrderStatus.PAYMENT_FAILED ||
      paymentUpdates?.paymentStatus === PaymentStatus.FAILED ||
      lowerRaw === 'failed'
    ) {
      targetPaymentStatus = PaymentStatus.FAILED;
    } else if (
      status === OrderStatus.REFUNDED ||
      paymentUpdates?.paymentStatus === PaymentStatus.REFUNDED ||
      lowerRaw === 'refunded'
    ) {
      targetPaymentStatus = PaymentStatus.REFUNDED;
    } else if (
      status === OrderStatus.REFUND_PENDING ||
      paymentUpdates?.paymentStatus === PaymentStatus.REFUND_PENDING ||
      lowerRaw === 'refund_pending'
    ) {
      targetPaymentStatus = PaymentStatus.REFUND_PENDING;
    } else if (
      paymentUpdates?.paymentStatus === PaymentStatus.PROCESSING ||
      lowerRaw === 'processing'
    ) {
      targetPaymentStatus = PaymentStatus.PROCESSING;
    } else if (
      paymentUpdates?.paymentStatus === PaymentStatus.PENDING ||
      lowerRaw === 'pending' ||
      lowerRaw === 'unpaid'
    ) {
      targetPaymentStatus = PaymentStatus.PENDING;
    }

    if (!isDatabaseConnected()) {
      const existing = this.fallbackMap.get(id);
      if (!existing) return null;

      // Idempotent duplicate: already in target status
      if (
        normalizeOrderStatus(existing.status) === normalizeOrderStatus(status) &&
        (!targetPaymentStatus || normalizePaymentStatus(existing.paymentStatus || existing.payment?.paymentStatus) === targetPaymentStatus)
      ) {
        return existing;
      }

      // Validate Order & Payment state transitions
      assertValidOrderStatusTransition(existing.status, status, id);
      if (targetPaymentStatus) {
        const currPay = existing.paymentStatus || existing.payment?.paymentStatus;
        assertValidPaymentStatusTransition(currPay, targetPaymentStatus, id);
      }

      existing.status = status;
      existing.updatedAt = new Date();
      if (targetPaymentStatus) {
        existing.paymentStatus = targetPaymentStatus;
      }
      if (paymentUpdates) {
        const normalized = { ...paymentUpdates };
        if (targetPaymentStatus) normalized.paymentStatus = targetPaymentStatus;
        existing.payment = { ...existing.payment, ...normalized } as any;
      }
      this.fallbackMap.set(id, existing);
      return existing;
    }

    // Database mode: Atomic conditional Compare-And-Swap (CAS) state update
    // Only matches if current status is an allowed predecessor for target status.
    const allowedOrderPredecessors = getValidPredecessorOrderStatuses(status);
    const query: Record<string, unknown> = {
      id,
      status: { $in: allowedOrderPredecessors },
    };

    if (targetPaymentStatus) {
      const allowedPaymentPredecessors = getValidPredecessorPaymentStatuses(targetPaymentStatus);
      query.$or = [
        { paymentStatus: { $in: allowedPaymentPredecessors } },
        { paymentStatus: { $exists: false } },
        { paymentStatus: null },
      ];
    }

    const updateData: Record<string, unknown> = {
      status,
      updatedAt: new Date(),
    };

    // Keep paymentStatus separate and properly synchronized using canonical enum
    if (targetPaymentStatus) {
      updateData.paymentStatus = targetPaymentStatus;
      updateData['payment.paymentStatus'] = targetPaymentStatus;
    }

    // Keep fulfillmentStatus synchronized with lifecycle progression
    if (status === OrderStatus.PROCESSING) {
      updateData.fulfillmentStatus = FulfillmentStatus.PROCESSING;
    } else if (status === OrderStatus.SHIPPED) {
      updateData.fulfillmentStatus = FulfillmentStatus.PROCESSING;
    } else if (status === OrderStatus.DELIVERED) {
      updateData.fulfillmentStatus = FulfillmentStatus.FULFILLED;
    }

    if (paymentUpdates) {
      const normalizedUpdates = { ...paymentUpdates };
      if (targetPaymentStatus) {
        normalizedUpdates.paymentStatus = targetPaymentStatus;
      }
      for (const [key, value] of Object.entries(normalizedUpdates)) {
        updateData[`payment.${key}`] = value;
      }
    }

    const options = { new: true, lean: true, ...(session ? { session } : {}) };
    const updated = await OrderModel.findOneAndUpdate(
      query,
      { $set: updateData },
      options
    );

    if (updated) {
      return updated as unknown as Order;
    }

    // If update returned null, find existing record to diagnose whether:
    // 1. Order doesn't exist.
    // 2. Order already in target status (idempotent duplicate event -> safe success).
    // 3. Order is in an incompatible state (race lost / invalid transition -> throw domain error).
    const current = await OrderModel.findOne({ id })
      .session(session || null)
      .lean();

    if (!current) {
      return null;
    }

    const currentOrderStatus = normalizeOrderStatus((current as any).status);
    const targetOrderStatus = normalizeOrderStatus(status);

    if (currentOrderStatus === targetOrderStatus) {
      logger.info(
        { orderId: id, currentStatus: currentOrderStatus, targetStatus: targetOrderStatus },
        'ℹ️ Order is already in target status (Idempotent atomic update)'
      );
      return current as unknown as Order;
    }

    // Transition rejected by database concurrency condition
    logger.warn(
      { orderId: id, currentStatus: (current as any).status, attemptedStatus: status },
      '⚠️ Atomic status transition condition failed: invalid state transition'
    );
    throw new InvalidStateTransitionError('Order', String((current as any).status), String(status), id);
  }

  async updateCustomer(id: string, customer: Order['customer'], session?: ClientSession): Promise<Order | null> {
    const options = { new: true, lean: true, ...(session ? { session } : {}) };
    const updatePayload: Record<string, unknown> = {
      customer,
      updatedAt: new Date(),
    };
    if (customer.customerId) {
      updatePayload.userId = customer.customerId;
    }
    const updated = await OrderModel.findOneAndUpdate(
      { id },
      { $set: updatePayload },
      options
    );

    return updated ? (updated as unknown as Order) : null;
  }

  async delete(id: string, session?: ClientSession): Promise<boolean> {
    const options = session ? { session } : {};
    const res = await OrderModel.deleteOne({ id }, options);
    return res.deletedCount > 0;
  }

  async listAll(limit: number = 50): Promise<Order[]> {
    const docs = await OrderModel.find().sort({ createdAt: -1 }).limit(limit).lean();
    return docs as unknown as Order[];
  }
}

export const orderRepository = new MongoOrderRepository();

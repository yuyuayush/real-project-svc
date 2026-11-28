import { v4 as uuidv4 } from 'uuid';
import type { ClientSession } from 'mongoose';
import {
  IInventoryReservation,
  IReservedItem,
  InventoryReservationStatus,
  InventoryMovementType,
  ReserveInventoryInput,
  ReserveInventoryResult,
  CommitReservationResult,
  ReleaseReservationResult,
} from '../../types/inventory.types.js';
import { reservationRepository } from './reservation.repository.js';
import { inventoryRepository } from '../inventory/inventory.repository.js';
import { InventoryMovementModel } from '../../models/inventory-movement.schema.js';
import { OrderModel } from '../../models/order.schema.js';
import { OrderStatus } from '../../constants/order-status.js';
import { stripeService } from '../../services/stripe.service.js';
import { reservationExpirationProducer } from '../../infrastructure/queue/producers/reservation-expiration.producer.js';
import { emitStockUpdated } from '../../config/socket.js';
import { logger } from '../../config/logger.js';
import { BadRequestError } from '../../errors/app-error.js';
import { isDatabaseConnected } from '../../config/database.js';
import { sharedFallbackMovements } from '../inventory/inventory.repository.js';

export class ReservationService {
  private fallbackMovements = sharedFallbackMovements;

  /**
   * Find reservation by orderId
   */
  async findByOrderId(orderId: string, session?: ClientSession): Promise<IInventoryReservation | null> {
    return reservationRepository.findByOrderId(orderId, session);
  }

  /**
   * Find reservation by reservationId or ObjectId
   */
  async findByReservationId(reservationId: string, session?: ClientSession): Promise<IInventoryReservation | null> {
    return reservationRepository.findByReservationId(reservationId, session);
  }

  /**
   * Checks whether payment for this order/reservation has already been confirmed in the payment domain.
   * Protects against race conditions between payment confirmation and expiration.
   */
  async checkOrderPaymentConfirmed(orderId: string, paymentIntentId?: string): Promise<boolean> {
    try {
      if (isDatabaseConnected()) {
        const order = await OrderModel.findOne({
          $or: [{ id: orderId }, { orderNumber: orderId }],
        }).lean();

        if (order) {
          if (
            order.status === OrderStatus.PAID ||
            order.status === OrderStatus.CONFIRMED ||
            order.payment?.paymentStatus === 'paid'
          ) {
            return true;
          }
        }
      }

      // Check Stripe directly if paymentIntentId is provided and not test dummy
      if (paymentIntentId && !paymentIntentId.startsWith('pi_test_mock')) {
        const pi = await stripeService.getPaymentIntent(paymentIntentId).catch(() => null);
        if (pi && (pi as any).status === 'succeeded') {
          return true;
        }
      }

      return false;
    } catch (err: unknown) {
      logger.warn({ err: (err as Error).message, orderId }, 'Error checking order payment status during expiration check');
      return false;
    }
  }

  /**
   * Atomically reserve inventory for an order with multi-variant consistency.
   */
  async createReservation(
    input: ReserveInventoryInput,
    session?: ClientSession
  ): Promise<ReserveInventoryResult> {
    const { orderId, userId, cartFingerprint, items, leaseMinutes = 30 } = input;

    // 1. Idempotency Check: if reservation for this order already exists, return it
    const existing = await reservationRepository.findByOrderId(orderId, session);
    if (existing) {
      if (
        existing.status === InventoryReservationStatus.ACTIVE ||
        (existing.status as any) === 'RESERVED'
      ) {
        logger.info({ orderId }, 'ℹ️ Active inventory reservation already exists for order (Idempotent call)');
        return { success: true, reservation: existing };
      }
      if (existing.status === InventoryReservationStatus.COMMITTED) {
        logger.info({ orderId }, 'ℹ️ Inventory already COMMITTED for order (Idempotent call)');
        return { success: true, reservation: existing };
      }
    }

    // 2. Validate all variants and check available stock
    const resolvedItems: Array<{ variantId: string; productId: string; sku: string; name: string; quantity: number; unitPrice: number }> = [];
    const unavailableItems: ReserveInventoryResult['unavailableItems'] = [];

    for (const item of items) {
      const lookupKey = item.variantId || item.productId;
      const variant = await inventoryRepository.findByVariantId(lookupKey, session);

      if (!variant) {
        continue; // Unmanaged legacy/test product
      }

      const available = variant.availableStock ?? Math.max(0, variant.stockOnHand - variant.reservedStock - (variant.soldQuantity || 0));
      if (!variant.isActive || available < item.quantity) {
        unavailableItems.push({
          variantId: variant.id,
          sku: variant.sku,
          name: variant.name,
          requested: item.quantity,
          available,
        });
      }

      resolvedItems.push({
        variantId: variant.id,
        productId: variant.productId,
        sku: variant.sku,
        name: variant.name,
        quantity: item.quantity,
        unitPrice: item.price ?? variant.price,
      });
    }

    if (unavailableItems.length > 0) {
      const first = unavailableItems[0];
      logger.warn({ orderId, unavailableItems }, '⚠️ Inventory reservation rejected due to insufficient stock');
      throw new BadRequestError(
        `Insufficient stock for '${first.name}' (${first.sku}): requested ${first.requested}, but only ${first.available} available.`
      );
    }

    // 3. Atomically reserve stock for each variant using conditional Compare-And-Swap
    const reservedItemsList: IReservedItem[] = [];
    const rollbackList: Array<{ variantId: string; quantity: number }> = [];

    for (const resItem of resolvedItems) {
      const updated = await inventoryRepository.reserveVariantStock(resItem.variantId, resItem.quantity, session);

      if (!updated) {
        // Concurrency clash: another checkout won the remaining stock
        logger.warn({ orderId, variantId: resItem.variantId, sku: resItem.sku }, '⚠️ Concurrent checkout collision: stock reservation condition failed');

        if (!session) {
          for (const rb of rollbackList) {
            await inventoryRepository.releaseVariantStock(rb.variantId, rb.quantity).catch(() => {});
          }
        }

        throw new BadRequestError(
          `Item '${resItem.name}' (${resItem.sku}) was just purchased by another customer. Please adjust quantity.`
        );
      }

      rollbackList.push({ variantId: resItem.variantId, quantity: resItem.quantity });
      reservedItemsList.push({
        productId: resItem.productId,
        variantId: resItem.variantId,
        sku: resItem.sku,
        name: resItem.name,
        quantity: resItem.quantity,
        unitPrice: resItem.unitPrice,
      });

      // Write immutable movement record
      await this.createMovementRecord(
        {
          variantId: resItem.variantId,
          sku: resItem.sku,
          movementType: InventoryMovementType.STOCK_RESERVED,
          quantity: resItem.quantity,
          referenceType: 'RESERVATION',
          referenceId: orderId,
          orderId,
          idempotencyKey: `res_create:${orderId}:${resItem.variantId}`,
          previousOnHand: updated.stockOnHand,
          newOnHand: updated.stockOnHand,
          previousReserved: updated.reservedStock - resItem.quantity,
          newReserved: updated.reservedStock,
          reason: 'Checkout inventory reservation lock',
          performedBy: userId || 'checkout_system',
        },
        session
      );

      // Emit real-time stock update
      emitStockUpdated({
        productId: resItem.productId,
        stockCount: updated.availableStock || 0,
        inStock: (updated.availableStock || 0) > 0,
        delta: -resItem.quantity,
      });
    }

    // 4. Create and persist reservation record
    const reservationId = `res_${uuidv4().replace(/-/g, '').slice(0, 16)}`;
    const expiresAt = new Date(Date.now() + leaseMinutes * 60 * 1000);

    const reservationData: IInventoryReservation = {
      id: reservationId,
      reservationId,
      orderId,
      userId,
      cartFingerprint,
      paymentIntentId: input.paymentIntentId,
      stripeSessionId: input.stripeSessionId,
      status: InventoryReservationStatus.ACTIVE,
      items: reservedItemsList,
      expiresAt,
      metadata: input.metadata,
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    const saved = await reservationRepository.createReservation(reservationData, session);

    // Schedule delayed BullMQ expiration job using actual expiration timestamp
    await reservationExpirationProducer.scheduleExpiration(reservationId, orderId, expiresAt);

    logger.info(
      { orderId, reservationId, itemCount: reservedItemsList.length, expiresAt },
      '🔒 Inventory reservation created and expiration job scheduled'
    );

    return {
      success: true,
      reservation: saved,
    };
  }

  /**
   * Commits reserved stock upon verified payment confirmation.
   */
  async commitReservation(
    orderId: string,
    options?: { paymentIntentId?: string; session?: ClientSession }
  ): Promise<CommitReservationResult> {
    const session = options?.session;
    let reservation = await reservationRepository.findByOrderId(orderId, session);

    if (!reservation) {
      logger.info({ orderId }, 'ℹ️ No active reservation found for order commit (Legacy/direct order)');
      return { success: true, reason: 'No reservation tracked for order' };
    }

    // Idempotency: if already COMMITTED, return immediately
    if (reservation.status === InventoryReservationStatus.COMMITTED) {
      logger.info({ orderId }, 'ℹ️ Reservation already COMMITTED (Idempotent call)');
      return { success: true, alreadyCommitted: true, reservation };
    }

    // Normal Flow: transition from ACTIVE / RESERVED to COMMITTED
    const isEligibleActive =
      reservation.status === InventoryReservationStatus.ACTIVE ||
      (reservation.status as any) === 'RESERVED';

    if (isEligibleActive) {
      const transitioned = await reservationRepository.transitionStatus(
        orderId,
        [InventoryReservationStatus.ACTIVE, 'RESERVED' as any],
        InventoryReservationStatus.COMMITTED,
        {
          committedAt: new Date(),
          paymentIntentId: options?.paymentIntentId || reservation.paymentIntentId,
        },
        session
      );

      if (transitioned) {
        for (const item of reservation.items) {
          const currentVariant = await inventoryRepository.findByVariantId(item.variantId, session);
          const updated = await inventoryRepository.commitVariantStock(item.variantId, item.quantity, session);

          if (updated && currentVariant) {
            await this.createMovementRecord(
              {
                variantId: item.variantId,
                sku: item.sku,
                movementType: InventoryMovementType.STOCK_COMMITTED,
                quantity: item.quantity,
                referenceType: 'ORDER',
                referenceId: orderId,
                orderId,
                idempotencyKey: `stock_commit:${orderId}:${item.variantId}`,
                previousOnHand: currentVariant.stockOnHand,
                newOnHand: updated.stockOnHand,
                previousReserved: currentVariant.reservedStock,
                newReserved: updated.reservedStock,
                reason: 'Payment verified - stock committed to sale',
                performedBy: 'stripe_payment_fulfillment',
              },
              session
            );

            emitStockUpdated({
              productId: item.productId,
              stockCount: updated.availableStock || 0,
              inStock: (updated.availableStock || 0) > 0,
            });
          }
        }

        await reservationExpirationProducer.cancelScheduledExpiration(reservation.id).catch(() => {});
        logger.info({ orderId }, '✅ Inventory reservation committed to SALE');
        return { success: true, reservation };
      } else {
        // Race condition: another worker / webhook or expiration worker ran concurrently
        const fresh = await reservationRepository.findByOrderId(orderId, session);
        if (fresh?.status === InventoryReservationStatus.COMMITTED) {
          logger.info({ orderId }, 'ℹ️ Reservation was concurrently COMMITTED by another process (Idempotent success)');
          return { success: true, alreadyCommitted: true, reservation: fresh };
        }
        if (fresh) {
          reservation = fresh;
        }
      }
    }

    // Scenario D: Delayed payment confirmation arrived after reservation was already EXPIRED or CANCELLED
    const isReleased =
      reservation.status === InventoryReservationStatus.EXPIRED ||
      reservation.status === InventoryReservationStatus.CANCELLED ||
      (reservation.status as any) === 'RELEASED';

    if (isReleased) {
      logger.warn(
        { orderId, status: reservation.status },
        '⚠️ Scenario D Intercepted: Payment confirmed after reservation was EXPIRED/CANCELLED. Attempting inventory recovery...'
      );

      let canFulfillAll = true;
      for (const item of reservation.items) {
        const variant = await inventoryRepository.findByVariantId(item.variantId, session);
        if (!variant || (variant.availableStock || 0) < item.quantity) {
          canFulfillAll = false;
          break;
        }
      }

      if (canFulfillAll) {
        for (const item of reservation.items) {
          const currentVariant = await inventoryRepository.findByVariantId(item.variantId, session);
          const updated = await inventoryRepository.recoverAndCommitVariantStock(item.variantId, item.quantity, session);

          if (updated && currentVariant) {
            await this.createMovementRecord(
              {
                variantId: item.variantId,
                sku: item.sku,
                movementType: InventoryMovementType.STOCK_COMMITTED,
                quantity: item.quantity,
                referenceType: 'ORDER',
                referenceId: orderId,
                orderId,
                idempotencyKey: `stock_recovered:${orderId}:${item.variantId}`,
                previousOnHand: currentVariant.stockOnHand,
                newOnHand: updated.stockOnHand,
                reason: 'Scenario D: Recovered sale after reservation release',
                performedBy: 'reconciliation_payment_recovery',
              },
              session
            );

            emitStockUpdated({
              productId: item.productId,
              stockCount: updated.availableStock || 0,
              inStock: (updated.availableStock || 0) > 0,
            });
          }
        }

        await reservationRepository.transitionStatus(
          orderId,
          reservation.status,
          InventoryReservationStatus.COMMITTED,
          {
            committedAt: new Date(),
            metadata: { ...reservation.metadata, recoveredFromReleased: true },
          },
          session
        );

        logger.info({ orderId }, '🎉 Scenario D Recovery Succeeded: Stock recovered and committed');
        return { success: true, recoveredFromReleased: true, reservation };
      } else {
        logger.error(
          { orderId },
          '🚨 Scenario D Critical Shortage: Physical inventory was depleted before delayed payment arrived!'
        );

        return {
          success: false,
          shortage: true,
          reason: 'Physical inventory no longer available for delayed payment',
          reservation,
        };
      }
    }

    return { success: false, reason: `Invalid reservation state for commit: ${reservation.status}` };
  }

  /**
   * Safely expires an active reservation when TTL elapsed without payment.
   */
  async expireReservation(
    orderOrReservationId: string,
    reason: string = 'CHECKOUT_TTL_EXPIRED',
    options?: { session?: ClientSession }
  ): Promise<ReleaseReservationResult> {
    const session = options?.session;
    const reservation =
      (await reservationRepository.findByReservationId(orderOrReservationId, session)) ||
      (await reservationRepository.findByOrderId(orderOrReservationId, session));

    if (!reservation) {
      return { success: true, reason: 'No reservation to expire' };
    }

    if (reservation.status === InventoryReservationStatus.COMMITTED) {
      return { success: false, alreadyCommitted: true, reason: 'Committed reservation cannot be expired' };
    }

    if (
      reservation.status === InventoryReservationStatus.EXPIRED ||
      reservation.status === InventoryReservationStatus.CANCELLED ||
      (reservation.status as any) === 'RELEASED'
    ) {
      return { success: true, alreadyReleased: true, reservation };
    }

    const transitioned = await reservationRepository.transitionStatus(
      reservation.orderId,
      [InventoryReservationStatus.ACTIVE, 'RESERVED' as any],
      InventoryReservationStatus.EXPIRED,
      {
        expiredAt: new Date(),
        releaseReason: reason,
      },
      session
    );

    if (transitioned) {
      // Cancel cancellable Stripe PaymentIntent if present
      if (reservation.paymentIntentId) {
        await stripeService.cancelPaymentIntent(reservation.paymentIntentId).catch(() => {});
      }

      for (const item of reservation.items) {
        const currentVariant = await inventoryRepository.findByVariantId(item.variantId, session);
        const updated = await inventoryRepository.releaseVariantStock(item.variantId, item.quantity, session);

        if (updated && currentVariant) {
          await this.createMovementRecord(
            {
              variantId: item.variantId,
              sku: item.sku,
              movementType: InventoryMovementType.RESERVATION_RELEASED,
              quantity: item.quantity,
              referenceType: 'RESERVATION',
              referenceId: reservation.orderId,
              orderId: reservation.orderId,
              reservationId: reservation.reservationId || reservation.id,
              idempotencyKey: `res_expire:${reservation.orderId}:${item.variantId}`,
              previousOnHand: currentVariant.stockOnHand,
              newOnHand: updated.stockOnHand,
              previousReserved: currentVariant.reservedStock,
              newReserved: updated.reservedStock,
              reason: `Reservation expired: ${reason}`,
              performedBy: 'reservation_expiration_worker',
            },
            session
          );

          emitStockUpdated({
            productId: item.productId,
            stockCount: updated.availableStock || 0,
            inStock: (updated.availableStock || 0) > 0,
            delta: item.quantity,
          });
        }
      }

      logger.info(
        { orderId: reservation.orderId, reservationId: reservation.id, reason },
        '🔓 Reservation EXPIRED and inventory released'
      );
      return { success: true, reservation };
    }

    // Atomic concurrency protection: if transition returned false, another concurrent worker or payment confirmation won the race
    const fresh =
      (await reservationRepository.findByReservationId(orderOrReservationId, session)) ||
      (await reservationRepository.findByOrderId(orderOrReservationId, session));

    if (fresh?.status === InventoryReservationStatus.COMMITTED) {
      logger.info(
        { orderId: reservation.orderId },
        'ℹ️ Concurrent race: Reservation was committed by payment confirmation, skipping expiration release'
      );
      return {
        success: false,
        alreadyCommitted: true,
        reason: 'Reservation was committed concurrently by payment confirmation',
        reservation: fresh,
      };
    }

    logger.info(
      { orderId: reservation.orderId, currentStatus: fresh?.status },
      'ℹ️ Concurrent race: Reservation was already transitioned by another worker (Duplicate release prevented)'
    );
    return {
      success: true,
      alreadyReleased: true,
      reason: 'Reservation was transitioned concurrently by another worker',
      reservation: fresh || reservation,
    };
  }

  /**
   * Releases an active reservation back to available inventory.
   */
  async releaseReservation(
    orderId: string,
    reason: string = 'CHECKOUT_CANCELLED',
    options?: { session?: ClientSession }
  ): Promise<ReleaseReservationResult> {
    return this.cancelReservation(orderId, reason, options);
  }

  /**
   * Intentionally cancels an active reservation.
   */
  async cancelReservation(
    orderId: string,
    reason: string = 'CHECKOUT_CANCELLED',
    options?: { session?: ClientSession }
  ): Promise<ReleaseReservationResult> {
    const session = options?.session;
    const reservation = await reservationRepository.findByOrderId(orderId, session);

    if (!reservation) {
      return { success: true, reason: 'No reservation to cancel' };
    }

    if (reservation.status === InventoryReservationStatus.COMMITTED) {
      return { success: false, alreadyCommitted: true, reason: 'Committed reservation cannot be cancelled' };
    }

    if (
      reservation.status === InventoryReservationStatus.CANCELLED ||
      reservation.status === InventoryReservationStatus.EXPIRED ||
      (reservation.status as any) === 'RELEASED'
    ) {
      return { success: true, alreadyReleased: true, reservation };
    }

    const transitioned = await reservationRepository.transitionStatus(
      orderId,
      [InventoryReservationStatus.ACTIVE, 'RESERVED' as any],
      InventoryReservationStatus.CANCELLED,
      {
        releasedAt: new Date(),
        releaseReason: reason,
      },
      session
    );

    if (transitioned) {
      if (reservation.paymentIntentId) {
        await stripeService.cancelPaymentIntent(reservation.paymentIntentId).catch(() => {});
      }

      for (const item of reservation.items) {
        const currentVariant = await inventoryRepository.findByVariantId(item.variantId, session);
        const updated = await inventoryRepository.releaseVariantStock(item.variantId, item.quantity, session);

        if (updated && currentVariant) {
          await this.createMovementRecord(
            {
              variantId: item.variantId,
              sku: item.sku,
              movementType: InventoryMovementType.RESERVATION_RELEASED,
              quantity: item.quantity,
              referenceType: 'RESERVATION',
              referenceId: orderId,
              orderId,
              reservationId: reservation.reservationId || reservation.id,
              idempotencyKey: `res_cancel:${orderId}:${item.variantId}`,
              previousOnHand: currentVariant.stockOnHand,
              newOnHand: updated.stockOnHand,
              previousReserved: currentVariant.reservedStock,
              newReserved: updated.reservedStock,
              reason: `Reservation cancelled: ${reason}`,
              performedBy: 'reservation_cancel_system',
            },
            session
          );

          emitStockUpdated({
            productId: item.productId,
            stockCount: updated.availableStock || 0,
            inStock: (updated.availableStock || 0) > 0,
            delta: item.quantity,
          });
        }
      }

      logger.info({ orderId, reason }, '🔓 Reservation CANCELLED and inventory released');
      return { success: true, reservation };
    }

    // Atomic concurrency protection: if transition returned false, another process transitioned it
    const fresh = await reservationRepository.findByOrderId(orderId, session);

    if (fresh?.status === InventoryReservationStatus.COMMITTED) {
      logger.info(
        { orderId },
        'ℹ️ Concurrent race: Reservation was committed by payment confirmation, skipping cancellation release'
      );
      return {
        success: false,
        alreadyCommitted: true,
        reason: 'Committed reservation cannot be cancelled',
        reservation: fresh,
      };
    }

    logger.info(
      { orderId, currentStatus: fresh?.status },
      'ℹ️ Concurrent race: Reservation was already transitioned by another worker (Duplicate release prevented)'
    );
    return {
      success: true,
      alreadyReleased: true,
      reason: 'Reservation was transitioned concurrently by another worker',
      reservation: fresh || reservation,
    };
  }

  /**
   * Sweeps and expires all active reservations whose expiresAt <= cutoffDate.
   */
  async expireStaleReservations(cutoffDate: Date = new Date(), limit: number = 50): Promise<string[]> {
    const expiredList: string[] = [];
    const staleReservations = await reservationRepository.findActiveExpired(cutoffDate, limit);

    for (const res of staleReservations) {
      try {
        const result = await this.expireReservation(res.orderId, 'STALE_SWEEP_EXPIRED');
        if (result.success && !result.alreadyReleased) {
          expiredList.push(res.orderId);
        }
      } catch (err: unknown) {
        logger.error({ err: (err as Error).message, orderId: res.orderId }, 'Error expiring stale reservation');
      }
    }

    return expiredList;
  }

  /**
   * Writes an immutable audit movement record with idempotency protection.
   */
  private async createMovementRecord(
    entry: {
      variantId: string;
      sku: string;
      movementType: InventoryMovementType | string;
      quantity: number;
      referenceType: string;
      referenceId: string;
      orderId?: string;
      reservationId?: string;
      idempotencyKey: string;
      previousOnHand?: number;
      newOnHand?: number;
      previousReserved?: number;
      newReserved?: number;
      reason?: string;
      performedBy?: string;
    },
    session?: ClientSession
  ): Promise<void> {
    const movementDoc = {
      id: uuidv4(),
      ...entry,
      createdAt: new Date(),
    };

    if (isDatabaseConnected()) {
      try {
        await InventoryMovementModel.create([movementDoc], { session: session || undefined });
      } catch (err: unknown) {
        if (err && typeof err === 'object' && 'code' in err && (err as { code: number }).code === 11000) {
          logger.warn(
            { idempotencyKey: entry.idempotencyKey },
            'Duplicate movement record ignored due to unique idempotencyKey'
          );
          return;
        }
        throw err;
      }
    } else {
      if (this.fallbackMovements.has(entry.idempotencyKey)) {
        return;
      }
      this.fallbackMovements.set(entry.idempotencyKey, movementDoc);
    }
  }
}

export const reservationService = new ReservationService();

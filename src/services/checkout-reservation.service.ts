import { v4 as uuidv4 } from 'uuid';
import mongoose from 'mongoose';
import { CheckoutReservationModel } from '../models/checkout-reservation.schema.js';
import {
  ReservationStatus,
  ReservationResult,
  AcquireReservationOptions,
  CompleteReservationOptions,
  ReleaseReservationOptions,
  ICheckoutReservation,
} from '../types/reservation.types.js';
import { isDatabaseConnected } from '../config/database.js';
import { logger } from '../config/logger.js';

interface FallbackReservationEntry {
  reservationId: string;
  userId: string;
  cartFingerprint: string;
  status: ReservationStatus;
  lockToken: string;
  expiresAt: Date;
  orderId?: string;
  stripeSessionId?: string;
  updatedAt: Date;
}

export class CheckoutReservationService {
  private defaultLeaseSeconds = 12;
  private fallbackStore = new Map<string, FallbackReservationEntry>();

  /**
   * Clears the fallback memory store (useful for unit testing).
   */
  clearFallbackStore(): void {
    this.fallbackStore.clear();
  }

  /**
   * Atomically acquires a checkout reservation lock for a specific user and cart fingerprint.
   * Prevents concurrent instances from processing the same checkout simultaneously.
   */
  async acquireCheckoutReservation(options: AcquireReservationOptions): Promise<ReservationResult> {
    if (!isDatabaseConnected()) {
      return this.acquireFallback(options);
    }

    const { userId, cartFingerprint, metadata } = options;
    const leaseSeconds = options.leaseSeconds || this.defaultLeaseSeconds;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + leaseSeconds * 1000);
    const newLockToken = uuidv4();

    try {
      // 1. Reclaim an expired lock atomically using Compare-And-Swap (status: LOCKED, expiresAt <= now)
      const reclaimed = await CheckoutReservationModel.findOneAndUpdate(
        {
          userId,
          cartFingerprint,
          status: ReservationStatus.LOCKED,
          expiresAt: { $lte: now },
        },
        {
          $set: {
            lockToken: newLockToken,
            expiresAt,
            orderId: undefined,
            stripeSessionId: undefined,
            status: ReservationStatus.LOCKED,
            updatedAt: now,
          },
        },
        { new: true }
      );

      if (reclaimed) {
        logger.info(
          { userId, cartFingerprint, reservationId: reclaimed._id.toString(), lockToken: newLockToken },
          '🔒 Reclaimed expired checkout reservation lock'
        );
        return {
          acquired: true,
          reservationId: reclaimed._id.toString(),
          lockToken: newLockToken,
          expiresAt,
        };
      }

      // 2. Check if an active (unexpired) reservation lock currently exists
      const activeLock = await CheckoutReservationModel.findOne({
        userId,
        cartFingerprint,
        status: ReservationStatus.LOCKED,
        expiresAt: { $gt: now },
      });

      if (activeLock) {
        logger.warn(
          { userId, cartFingerprint, reservationId: activeLock._id.toString(), expiresAt: activeLock.expiresAt },
          '⚠️ Active checkout reservation in progress for this user & cart fingerprint'
        );
        return {
          acquired: false,
          reason: 'CHECKOUT_IN_PROGRESS',
          existingReservation: {
            reservationId: activeLock._id.toString(),
            expiresAt: activeLock.expiresAt,
          },
        };
      }

      // 3. Atomically create a new reservation (Protected by partial unique index on status=LOCKED)
      const newReservation = await CheckoutReservationModel.create({
        userId,
        cartFingerprint,
        status: ReservationStatus.LOCKED,
        lockToken: newLockToken,
        expiresAt,
        metadata,
      });

      logger.info(
        { userId, cartFingerprint, reservationId: newReservation._id.toString(), lockToken: newLockToken },
        '🔒 Acquired new checkout reservation lock'
      );

      return {
        acquired: true,
        reservationId: newReservation._id.toString(),
        lockToken: newLockToken,
        expiresAt,
      };
    } catch (err: unknown) {
      // Handle race condition where two instances hit step 3 simultaneously
      if (err && typeof err === 'object' && 'code' in err && (err as { code: number }).code === 11000) {
        logger.warn(
          { userId, cartFingerprint },
          'Concurrent checkout reservation collision intercepted by partial unique index (E11000)'
        );
        return {
          acquired: false,
          reason: 'CHECKOUT_IN_PROGRESS',
        };
      }
      throw err;
    }
  }

  /**
   * Safely marks a reservation as COMPLETED after order and Stripe Checkout Session are created.
   * Validates lockToken ownership so expired/stolen locks cannot be modified.
   */
  async completeReservation(options: CompleteReservationOptions): Promise<boolean> {
    if (!isDatabaseConnected()) {
      return this.completeFallback(options);
    }

    const { reservationId, lockToken, orderId, stripeSessionId } = options;
    const now = new Date();

    const query: Record<string, unknown> = {
      lockToken,
      status: ReservationStatus.LOCKED,
    };

    if (mongoose.Types.ObjectId.isValid(reservationId)) {
      query._id = reservationId;
    } else {
      query.id = reservationId;
    }

    const updated = await CheckoutReservationModel.findOneAndUpdate(
      query,
      {
        $set: {
          status: ReservationStatus.COMPLETED,
          orderId,
          stripeSessionId,
          updatedAt: now,
        },
      },
      { new: true }
    );

    if (!updated) {
      logger.warn(
        { reservationId, lockToken },
        '⚠️ Could not complete checkout reservation: lock token mismatch or reservation no longer LOCKED'
      );
      return false;
    }

    logger.info({ reservationId, orderId, stripeSessionId }, '✅ Checkout reservation marked as COMPLETED');
    return true;
  }

  /**
   * Safely releases an active reservation when checkout creation fails or is aborted.
   * Validates lockToken ownership to prevent releasing another worker's reclaimed lock.
   */
  async releaseReservation(options: ReleaseReservationOptions): Promise<boolean> {
    if (!isDatabaseConnected()) {
      return this.releaseFallback(options);
    }

    const { reservationId, lockToken } = options;
    const now = new Date();

    const query: Record<string, unknown> = {
      lockToken,
      status: ReservationStatus.LOCKED,
    };

    if (mongoose.Types.ObjectId.isValid(reservationId)) {
      query._id = reservationId;
    } else {
      query.id = reservationId;
    }

    const updated = await CheckoutReservationModel.findOneAndUpdate(
      query,
      {
        $set: {
          status: ReservationStatus.RELEASED,
          updatedAt: now,
        },
      },
      { new: true }
    );

    if (!updated) {
      logger.warn(
        { reservationId, lockToken },
        '⚠️ Could not release checkout reservation: lock token mismatch or reservation already changed'
      );
      return false;
    }

    logger.info({ reservationId }, '🔓 Checkout reservation safely RELEASED');
    return true;
  }

  /**
   * Retrieves reservation by ID.
   */
  async getReservation(reservationId: string): Promise<ICheckoutReservation | null> {
    if (!isDatabaseConnected()) {
      for (const entry of this.fallbackStore.values()) {
        if (entry.reservationId === reservationId) {
          return {
            id: entry.reservationId,
            userId: entry.userId,
            cartFingerprint: entry.cartFingerprint,
            status: entry.status,
            lockToken: entry.lockToken,
            expiresAt: entry.expiresAt,
            orderId: entry.orderId,
            stripeSessionId: entry.stripeSessionId,
            createdAt: entry.updatedAt,
            updatedAt: entry.updatedAt,
          };
        }
      }
      return null;
    }

    const query: Record<string, unknown> = {};
    if (mongoose.Types.ObjectId.isValid(reservationId)) {
      query._id = reservationId;
    } else {
      query.id = reservationId;
    }
    const doc = await CheckoutReservationModel.findOne(query).lean();
    return doc ? (doc as unknown as ICheckoutReservation) : null;
  }

  // --- Offline Fallback Methods ---

  private acquireFallback(options: AcquireReservationOptions): ReservationResult {
    const { userId, cartFingerprint } = options;
    const leaseSeconds = options.leaseSeconds || this.defaultLeaseSeconds;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + leaseSeconds * 1000);
    const newLockToken = uuidv4();
    const key = `${userId}:${cartFingerprint}`;

    const existing = this.fallbackStore.get(key);
    if (existing && existing.status === ReservationStatus.LOCKED) {
      if (existing.expiresAt.getTime() > now.getTime()) {
        return {
          acquired: false,
          reason: 'CHECKOUT_IN_PROGRESS',
          existingReservation: {
            reservationId: existing.reservationId,
            expiresAt: existing.expiresAt,
          },
        };
      }
    }

    const reservationId = existing?.reservationId || uuidv4();
    this.fallbackStore.set(key, {
      reservationId,
      userId,
      cartFingerprint,
      status: ReservationStatus.LOCKED,
      lockToken: newLockToken,
      expiresAt,
      updatedAt: now,
    });

    return {
      acquired: true,
      reservationId,
      lockToken: newLockToken,
      expiresAt,
    };
  }

  private completeFallback(options: CompleteReservationOptions): boolean {
    const { reservationId, lockToken, orderId, stripeSessionId } = options;
    for (const [key, entry] of this.fallbackStore.entries()) {
      if (entry.reservationId === reservationId) {
        if (entry.lockToken !== lockToken || entry.status !== ReservationStatus.LOCKED) {
          return false;
        }
        entry.status = ReservationStatus.COMPLETED;
        entry.orderId = orderId;
        entry.stripeSessionId = stripeSessionId;
        entry.updatedAt = new Date();
        this.fallbackStore.set(key, entry);
        return true;
      }
    }
    return false;
  }

  private releaseFallback(options: ReleaseReservationOptions): boolean {
    const { reservationId, lockToken } = options;
    for (const [key, entry] of this.fallbackStore.entries()) {
      if (entry.reservationId === reservationId) {
        if (entry.lockToken !== lockToken || entry.status !== ReservationStatus.LOCKED) {
          return false;
        }
        entry.status = ReservationStatus.RELEASED;
        entry.updatedAt = new Date();
        this.fallbackStore.set(key, entry);
        return true;
      }
    }
    return false;
  }
}

export const checkoutReservationService = new CheckoutReservationService();


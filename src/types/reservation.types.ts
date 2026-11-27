export enum ReservationStatus {
  LOCKED = 'LOCKED',
  COMPLETED = 'COMPLETED',
  RELEASED = 'RELEASED',
  EXPIRED = 'EXPIRED',
}

export interface ICheckoutReservation {
  id: string;
  userId: string;
  cartFingerprint: string;
  status: ReservationStatus;
  lockToken: string;
  expiresAt: Date;
  orderId?: string;
  stripeSessionId?: string;
  metadata?: Record<string, unknown>;
  createdAt: Date;
  updatedAt: Date;
}

export type ReservationResult =
  | {
      acquired: true;
      reservationId: string;
      lockToken: string;
      expiresAt: Date;
    }
  | {
      acquired: false;
      reason: 'CHECKOUT_IN_PROGRESS';
      existingReservation?: {
        reservationId?: string;
        expiresAt?: Date;
      };
    };

export interface AcquireReservationOptions {
  userId: string;
  cartFingerprint: string;
  leaseSeconds?: number;
  metadata?: Record<string, unknown>;
}

export interface CompleteReservationOptions {
  reservationId: string;
  lockToken: string;
  orderId?: string;
  stripeSessionId?: string;
}

export interface ReleaseReservationOptions {
  reservationId: string;
  lockToken: string;
  reason?: string;
}

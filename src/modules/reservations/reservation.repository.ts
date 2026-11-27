import mongoose, { type ClientSession } from 'mongoose';
import {
  IInventoryReservation,
  InventoryReservationStatus,
} from '../../types/inventory.types.js';
import { InventoryReservationModel } from '../../models/inventory-reservation.schema.js';
import { isDatabaseConnected } from '../../config/database.js';

export interface IReservationRepository {
  createReservation(reservation: IInventoryReservation, session?: ClientSession): Promise<IInventoryReservation>;
  findByReservationId(reservationId: string, session?: ClientSession): Promise<IInventoryReservation | null>;
  findByOrderId(orderId: string, session?: ClientSession): Promise<IInventoryReservation | null>;
  findActiveExpired(cutoffDate: Date, limit?: number, session?: ClientSession): Promise<IInventoryReservation[]>;
  findRecentlyExpired(sinceDate: Date, limit?: number, session?: ClientSession): Promise<IInventoryReservation[]>;
  updateMetadata(orderOrReservationId: string, metadata: Record<string, any>, session?: ClientSession): Promise<boolean>;
  transitionStatus(
    orderOrReservationId: string,
    fromStatus: InventoryReservationStatus | InventoryReservationStatus[],
    toStatus: InventoryReservationStatus,
    updates?: Partial<IInventoryReservation>,
    session?: ClientSession
  ): Promise<boolean>;
}

export class MongoReservationRepository implements IReservationRepository {
  private fallbackMap = new Map<string, IInventoryReservation>();

  async createReservation(
    reservation: IInventoryReservation,
    session?: ClientSession
  ): Promise<IInventoryReservation> {
    if (!isDatabaseConnected()) {
      this.fallbackMap.set(reservation.orderId, { ...reservation });
      if (reservation.reservationId) {
        this.fallbackMap.set(reservation.reservationId, { ...reservation });
      }
      return reservation;
    }

    const [created] = await InventoryReservationModel.create([reservation], {
      session: session || undefined,
    });
    return created.toJSON() as unknown as IInventoryReservation;
  }

  async findByReservationId(
    reservationId: string,
    session?: ClientSession
  ): Promise<IInventoryReservation | null> {
    if (!isDatabaseConnected()) {
      return (
        this.fallbackMap.get(reservationId) ||
        Array.from(this.fallbackMap.values()).find(
          (r) => r.id === reservationId || r.reservationId === reservationId
        ) ||
        null
      );
    }

    const orConditions: any[] = [{ id: reservationId }, { reservationId }];
    if (mongoose.Types.ObjectId.isValid(reservationId)) {
      orConditions.push({ _id: new mongoose.Types.ObjectId(reservationId) });
    }

    const doc = await InventoryReservationModel.findOne({
      $or: orConditions,
    })
      .session(session || null)
      .lean();

    return doc ? (doc as unknown as IInventoryReservation) : null;
  }

  async findByOrderId(orderId: string, session?: ClientSession): Promise<IInventoryReservation | null> {
    if (!isDatabaseConnected()) {
      return this.fallbackMap.get(orderId) || null;
    }

    const doc = await InventoryReservationModel.findOne({ orderId })
      .session(session || null)
      .lean();

    return doc ? (doc as unknown as IInventoryReservation) : null;
  }

  async findActiveExpired(
    cutoffDate: Date,
    limit: number = 50,
    session?: ClientSession
  ): Promise<IInventoryReservation[]> {
    if (!isDatabaseConnected()) {
      const results: IInventoryReservation[] = [];
      for (const res of this.fallbackMap.values()) {
        const isEligible =
          (res.status === InventoryReservationStatus.ACTIVE ||
            (res.status as any) === 'RESERVED') &&
          new Date(res.expiresAt).getTime() <= cutoffDate.getTime();
        if (isEligible && !results.some((r) => r.orderId === res.orderId)) {
          results.push(res);
        }
      }
      return results.slice(0, limit);
    }

    const docs = await InventoryReservationModel.find({
      status: { $in: ['ACTIVE', 'RESERVED'] },
      expiresAt: { $lte: cutoffDate },
    })
      .sort({ expiresAt: 1 })
      .limit(limit)
      .session(session || null)
      .lean();

    return docs as unknown as IInventoryReservation[];
  }

  async findRecentlyExpired(
    sinceDate: Date,
    limit: number = 50,
    session?: ClientSession
  ): Promise<IInventoryReservation[]> {
    if (!isDatabaseConnected()) {
      const results: IInventoryReservation[] = [];
      for (const res of this.fallbackMap.values()) {
        const isExpiredOrReleased =
          res.status === InventoryReservationStatus.EXPIRED ||
          res.status === InventoryReservationStatus.CANCELLED ||
          (res.status as any) === 'RELEASED';
        const updated = res.updatedAt ? new Date(res.updatedAt) : new Date();
        if (isExpiredOrReleased && updated >= sinceDate && !results.some((r) => r.orderId === res.orderId)) {
          results.push(res);
        }
      }
      return results.slice(0, limit);
    }

    const docs = await InventoryReservationModel.find({
      status: {
        $in: [
          InventoryReservationStatus.EXPIRED,
          InventoryReservationStatus.CANCELLED,
          'RELEASED',
        ],
      },
      updatedAt: { $gte: sinceDate },
    })
      .sort({ updatedAt: -1 })
      .limit(limit)
      .session(session || null)
      .lean();

    return docs as unknown as IInventoryReservation[];
  }

  async transitionStatus(
    orderOrReservationId: string,
    fromStatus: InventoryReservationStatus | InventoryReservationStatus[],
    toStatus: InventoryReservationStatus,
    updates: Partial<IInventoryReservation> = {},
    session?: ClientSession
  ): Promise<boolean> {
    const fromStatuses = Array.isArray(fromStatus) ? fromStatus : [fromStatus];

    if (!isDatabaseConnected()) {
      const res =
        this.fallbackMap.get(orderOrReservationId) ||
        Array.from(this.fallbackMap.values()).find(
          (r) => r.id === orderOrReservationId || r.reservationId === orderOrReservationId
        );
      if (!res) return false;
      if (!fromStatuses.includes(res.status) && !fromStatuses.includes((res.status as any) === 'RESERVED' ? 'ACTIVE' : (res.status as any))) {
        return false;
      }
      res.status = toStatus;
      Object.assign(res, updates, { updatedAt: new Date() });
      return true;
    }

    const result = await InventoryReservationModel.updateOne(
      {
        $or: [
          { orderId: orderOrReservationId },
          { id: orderOrReservationId },
          { reservationId: orderOrReservationId },
        ],
        status: { $in: fromStatuses },
      },
      {
        $set: {
          status: toStatus,
          ...updates,
          updatedAt: new Date(),
        },
      },
      { session: session || undefined }
    );

    return result.modifiedCount > 0;
  }

  async updateMetadata(
    orderOrReservationId: string,
    metadata: Record<string, any>,
    session?: ClientSession
  ): Promise<boolean> {
    if (!isDatabaseConnected()) {
      const res =
        this.fallbackMap.get(orderOrReservationId) ||
        Array.from(this.fallbackMap.values()).find(
          (r) => r.id === orderOrReservationId || r.reservationId === orderOrReservationId
        );
      if (!res) return false;
      res.metadata = { ...(res.metadata || {}), ...metadata };
      res.updatedAt = new Date();
      return true;
    }

    const result = await InventoryReservationModel.updateOne(
      {
        $or: [
          { orderId: orderOrReservationId },
          { id: orderOrReservationId },
          { reservationId: orderOrReservationId },
        ],
      },
      {
        $set: {
          metadata: metadata,
          updatedAt: new Date(),
        },
      },
      { session: session || undefined }
    );

    return result.modifiedCount > 0;
  }
}

export const reservationRepository: IReservationRepository = new MongoReservationRepository();
